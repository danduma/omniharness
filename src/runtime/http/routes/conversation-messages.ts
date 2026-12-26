import { errorResponse } from "@/server/api-errors";
import { requireApiSession } from "@/server/auth/guards";
import { sendConversationMessage, type WorkerPreferencePatch } from "@/server/conversations/send-message";
import { normalizeChatAttachments } from "@/lib/chat-attachments";
import { parseElicitationReplyContext } from "@/lib/acp/elicitation-questions";
import { db } from "@/server/db";
import { runs } from "@/server/db/schema";
import { eq } from "drizzle-orm";
import { normalizeSessionType } from "@/server/session-providers/capabilities";
import { getSessionProvider } from "@/server/session-providers/registry";
import {
  cancelQueuedConversationMessage,
  parseBusyMessageAction,
  sendQueuedConversationMessageNow,
} from "@/server/conversations/queued-messages";
import {
  interruptAndSendNextQueuedConversationMessage,
  interruptAndSendQueuedConversationMessageNow,
  interruptWithDraftMessage,
} from "@/server/conversations/queued-message-interrupt";
import { emitNamedEvent } from "@/server/events/named-events";
import type { OmniHttpHandler } from "@/runtime/http/registry";
import { startSlowProbe } from "@/server/slow-probe";

function statusFromError(error: unknown) {
  return typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : 500;
}

function requireParam(params: Record<string, string> | undefined, key: string) {
  const value = params?.[key]?.trim();
  if (!value) {
    throw new Error(`${key} route parameter is required.`);
  }
  return value;
}

export const handleConversationMessagesRequest: OmniHttpHandler = async (request, context) => {
  const probe = startSlowProbe(`POST /api/conversations/${context.params?.id ?? "?"}/messages`);
  try {
    if (request.method !== "POST") {
      probe.end();
      return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
        status: 405,
        headers: { allow: "POST" },
      });
    }

    const auth = await requireApiSession(request, {
      source: "Conversations",
      action: "Send a conversation message",
      enforceSameOrigin: true,
    });
    probe.mark("auth");
    if (auth.response) {
      probe.end();
      return auth.response;
    }

    const runId = requireParam(context.params, "id");
    const body = await request.json();
    probe.mark("body");
    const content = String(body?.content ?? "").trim();
    const clientMessageId = typeof body?.clientMessageId === "string" ? body.clientMessageId : null;
    const attachments = normalizeChatAttachments(body?.attachments);
    const busyAction = parseBusyMessageAction(body?.busyAction);
    const preferencePatch: WorkerPreferencePatch = {};
    const readStringPatch = (key: string) => {
      if (!body || !Object.prototype.hasOwnProperty.call(body, key)) return undefined;
      const value = typeof body[key] === "string" ? body[key].trim() : "";
      return value ? { operation: "set" as const, value } : { operation: "reset" as const };
    };
    preferencePatch.workerType = readStringPatch("preferredWorkerType");
    preferencePatch.model = readStringPatch("preferredWorkerModel");
    preferencePatch.effort = readStringPatch("preferredWorkerEffort");
    preferencePatch.accountId = readStringPatch("preferredWorkerAccountId");
    preferencePatch.permissionMode = readStringPatch("preferredWorkerPermissionMode");
    if (body && Object.prototype.hasOwnProperty.call(body, "allowedWorkerTypes")) {
      preferencePatch.allowedWorkerTypes = Array.isArray(body.allowedWorkerTypes) || typeof body.allowedWorkerTypes === "string"
        ? { operation: "set", value: body.allowedWorkerTypes }
        : { operation: "reset" };
    }
    if (!content && attachments.length === 0) {
      return errorResponse("Message content or attachment is required", {
        status: 400,
        source: "Conversations",
        action: "Send a conversation message",
      });
    }

    const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
    probe.mark("q.runLookup");
    if (!run) {
      probe.end();
      return errorResponse("Conversation not found", {
        status: 404,
        source: "Conversations",
        action: "Send a conversation message",
      });
    }
    const sessionType = normalizeSessionType(run.sessionType);
    if (sessionType === "omni") {
      const result = await sendConversationMessage({
        runId,
        content,
        clientMessageId,
        attachments,
        busyAction,
        preferencePatch,
        questionReply: parseElicitationReplyContext(body?.questionReply),
      });
      probe.mark("sendConversationMessage");
      const response = Response.json(result);
      probe.end();
      return response;
    }
    const provider = getSessionProvider(sessionType);
    const result = await provider.sendInput({ runId, content, attachments, busyAction });
    probe.mark("provider.sendInput");
    const response = Response.json(result);
    probe.end();
    return response;
  } catch (error) {
    return errorResponse(error, {
      status: statusFromError(error),
      source: "Conversations",
      action: "Send a conversation message",
    });
  } finally {
    probe.end();
  }
};

