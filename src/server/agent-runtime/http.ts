import { createServer, type IncomingMessage, type ServerResponse } from "http";
import type { AgentRuntimeConfig, StartAgentInput } from "./types";
import { AgentRuntimeManager } from "./manager";
import { RuntimeHttpError } from "./types";

type EnvLike = Record<string, string | undefined>;
const ASK_STREAM_PROGRESS_INTERVAL_MS = 750;

export type CreateAgentRuntimeServerOptions = {
  config?: AgentRuntimeConfig;
  env?: EnvLike;
};

function requestUrl(req: IncomingMessage) {
  return new URL(req.url ?? "/", "http://127.0.0.1");
}

function pathParts(req: IncomingMessage) {
  return requestUrl(req).pathname.split("/").filter(Boolean);
}

async function readJson<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) {
    return {} as T;
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  if (error && typeof error === "object") {
    const record = error as { message?: unknown; error?: unknown };
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message;
    }
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error;
    }
    try {
      return JSON.stringify(error);
    } catch {
      // fall through
    }
  }
  return String(error);
}

function writeJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(body));
}

function writeSse(res: ServerResponse, event: string, data: unknown) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

/** Longest a runner drain request parks waiting for the next event. */
const RUNTIME_EVENT_DRAIN_MAX_WAIT_MS = 25_000;

/**
 * Hand this process's named-event ring to the runner.
 *
 * The runner owns the only SSE stream, so every lifecycle event emitted here —
 * ACP errors, goal updates the agent announced, plan frames — is invisible to
 * users until the runner pulls it across. The runner long-polls this endpoint
 * with the stream id it last consumed; `getNamedEventsSince` reports an epoch
 * mismatch when this process restarted under it, and an evicted cursor when it
 * fell too far behind, in both cases telling the runner to resume from head.
 */
async function handleRuntimeEventDrain(url: URL, res: ServerResponse) {
  const { getNamedEventsSince, getEventStreamCursor, getEventStreamEpoch } = await import(
    "@/server/events/named-events"
  );
  const { waitForEventStreamNotification, getEventStreamNotificationVersion } = await import(
    "@/server/events/live-updates"
  );

  const since = url.searchParams.get("since");
  const requestedWait = Number(url.searchParams.get("waitMs") ?? "0");
  const waitMs = Number.isFinite(requestedWait)
    ? Math.min(Math.max(Math.floor(requestedWait), 0), RUNTIME_EVENT_DRAIN_MAX_WAIT_MS)
    : 0;

  // A drain with no cursor is the runner attaching for the first time. Replaying
  // the whole ring would re-deliver events from before it was listening, so it
  // starts at head and receives everything from the next event onward.
  if (!since) {
    writeJson(res, 200, {
      epoch: getEventStreamEpoch(),
      cursor: getEventStreamCursor(),
      resyncRequired: false,
      resyncReason: null,
      events: [],
    });
    return;
  }

  let result = getNamedEventsSince(since);
  if (!result.resyncRequired && result.events.length === 0 && waitMs > 0) {
    await waitForEventStreamNotification(waitMs, getEventStreamNotificationVersion());
    result = getNamedEventsSince(since);
  }

  writeJson(res, 200, {
    epoch: getEventStreamEpoch(),
    cursor: getEventStreamCursor(),
    resyncRequired: result.resyncRequired,
    resyncReason: result.resyncReason,
    events: result.events,
  });
}

function readImageAttachments(value: unknown): Array<{ path: string; mimeType: string }> | undefined {
  return Array.isArray(value)
    ? value.filter(
        (a: unknown): a is { path: string; mimeType: string } =>
          typeof a === "object" && a !== null && typeof (a as Record<string, unknown>).path === "string" && typeof (a as Record<string, unknown>).mimeType === "string",
      )
    : undefined;
}

