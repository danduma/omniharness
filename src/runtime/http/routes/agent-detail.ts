import { eq } from "drizzle-orm";
import { approvePermission, denyPermission, getAgent, getAgentOutput, invokeAgentAcpMethod, respondElicitation, type AgentRecord, type ElicitationAnswer } from "@/server/bridge-client";
import { db } from "@/server/db";
import { runs, workers } from "@/server/db/schema";
import { errorResponse } from "@/server/api-errors";
import { requireApiSession } from "@/server/auth/guards";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { buildLiveWorkerSnapshot } from "@/server/workers/live-snapshots";
import { closeStaleHumanInputEntries } from "@/server/workers/human-input-entries";
import { readWorkerOutputEntries } from "@/server/workers/output-store";
import { formatErrorMessage } from "@/server/runs/failures";
import type { OmniHttpHandler } from "@/runtime/http/registry";

const FULL_HISTORY_ENTRY_LIMIT = 20_000;
const HISTORY_ENTRY_TEXT_LIMIT = 20_000;
const HISTORY_RAW_STRING_LIMIT = 20_000;
const HISTORY_RAW_JSON_LIMIT = 80_000;
const HISTORY_TOOL_ENTRY_TEXT_LIMIT = 2_000;
const HISTORY_TOOL_RAW_STRING_LIMIT = 8_000;
const HISTORY_MESSAGE_CHUNK_MAX_GAP_MS = 3_000;

function isMissingAgentError(error: unknown) {
  const message = formatErrorMessage(error).toLowerCase();
  return message.includes("404") || message.includes("not_found") || message.includes("agent not found");
}

/**
 * Human-input responses race the runtime: by the time the user clicks, the
 * request may already have been answered elsewhere or torn down with the turn.
 * That is a 409 from the runtime, and the client renders it very differently
 * from a genuine failure — so don't flatten it into a 500. A runtime 404
 * (`not_found`: it no longer has that worker at all) is just as stale and is
 * reported the same way.
 */
function humanInputErrorStatus(error: unknown) {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 409 || status === 404 || isMissingAgentError(error) ? 409 : 500;
}

type WorkerOutputEntry = NonNullable<AgentRecord["outputEntries"]>[number];

function truncateText(value: string, limit: number) {
  if (value.length <= limit) {
    return value;
  }

  return `${value.slice(0, limit)}

[Truncated ${value.length - limit} characters while loading worker history]`;
}