export const handleQueuedConversationMessageRequest: OmniHttpHandler = async (request, context) => {
  const action = request.method === "DELETE" ? "Cancel queued message" : "Send queued message now";
  try {
    if (request.method !== "PATCH" && request.method !== "DELETE") {
      return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
        status: 405,
        headers: { allow: "PATCH, DELETE" },
      });
    }

    const auth = await requireApiSession(request, {
      source: "Conversations",
      action,
      enforceSameOrigin: true,
    });
    if (auth.response) {
      return auth.response;
    }

    const runId = requireParam(context.params, "id");
    const messageId = requireParam(context.params, "messageId");
    if (request.method === "PATCH") {
      return Response.json(await sendQueuedConversationMessageNow({ runId, messageId }));
    }

    const queuedMessage = await cancelQueuedConversationMessage({
      runId,
      messageId,
      requirePending: new URL(request.url).searchParams.get("requirePending") === "1",
    });
    return Response.json({ ok: true, queuedMessage });
  } catch (error) {
    return errorResponse(error, {
      status: statusFromError(error),
      source: "Conversations",
      action,
    });
  }
};

async function assertOmniInterruptSupported(runId: string, action: string) {
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run) {
    throw Object.assign(new Error("Conversation not found"), { status: 404 });
  }
  const sessionType = normalizeSessionType(run.sessionType);
  if (sessionType !== "omni") {
    emitNamedEvent({
      kind: "queue.interrupt_refused",
      runId,
      workerId: null,
      queuedMessageId: null,
      reason: "unsupported_session_provider",
      source: "api",
    });
    throw Object.assign(new Error(`${action} is not supported for ${sessionType} sessions.`), { status: 409 });
  }
}

export const handleQueuedConversationMessageInterruptRequest: OmniHttpHandler = async (request, context) => {
  const action = "Interrupt and send queued message";
  try {
    if (request.method !== "POST") {
      return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
        status: 405,
        headers: { allow: "POST" },
      });
    }

    const auth = await requireApiSession(request, {
      source: "Conversations",
      action,
      enforceSameOrigin: true,
    });
    if (auth.response) {
      return auth.response;
    }

    const runId = requireParam(context.params, "id");
    const messageId = requireParam(context.params, "messageId");
    await assertOmniInterruptSupported(runId, action);
    return Response.json(await interruptAndSendQueuedConversationMessageNow({ runId, messageId, source: "drawer" }));
  } catch (error) {
    return errorResponse(error, {
      status: statusFromError(error),
      source: "Conversations",
      action,
    });
  }
};

export const handleQueuedConversationMessageInterruptNextRequest: OmniHttpHandler = async (request, context) => {
  const action = "Interrupt and send next queued message";
  try {
    if (request.method !== "POST") {
      return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
        status: 405,
        headers: { allow: "POST" },
      });
    }

    const auth = await requireApiSession(request, {
      source: "Conversations",
      action,
      enforceSameOrigin: true,
    });
    if (auth.response) {
      return auth.response;
    }

    const runId = requireParam(context.params, "id");
    await assertOmniInterruptSupported(runId, action);

    const body = await request.json().catch(() => ({}));
    const content = String(body?.content ?? "").trim();
    const attachments = normalizeChatAttachments(body?.attachments);
    const targetWorkerId = typeof body?.targetWorkerId === "string" ? body.targetWorkerId : null;

    if (content || attachments.length > 0) {
      return Response.json(await interruptWithDraftMessage({
        runId,
        content,
        attachments,
        targetWorkerId,
        source: "escape",
      }));
    }

    return Response.json(await interruptAndSendNextQueuedConversationMessage({ runId, source: "escape" }));
  } catch (error) {
    return errorResponse(error, {
      status: statusFromError(error),
      source: "Conversations",
      action,
    });
  }
};