export function createAgentRuntimeServer(options: CreateAgentRuntimeServerOptions = {}) {
  const manager = new AgentRuntimeManager(options);

  async function handler(req: IncomingMessage, res: ServerResponse) {
    try {
      const method = (req.method || "GET").toUpperCase();
      const parts = pathParts(req);

      if (method === "GET" && parts.length === 1 && parts[0] === "health") {
        writeJson(res, 200, { ok: true, agents: manager.agents.size });
        return;
      }

      if (method === "POST" && parts.length === 2 && parts[0] === "models" && parts[1] === "claude") {
        const body = await readJson<{ candidateModels?: unknown }>(req);
        const candidateModels = Array.isArray(body?.candidateModels)
          ? body.candidateModels.filter((id): id is string => typeof id === "string")
          : [];
        writeJson(res, 200, await manager.discoverClaudeModels({ candidateModels }));
        return;
      }

      if (method === "GET" && parts.length === 1 && parts[0] === "runtime-events") {
        await handleRuntimeEventDrain(requestUrl(req), res);
        return;
      }

      if (method === "POST" && parts.length === 2 && parts[0] === "runtime" && parts[1] === "settings") {
        const body = await readJson<{ env?: Record<string, string> }>(req);
        writeJson(res, 200, manager.applyRuntimeSettings(
          body && typeof body.env === "object" && body.env !== null ? body.env : {},
        ));
        return;
      }

      if (method === "POST" && parts.length === 1 && parts[0] === "agents") {
        const body = await readJson<StartAgentInput>(req);
        writeJson(res, 201, await manager.startAgent(body));
        return;
      }

      if (method === "POST" && parts.length === 3 && parts[0] === "accounts") {
        const accountId = decodeURIComponent(parts[1]);
        if (parts[2] === "quiesce") {
          writeJson(res, 200, manager.quiesceAccount(accountId));
          return;
        }
        if (parts[2] === "resume") {
          writeJson(res, 200, manager.resumeAccount(accountId));
          return;
        }
      }

      if (method === "POST" && parts.length === 2 && parts[0] === "prewarm" && parts[1] === "worker") {
        const body = await readJson<{
          type?: string;
          cwd?: string;
          model?: string | null;
          mode?: string | null;
          env?: Record<string, string>;
          accountId?: string | null;
          credentialProfile?: string | null;
          credentialSource?: "gateway" | null;
          mcpServers?: unknown;
        }>(req);
        if (typeof body.type !== "string" || body.type.trim().length === 0) {
          writeJson(res, 400, { error: "type is required" });
          return;
        }
        if (typeof body.cwd !== "string" || body.cwd.trim().length === 0) {
          writeJson(res, 400, { error: "cwd is required" });
          return;
        }
        const mcpServers = Array.isArray(body.mcpServers) ? body.mcpServers as Parameters<typeof manager.prewarmWorker>[0]["mcpServers"] : undefined;
        writeJson(res, 200, await manager.prewarmWorker({
          type: body.type,
          cwd: body.cwd,
          model: body.model ?? null,
          mode: body.mode ?? null,
          env: body.env,
          accountId: body.accountId ?? null,
          credentialProfile: body.credentialProfile ?? null,
          credentialSource: body.credentialSource ?? undefined,
          mcpServers,
        }));
        return;
      }

      if (method === "POST" && parts.length === 2 && parts[0] === "agent-peers" && parts[1] === "resolve") {
        const body = await readJson<{ token?: unknown }>(req);
        const name = typeof body.token === "string" ? manager.resolvePeerToken(body.token) : null;
        writeJson(res, name ? 200 : 404, name ? { name } : { error: "unknown_peer_token" });
        return;
      }

      if (method === "GET" && parts.length === 1 && parts[0] === "agents") {
        writeJson(res, 200, manager.listAgents());
        return;
      }

      if (method === "GET" && parts.length === 1 && parts[0] === "doctor") {
        const refresh = requestUrl(req).searchParams.get("refresh") === "1";
        writeJson(res, 200, await manager.doctor({ refresh }));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && parts[2] === "output" && method === "GET") {
        const url = requestUrl(req);
        const cursorParam = url.searchParams.get("cursor");
        const limitParam = url.searchParams.get("limit");
        const cursor = cursorParam == null ? undefined : Number(cursorParam);
        const limit = limitParam == null ? undefined : Number(limitParam);
        if ((cursor !== undefined && (!Number.isFinite(cursor) || cursor < 0)) || (limit !== undefined && (!Number.isFinite(limit) || limit <= 0))) {
          writeJson(res, 400, { error: "cursor must be a non-negative number and limit must be a positive number" });
          return;
        }
        writeJson(res, 200, await manager.readAgentOutput(parts[1], { cursor, limit }));
        return;
      }

      if (parts.length === 2 && parts[0] === "agents" && method === "GET") {
        const agent = manager.getAgent(parts[1]);
        writeJson(res, agent ? 200 : 404, agent ?? { error: "not_found" });
        return;
      }

      if (
        parts.length === 3 &&
        parts[0] === "agents" &&
        method === "POST" &&
        (parts[2] === "approve" || parts[2] === "deny")
      ) {
        const body = await readJson(req);
        const optionId = typeof body.optionId === "string" ? body.optionId : undefined;
        const requestId = typeof body.requestId === "number" ? body.requestId : undefined;
        const result = parts[2] === "approve"
          ? manager.approvePermission(parts[1], optionId, requestId)
          : manager.denyPermission(parts[1], optionId, requestId);
        writeJson(res, 200, result);
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "elicitation") {
        const body = await readJson<{ action?: unknown; content?: unknown; requestId?: unknown }>(req);
        const action = body.action;
        if (action !== "accept" && action !== "decline" && action !== "cancel") {
          writeJson(res, 400, { error: "action must be one of 'accept', 'decline', 'cancel'" });
          return;
        }
        const response: Parameters<typeof manager.respondElicitation>[1] = action === "accept"
          ? {
              action: "accept",
              content: (typeof body.content === "object" && body.content !== null
                ? body.content
                : {}) as Record<string, string | number | boolean | string[]>,
            }
          : { action };
        writeJson(res, 200, manager.respondElicitation(parts[1], response, typeof body.requestId === "number" ? body.requestId : undefined));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "acp") {
        const body = await readJson<{ method?: unknown; params?: unknown; notification?: unknown }>(req);
        if (typeof body.method !== "string" || !body.method.trim()) {
          writeJson(res, 400, { error: "missing ACP method" });
          return;
        }
        const params = typeof body.params === "object" && body.params !== null && !Array.isArray(body.params)
          ? body.params as Record<string, unknown>
          : {};
        writeJson(res, 200, await manager.invokeAcpMethod(parts[1], body.method, params, body.notification === true));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "mode") {
        const body = await readJson(req);
        if (typeof body.mode !== "string" || body.mode.trim().length === 0) {
          writeJson(res, 400, { error: "missing 'mode' field (e.g. 'full-access', 'auto', 'read-only')" });
          return;
        }
        writeJson(res, 200, await manager.setMode(parts[1], body.mode));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "cancel") {
        writeJson(res, 200, await manager.cancelAgentTurn(parts[1]));
        return;
      }

      if (parts.length === 5 && parts[0] === "agents" && parts[2] === "terminals" && parts[4] === "cancel" && method === "POST") {
        const body = await readJson(req);
        const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : null;
        writeJson(res, 200, manager.cancelTerminalProcess(parts[1], decodeURIComponent(parts[3]), toolCallId));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "steer") {
        const body = await readJson(req);
        if (typeof body.prompt !== "string" || body.prompt.length === 0) {
          writeJson(res, 400, { error: "prompt is required" });
          return;
        }
        writeJson(res, 200, await manager.steerAgent(parts[1], body.prompt, readImageAttachments(body.imageAttachments)));
        return;
      }

      if (parts.length === 3 && parts[0] === "agents" && method === "POST" && parts[2] === "ask") {
        const body = await readJson(req);
        if (typeof body.prompt !== "string" || body.prompt.length === 0) {
          writeJson(res, 400, { error: "prompt is required" });
          return;
        }
        const imageAttachments = readImageAttachments(body.imageAttachments);
        const stream = requestUrl(req).searchParams.get("stream") === "true";
        if (!stream) {
          writeJson(res, 200, await manager.askAgent(parts[1], body.prompt, imageAttachments));
          return;
        }

        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.setHeader("connection", "keep-alive");
        res.flushHeaders();

        const writeProgress = () => {
          writeSse(res, "progress", { updatedAt: new Date().toISOString() });
        };
        writeProgress();
        const progressTimer = setInterval(writeProgress, ASK_STREAM_PROGRESS_INTERVAL_MS);
        progressTimer.unref?.();

        try {
          const result = await manager.askAgent(parts[1], body.prompt, imageAttachments, (chunk) => {
            writeSse(res, "chunk", { chunk });
          }, () => {
            writeSse(res, "accepted", {});
          });
          writeSse(res, "done", result);
        } catch (error) {
          if (error instanceof RuntimeHttpError) {
            writeSse(res, "error", { error: error.message, statusCode: error.statusCode });
          } else {
            writeSse(res, "error", { error: describeError(error), statusCode: 500 });
          }
        } finally {
          clearInterval(progressTimer);
          res.end();
        }
        return;
      }

      if (parts.length === 2 && parts[0] === "agents" && method === "DELETE") {
        const ok = await manager.stopAgent(parts[1]);
        writeJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: "not_found" });
        return;
      }

      writeJson(res, 404, { error: "not_found" });
    } catch (error) {
      if (error instanceof RuntimeHttpError) {
        writeJson(res, error.statusCode, {
          error: error.message,
          details: error.details ?? null,
        });
        return;
      }
      writeJson(res, 500, { error: describeError(error) });
    }
  }

  // Node answers 408 by itself when headers take longer than `headersTimeout`
  // to be *read*, so a stalled event loop on an overloaded machine rejects
  // requests that arrived on time. The only client is the local runner, which
  // sets its own deadlines; a spurious 408 on a steer would cancel a live turn.
  return createServer({ headersTimeout: 0, requestTimeout: 0 }, (req, res) => {
    void handler(req, res);
  });
}