function compactRawValue(value: unknown, stringLimit = HISTORY_RAW_STRING_LIMIT, depth = 0): unknown {
  if (typeof value === "string") {
    return truncateText(value, stringLimit);
  }

  if (value == null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (depth >= 8) {
    return "[Truncated nested raw worker history payload]";
  }

  if (Array.isArray(value)) {
    return value.slice(0, 80).map((item) => compactRawValue(item, stringLimit, depth + 1));
  }

  if (typeof value === "object") {
    const compacted = Object.fromEntries(
      Object.entries(value).map(([key, nestedValue]) => [
        key,
        compactRawValue(nestedValue, stringLimit, depth + 1),
      ]),
    );
    const serialized = JSON.stringify(compacted);
    return serialized.length <= HISTORY_RAW_JSON_LIMIT
      ? compacted
      : "[Truncated raw worker history payload]";
  }

  return String(value);
}

function compactHistoryEntry(entry: WorkerOutputEntry): WorkerOutputEntry {
  const isToolEntry = entry.type === "tool_call" || entry.type === "tool_call_update" || entry.type === "permission";
  return {
    ...entry,
    text: truncateText(entry.text, isToolEntry ? HISTORY_TOOL_ENTRY_TEXT_LIMIT : HISTORY_ENTRY_TEXT_LIMIT),
    raw: entry.raw === undefined
      ? undefined
      : compactRawValue(entry.raw, isToolEntry ? HISTORY_TOOL_RAW_STRING_LIMIT : HISTORY_RAW_STRING_LIMIT),
  };
}

function timestampMs(value: string) {
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function shouldCoalesceHistoryEntry(previous: WorkerOutputEntry, next: WorkerOutputEntry) {
  if (previous.type !== next.type || (next.type !== "message" && next.type !== "thought")) {
    return false;
  }

  return timestampMs(next.timestamp) - timestampMs(previous.timestamp) <= HISTORY_MESSAGE_CHUNK_MAX_GAP_MS;
}

function coalesceHistoryEntries(entries: WorkerOutputEntry[]) {
  const coalesced: WorkerOutputEntry[] = [];

  for (const entry of entries) {
    const previous = coalesced[coalesced.length - 1];
    if (previous && shouldCoalesceHistoryEntry(previous, entry)) {
      coalesced[coalesced.length - 1] = {
        ...previous,
        text: truncateText(`${previous.text}${entry.text}`, HISTORY_ENTRY_TEXT_LIMIT),
      };
      continue;
    }

    coalesced.push(entry);
  }

  return coalesced;
}

async function loadAgentWithOptionalHistory(name: string, includeFullHistory: boolean) {
  const data = await getAgent(name);
  if (!includeFullHistory) {
    return data;
  }

  const archive = await getAgentOutput(name, { limit: FULL_HISTORY_ENTRY_LIMIT });
  return {
    ...data,
    outputEntries: coalesceHistoryEntries(archive.entries).map(compactHistoryEntry),
  };
}

export const handleAgentDetailRequest: OmniHttpHandler = async (request, context) => {
  const auth = await requireApiSession(request, {
    source: "Agent runtime",
    action: "Load worker details",
  });
  if (auth.response) {
    return auth.response;
  }

  const name = context.params?.name;
  if (!name) {
    return errorResponse("Worker name is required.", {
      status: 400,
      source: "Agent runtime",
      action: "Load worker details",
    });
  }

  const worker = await db.select().from(workers).where(eq(workers.id, name)).get();
  const run = worker ? await db.select().from(runs).where(eq(runs.id, worker.runId)).get() : null;
  const includeFullHistory = new URL(request.url).searchParams.get("history") === "full";
  const workerWithEntries = worker
    ? { ...worker, outputEntries: await readWorkerOutputEntries(worker.runId, worker.id) }
    : null;

  try {
    const data = await loadAgentWithOptionalHistory(name, includeFullHistory);
    return Response.json(buildLiveWorkerSnapshot({
      agent: data,
      worker: workerWithEntries,
      run,
    }));
  } catch (error: unknown) {
    if (workerWithEntries && isMissingAgentError(error)) {
      return Response.json(buildLiveWorkerSnapshot({
        worker: workerWithEntries,
        run,
        bridgeError: error,
      }));
    }

    return errorResponse(error, {
      status: 500,
      source: "Agent runtime",
      action: "Load worker details",
    });
  }
};

function normalizeElicitationContent(value: unknown): Record<string, string | number | boolean | string[]> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const normalized: Record<string, string | number | boolean | string[]> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
      normalized[key] = item;
    } else if (Array.isArray(item) && item.every((entry) => typeof entry === "string")) {
      normalized[key] = item;
    }
  }
  return normalized;
}

export const handleAgentElicitationRequest: OmniHttpHandler = async (request, context) => {
  if (request.method !== "POST") {
    return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  const auth = await requireApiSession(request, {
    source: "Agent runtime",
    action: "Respond to worker question",
    enforceSameOrigin: true,
  });
  if (auth.response) {
    return auth.response;
  }

  const name = context.params?.name;
  if (!name) {
    return errorResponse("Worker name is required.", {
      status: 400,
      source: "Agent runtime",
      action: "Respond to worker question",
    });
  }

  const body = await request.json();
  const action = body?.action;
  if (action !== "accept" && action !== "decline" && action !== "cancel") {
    return errorResponse("action must be one of 'accept', 'decline', 'cancel'.", {
      status: 400,
      source: "Agent runtime",
      action: "Respond to worker question",
    });
  }

  const answer: ElicitationAnswer = action === "accept"
    ? { action, content: normalizeElicitationContent(body?.content) }
    : { action };
  try {
    const result = await respondElicitation(name, answer, typeof body?.requestId === "number" ? body.requestId : undefined);
    notifyEventStreamSubscribers();
    return Response.json(result);
  } catch (error) {
    const status = humanInputErrorStatus(error);
    if (status === 409) {
      await closeStaleHumanInputEntries({
        workerId: name,
        kind: "elicitation",
        requestId: typeof body?.requestId === "number" ? body.requestId : undefined,
        reason: "the worker is no longer waiting for an answer",
      });
      notifyEventStreamSubscribers();
    }
    return errorResponse(error, {
      status,
      source: "Agent runtime",
      action: "Respond to worker question",
    });
  }
};

export const handleAgentPermissionRequest: OmniHttpHandler = async (request, context) => {
  if (request.method !== "POST") {
    return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, {
      status: 405,
      headers: { allow: "POST" },
    });
  }

  const auth = await requireApiSession(request, {
    source: "Agent runtime",
    action: "Respond to permission request",
    enforceSameOrigin: true,
  });
  if (auth.response) {
    return auth.response;
  }

  const name = context.params?.name;
  if (!name) {
    return errorResponse("Worker name is required.", {
      status: 400,
      source: "Agent runtime",
      action: "Respond to permission request",
    });
  }

  const body = await request.json();
  const decision = body?.decision;
  if (decision !== "approve" && decision !== "deny") {
    return errorResponse("decision must be one of 'approve', 'deny'.", {
      status: 400,
      source: "Agent runtime",
      action: "Respond to permission request",
    });
  }
  const optionId = typeof body?.optionId === "string" && body.optionId.trim() ? body.optionId : undefined;
  const requestId = typeof body?.requestId === "number" ? body.requestId : undefined;

  try {
    const result = decision === "approve"
      ? await approvePermission(name, optionId, requestId)
      : await denyPermission(name, optionId, requestId);
    notifyEventStreamSubscribers();
    return Response.json(result);
  } catch (error) {
    const status = humanInputErrorStatus(error);
    if (status === 409) {
      await closeStaleHumanInputEntries({
        workerId: name,
        kind: "permission",
        requestId,
        reason: "the worker is no longer waiting for a decision",
      });
      notifyEventStreamSubscribers();
    }
    return errorResponse(error, {
      status,
      source: "Agent runtime",
      action: "Respond to permission request",
    });
  }
};

export const handleAgentAcpRequest: OmniHttpHandler = async (request, context) => {
  if (request.method !== "POST") {
    return Response.json({ error: { code: "method_not_allowed", message: "Method not allowed." } }, { status: 405, headers: { allow: "POST" } });
  }
  const auth = await requireApiSession(request, {
    source: "Agent runtime",
    action: "Invoke ACP method",
    enforceSameOrigin: true,
  });
  if (auth.response) return auth.response;
  const name = context.params?.name;
  if (!name) return errorResponse("Worker name is required.", { status: 400, source: "Agent runtime", action: "Invoke ACP method" });
  const body = await request.json();
  if (typeof body?.method !== "string" || !body.method.trim()) {
    return errorResponse("ACP method is required.", { status: 400, source: "Agent runtime", action: "Invoke ACP method" });
  }
  const params = typeof body.params === "object" && body.params !== null && !Array.isArray(body.params)
    ? body.params as Record<string, unknown>
    : {};
  try {
    const result = await invokeAgentAcpMethod(name, body.method, params, body.notification === true);
    notifyEventStreamSubscribers();
    return Response.json(result);
  } catch (error) {
    return errorResponse(error, { status: 500, source: "Agent runtime", action: "Invoke ACP method" });
  }
};
