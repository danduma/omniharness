import { isRecoverableBridgeConnectionError, isTransientBridgeError, retryBridgeRequest } from "@/server/bridge-client/retry";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { providerQuotaNoticeText } from "@/server/quota/reset-parser";
import type { AgentOutputEntry } from "@/lib/agent-output";
import { prepareClaudeGatewayLaunch, type ClaudeGatewayCredentialSource } from "@/server/integrations/claude-model-gateway/worker-env";
import { withAgentPeersMcpServer } from "@/server/agent-peers/mcp-config";
import {
  captureWorkerTurnGeneration,
  currentWorkerTurnSignal,
  isWorkerTurnAbortedError,
  isWorkerTurnSupersededError,
  isWorkerTurnGenerationCurrent,
} from "@/server/conversations/worker-turn-gate";

export const BRIDGE_URL = process.env.OMNIHARNESS_BRIDGE_URL?.trim() || "http://127.0.0.1:7800";
const BRIDGE_CONNECTION_RESET_MAX_BACKOFF_MS = 15 * 60_000;

export interface AgentRecord {
  [key: string]: unknown;
  name: string;
  type: string;
  cwd: string;
  additionalDirectories?: string[];
  state: string; // 'idle' | 'working' | 'stopped' | 'error'
  sessionId?: string | null;
  protocolVersion?: string | number | null;
  agentCapabilities?: Record<string, unknown> | null;
  authMethods?: unknown[];
  requestedModel?: string | null;
  pendingModel?: string | null;
  effectiveModel?: string | null;
  rejectedModel?: string | null;
  modelStatus?: import("@/server/agent-runtime/config-state").ProviderSettingStatus;
  requestedEffort?: string | null;
  pendingEffort?: string | null;
  effectiveEffort?: string | null;
  rejectedEffort?: string | null;
  effortStatus?: import("@/server/agent-runtime/config-state").ProviderSettingStatus;
  credentialProfile?: {
    name: string;
    status: "loaded";
    source: "file" | "command";
    envKeys: string[];
    unsetKeys: string[];
    expiresAt: string | null;
  } | null;
  sessionMode?: string | null;
  claudeConfigDir?: string | null;
  lastError?: string | null;
  contextUsage?: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    totalTokens?: number | null;
    maxTokens?: number | null;
    fullnessPercent?: number | null;
  } | null;
  pendingPermissions?: Array<{
    requestId: number;
    requestedAt: string;
    sessionId?: string | null;
    toolCall?: {
      toolCallId?: string | null;
      kind?: string | null;
      title?: string | null;
      status?: string | null;
    } | null;
    options?: Array<{ optionId: string; kind: string; name: string }>;
  }>;
  pendingElicitations?: Array<{
    requestId: number;
    requestedAt: string;
    sessionId?: string | null;
    toolCallId?: string | null;
    mode?: "form" | "url" | null;
    elicitationId?: string | null;
    url?: string | null;
    message?: string | null;
    requestedSchema?: {
      type?: string;
      properties?: Record<string, unknown>;
      required?: string[];
    } | null;
  }>;
  outputEntries?: AgentOutputEntry[];
  outputArchive?: {
    totalEntries: number;
    byteSize: number;
    logPath: string;
    liveEntries: number;
    omittedLiveEntries: number;
  } | null;
  renderedOutput?: string | null;
  lastText: string;
  currentText: string;
  stderrBuffer: string[];
  stopReason: string | null;
}

export interface AgentOutputPage {
  name: string;
  cursor: number;
  nextCursor: number | null;
  totalEntries: number;
  entries: NonNullable<AgentRecord["outputEntries"]>;
}

export interface TaskRecord {
  id: string;
  name: string;
  state: string;
  subtasks: unknown[];
}

export type BridgeMcpServer =
  | {
      type: "stdio";
      name: string;
      command: string;
      args?: string[];
      env?: Array<{ name: string; value: string; _meta?: Record<string, unknown> | null }>;
      _meta?: Record<string, unknown> | null;
    }
  | {
      type: "http" | "sse";
      name: string;
      url: string;
      headers?: Array<{ name: string; value: string; _meta?: Record<string, unknown> | null }>;
      _meta?: Record<string, unknown> | null;
    };

function describeError(error: unknown, seen = new Set<unknown>()): string {
  if (error == null) {
    return "Unknown error";
  }

  if (seen.has(error)) {
    return "[circular cause]";
  }

  if (typeof error === "string") {
    return error;
  }

  if (error instanceof Error) {
    seen.add(error);
    const cause = "cause" in error ? describeError((error as Error & { cause?: unknown }).cause, seen) : "";
    return cause && cause !== error.message ? `${error.message} (caused by: ${cause})` : error.message;
  }

  return String(error);
}

function isBridgeConnectionRefused(error: unknown) {
  const details = describeError(error).toUpperCase();
  const bridge = new URL(BRIDGE_URL);
  const port = bridge.port || (bridge.protocol === "https:" ? "443" : "80");
  return details.includes("ECONNREFUSED")
    && [bridge.hostname, "127.0.0.1", "localhost"].some((host) => details.includes(`${host}:${port}`.toUpperCase()));
}

function stripRepeatedActionPrefix(detail: string, action: string) {
  const prefixPattern = new RegExp(`^(?:${action}\\s+failed:\\s*)+`, "i");
  return detail.replace(prefixPattern, "").trimStart();
}

function isNonRetryableBridgeFailureDetail(detail: string) {
  // `no_pending_*` means the runtime already resolved that request (the user
  // answered from another surface, or the turn was cancelled). Retrying can
  // only steal the *next* request's slot, and it delays the conflict the
  // caller needs to see.
  return /\bAgent session did not include a session id\b/i.test(detail)
    || /\bno_pending_(?:elicitations|permissions)\b/i.test(detail);
}

function isAgentBusyError(error: unknown) {
  return /\bagent is busy\b/i.test(describeError(error));
}

function workerTurnSupersededError(name: string) {
  return Object.assign(
    new Error(`Worker turn superseded by a newer worker turn: ${name}`),
    { code: "WORKER_TURN_SUPERSEDED", retryable: false },
  );
}

function asString(value: unknown, fallback = "") {
  return typeof value === "string" ? value : fallback;
}

function asNullableString(value: unknown) {
  return typeof value === "string" ? value : null;
}

function asStringArray(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asPermissionOptions(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is { optionId?: unknown; kind?: unknown; name?: unknown } => typeof item === "object" && item !== null)
    .map((item) => ({
      optionId: asString(item.optionId),
      kind: asString(item.kind),
      name: asString(item.name),
    }))
    .filter((item) => item.optionId && item.kind && item.name);
}

function asPermissionToolCall(value: unknown) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const item = value as Record<string, unknown>;
  return {
    toolCallId: asNullableString(item.toolCallId),
    kind: asNullableString(item.kind),
    title: asNullableString(item.title),
    status: asNullableString(item.status),
  };
}

function asPendingPermissions(value: unknown): AgentRecord["pendingPermissions"] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is {
      requestId?: unknown;
      requestedAt?: unknown;
      sessionId?: unknown;
      toolCall?: unknown;
      options?: unknown;
    } => typeof item === "object" && item !== null)
    .map((item) => ({
      requestId: typeof item.requestId === "number" ? item.requestId : -1,
      requestedAt: asString(item.requestedAt),
      sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
      toolCall: asPermissionToolCall(item.toolCall),
      options: asPermissionOptions(item.options),
    }))
    .filter((item) => item.requestId >= 0 && item.requestedAt);
}

function asPendingElicitations(value: unknown): AgentRecord["pendingElicitations"] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      requestId: typeof item.requestId === "number" ? item.requestId : -1,
      requestedAt: asString(item.requestedAt),
      sessionId: typeof item.sessionId === "string" ? item.sessionId : null,
      toolCallId: typeof item.toolCallId === "string" ? item.toolCallId : null,
      mode: (item.mode === "form" || item.mode === "url" ? item.mode : null) as "form" | "url" | null,
      elicitationId: asNullableString(item.elicitationId),
      url: asNullableString(item.url),
      message: typeof item.message === "string" ? item.message : null,
      requestedSchema:
        typeof item.requestedSchema === "object" && item.requestedSchema !== null
          ? (item.requestedSchema as NonNullable<AgentRecord["pendingElicitations"]>[number]["requestedSchema"])
          : null,
    }))
    .filter((item) => item.requestId >= 0 && item.requestedAt);
}

function asOutputEntries(value: unknown): NonNullable<AgentRecord["outputEntries"]> {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      id: asString(item.id),
      type: asString(item.type) as NonNullable<AgentRecord["outputEntries"]>[number]["type"],
      text: asString(item.text),
      timestamp: asString(item.timestamp),
      toolCallId: asNullableString(item.toolCallId),
      toolKind: asNullableString(item.toolKind),
      status: asNullableString(item.status),
      raw: item.raw,
    }))
    .filter((item) => item.id && item.type && item.text);
}

function normalizeModelForWorkerType(type: string, model?: string) {
  if (!model?.trim()) {
    return model;
  }

  const trimmedModel = model.trim();
  const normalizedType = type.trim().toLowerCase();
  const normalizedModel = trimmedModel.toLowerCase();

  if (normalizedType === "codex") {
    if (normalizedModel.startsWith("openai/gpt-")) return normalizedModel.slice("openai/".length);
    if (normalizedModel === "anthropic/claude-sonnet-4") return "claude-sonnet-4";
    if (normalizedModel === "anthropic/claude-sonnet-5-6") return "claude-sonnet-5-6";
    if (normalizedModel === "anthropic/claude-sonnet-5-5") return "claude-sonnet-5-5";
    if (normalizedModel === "anthropic/claude-sonnet-5") return "claude-sonnet-5";
  }

  if (normalizedType === "opencode") {
    if (normalizedModel.startsWith("gpt-")) return `openai/${normalizedModel}`;
    if (normalizedModel === "claude-sonnet-4") return "anthropic/claude-sonnet-4";
    if (normalizedModel === "claude-sonnet-5-6") return "anthropic/claude-sonnet-5-6";
    if (normalizedModel === "claude-sonnet-5-5") return "anthropic/claude-sonnet-5-5";
    if (normalizedModel === "claude-sonnet-5") return "anthropic/claude-sonnet-5";
  }



  return trimmedModel;
}

export function normalizeAgentRecord(value: unknown): AgentRecord {
  const record = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const contextUsage =
    typeof record.contextUsage === "object" && record.contextUsage !== null
      ? record.contextUsage as AgentRecord["contextUsage"]
      : null;

  return {
    ...record,
    name: asString(record.name),
    type: asString(record.type),
    cwd: asString(record.cwd),
    state: asString(record.state, "unknown"),
    sessionId: asNullableString(record.sessionId),
    requestedModel: asNullableString(record.requestedModel),
    pendingModel: asNullableString(record.pendingModel),
    effectiveModel: asNullableString(record.effectiveModel),
    rejectedModel: asNullableString(record.rejectedModel),
    requestedEffort: asNullableString(record.requestedEffort),
    pendingEffort: asNullableString(record.pendingEffort),
    effectiveEffort: asNullableString(record.effectiveEffort),
    rejectedEffort: asNullableString(record.rejectedEffort),
    sessionMode: asNullableString(record.sessionMode),
    lastError: asNullableString(record.lastError),
    contextUsage,
    pendingPermissions: asPendingPermissions(record.pendingPermissions),
    pendingElicitations: asPendingElicitations(record.pendingElicitations),
    outputEntries: asOutputEntries(record.outputEntries),
    outputArchive: typeof record.outputArchive === "object" && record.outputArchive !== null
      ? record.outputArchive as AgentRecord["outputArchive"]
      : null,
    renderedOutput: asNullableString(record.renderedOutput),
    lastText: asString(record.lastText),
    currentText: asString(record.currentText),
    stderrBuffer: asStringArray(record.stderrBuffer),
    stopReason: asNullableString(record.stopReason),
  };
}

async function requestBridge<T>(path: string, init: RequestInit, action: string, options: { retryIndefinitely?: boolean } = {}) {
  try {
    return await retryBridgeRequest(async () => {
      const res = await fetch(`${BRIDGE_URL}${path}`, init);
      if (!res.ok) {
        let detail = `${res.status} ${res.statusText}`;
        let detailFromPayload = false;
        try {
          const payload = await res.json() as { error?: unknown };
          if (typeof payload.error === "string" && payload.error.trim()) {
            detail = payload.error.trim();
            detailFromPayload = true;
          }
        } catch {
          // ignore malformed/non-json bodies and fall back to status text
        }

        const retryable =
          detailFromPayload
            ? (isNonRetryableBridgeFailureDetail(detail)
              ? false
              : res.status === 500
                ? isTransientBridgeError(new Error(detail))
                : isTransientBridgeError(Object.assign(new Error(detail), { status: res.status })))
            : undefined;

        throw Object.assign(new Error(`${action} failed: ${detail}`), {
          status: res.status,
          retryable,
        });
      }
      return res.json() as Promise<T>;
    }, {
      attempts: options.retryIndefinitely === false ? 1 : 3,
      maxDelayMs: BRIDGE_CONNECTION_RESET_MAX_BACKOFF_MS,
      operationLabel: `${action} ${path}`,
      retryIndefinitelyWhen: options.retryIndefinitely === false
        ? undefined
        : (error) => isRecoverableBridgeConnectionError(error) && !isBridgeConnectionRefused(error),
    });
  } catch (error) {
    if (isBridgeConnectionRefused(error)) {
      throw new Error(
        `OmniHarness agent runtime is not running at ${BRIDGE_URL}. Start it with pnpm dev or ` +
        `pnpm exec tsx scripts/agent-runtime.ts. Original error: ${describeError(error)}`,
      );
    }

    const detail = describeError(error);
    const normalizedDetail = stripRepeatedActionPrefix(detail, action);

    // Keep the bridge's HTTP status on the rethrown error. Dropping it turned
    // every conflict (409 `no_pending_elicitations`) into an opaque 500 by the
    // time it reached the browser, so the UI could not tell "this request is
    // already resolved" apart from "the runtime broke".
    const status = (error as { status?: unknown } | null)?.status;
    throw Object.assign(
      new Error(`${action} failed: ${normalizedDetail}`),
      typeof status === "number" ? { status } : {},
    );
  }
}

type AskStreamEvent = {
  event: string;
  data: string;
};

function parseServerSentEventBlock(block: string): AskStreamEvent | null {
  let event = "message";
  const dataLines: string[] = [];

  for (const line of block.split(/\r?\n/g)) {
    if (line.startsWith("event:")) {
      event = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trimStart());
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  return {
    event,
    data: dataLines.join("\n"),
  };
}

/** `accepted` is explicit; the others only follow it, and cover a runtime that predates it. */
const ACCEPTED_ASK_STREAM_EVENTS = new Set(["accepted", "chunk", "done"]);

async function readAskStream(
  response: Response,
  signal?: AbortSignal,
  onAccepted?: () => void | Promise<void>,
): Promise<{ response: string; state: string; stopReason?: string | null }> {
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("Ask stream response did not include a readable body.");
  }
  // An abort mid-stream must end the read now, not at the next chunk boundary —
  // a wedged agent may never send another chunk.
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let completed: { response: string; state: string; stopReason?: string | null } | null = null;
  let streamedResponse = "";
  let accepted = false;

  const handleEvent = async (streamEvent: AskStreamEvent) => {
    if (!accepted && ACCEPTED_ASK_STREAM_EVENTS.has(streamEvent.event)) {
      accepted = true;
      await onAccepted?.();
    }

    if (streamEvent.event === "chunk") {
      try {
        const payload = JSON.parse(streamEvent.data) as { chunk?: unknown };
        if (typeof payload.chunk === "string") {
          streamedResponse += payload.chunk;
        }
      } catch {
        // Malformed chunk payloads should still wake subscribers; the
        // final done/error event remains authoritative for turn status.
      }
      notifyEventStreamSubscribers();
      return;
    }

    if (streamEvent.event === "progress") {
      notifyEventStreamSubscribers();
      return;
    }

    if (streamEvent.event === "done") {
      notifyEventStreamSubscribers();
      const payload = JSON.parse(streamEvent.data) as Partial<NonNullable<typeof completed>>;
      completed = {
        response: typeof payload.response === "string" && payload.response.length > 0
          ? payload.response
          : streamedResponse,
        state: typeof payload.state === "string" ? payload.state : "idle",
        stopReason: typeof payload.stopReason === "string" ? payload.stopReason : null,
      };
      return;
    }

    if (streamEvent.event === "error") {
      let message = streamEvent.data;
      let status: number | undefined;
      try {
        const payload = JSON.parse(streamEvent.data) as { error?: unknown; statusCode?: unknown };
        if (typeof payload.error === "string" && payload.error.trim()) {
          message = payload.error.trim();
        }
        if (typeof payload.statusCode === "number") {
          status = payload.statusCode;
        }
      } catch {
        // Fall back to the raw SSE data.
      }
      throw Object.assign(new Error(message), { status });
    }
  };

  try {
  while (true) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Worker turn aborted");
    }
    const { done, value } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
    }

    let separatorIndex = buffer.search(/\r?\n\r?\n/);
    while (separatorIndex >= 0) {
      const block = buffer.slice(0, separatorIndex);
      buffer = buffer.slice(buffer[separatorIndex] === "\r" ? separatorIndex + 4 : separatorIndex + 2);
      const streamEvent = parseServerSentEventBlock(block);
      if (streamEvent) {
        await handleEvent(streamEvent);
      }
      separatorIndex = buffer.search(/\r?\n\r?\n/);
    }

    if (done) {
      break;
    }
  }

  const trailingEvent = parseServerSentEventBlock(buffer.trim());
  if (trailingEvent) {
    await handleEvent(trailingEvent);
  }

  if (signal?.aborted) {
    throw signal.reason ?? new Error("Worker turn aborted");
  }

  if (!completed) {
    throw new Error("Ask stream ended before the agent returned a result.");
  }

  return completed;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export type PrewarmWorkerResult = {
  ok: true;
  key: string;
  size: number;
  warmed: boolean;
};

export type AccountQuiesceResult = {
  ok: true;
  accountId: string;
  fenced: true;
  prewarmedEvicted: number;
  startingCount: number;
  startingAgents: string[];
  liveAgents: Array<{ name: string; state: string }>;
};

export function quiesceAccount(accountId: string) {
  return requestBridge<AccountQuiesceResult>(
    `/accounts/${encodeURIComponent(accountId)}/quiesce`,
    { method: "POST" },
    "Quiesce account",
    { retryIndefinitely: false },
  );
}

export function resumeAccount(accountId: string) {
  return requestBridge<{ ok: true; accountId: string; fenced: false }>(
    `/accounts/${encodeURIComponent(accountId)}/resume`,
    { method: "POST" },
    "Resume account",
    { retryIndefinitely: false },
  );
}

export async function updateRuntimeSettings(env: Record<string, string>) {
  return requestBridge<{ ok: true; keys: string[] }>(
    "/runtime/settings",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ env }),
    },
    "Update runtime settings",
    { retryIndefinitely: false },
  );
}

export async function prewarmWorker(params: {
  type: string;
  cwd: string;
  model?: string | null;
  mode?: string | null;
  env?: Record<string, string>;
  accountId?: string | null;
  credentialProfile?: string | null;
  mcpServers?: BridgeMcpServer[];
  credentialSource?: ClaudeGatewayCredentialSource;
}) {
  params = { ...params, mcpServers: withAgentPeersMcpServer(params.mcpServers) };
  const gateway = await prepareClaudeGatewayLaunch(params);
  const preparedParams = gateway ? {
    ...params,
    model: gateway.rawModel,
    accountId: null,
    credentialSource: gateway.credentialSource,
    env: { ...(params.env ?? {}), ...gateway.environment },
  } : params;
  return requestBridge<PrewarmWorkerResult>(
    "/prewarm/worker",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(preparedParams),
    },
    "Prewarm worker",
    { retryIndefinitely: false },
  );
}

export async function spawnAgent(params: {
  type: string;
  cwd: string;
  name: string;
  mode?: string;
  env?: Record<string, string>;
  credentialProfile?: string;
  accountId?: string | null;
  model?: string;
  effort?: string;
  skillRoots?: string[];
  mcpServers?: BridgeMcpServer[];
  resumeSessionId?: string;
  credentialSource?: ClaudeGatewayCredentialSource;
}) {
  params = { ...params, mcpServers: withAgentPeersMcpServer(params.mcpServers) };
  const gateway = await prepareClaudeGatewayLaunch({ ...params, workerId: params.name });
  const normalizedModel = gateway?.rawModel ?? (params.model ? normalizeModelForWorkerType(params.type, params.model) : undefined);
  const { model: _model, ...restParams } = params;
  const normalizedParams = {
    ...restParams,
    ...(normalizedModel ? { model: normalizedModel } : {}),
    ...(gateway ? {
      accountId: null,
      credentialSource: gateway.credentialSource,
      env: { ...(params.env ?? {}), ...gateway.environment },
    } : {}),
  };

  return requestBridge<AgentRecord>(
    "/agents",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(normalizedParams),
    },
    "Spawn",
  );
}

export async function askAgent(
  name: string,
  prompt: string,
  imageAttachments?: Array<{ path: string; mimeType: string }>,
  options: {
    signal?: AbortSignal;
    expectedTurnGeneration?: number;
    /**
     * Called once the agent has taken the prompt. The HTTP response alone does
     * not show that: the runtime opens the stream before it refuses a busy agent.
     */
    onAccepted?: () => void | Promise<void>;
  } = {},
) {
  // Ambient by default: `runWorkerTurn` publishes the turn's signal, so stop and
  // steer reach this fetch without every intermediate caller threading it.
  const signal = options.signal ?? currentWorkerTurnSignal();
  const capturedTurnGeneration = options.expectedTurnGeneration
    ?? await captureWorkerTurnGeneration(name);
  const assertTurnIsCurrent = async () => {
    if (
      capturedTurnGeneration !== null
      && !(await isWorkerTurnGenerationCurrent(name, capturedTurnGeneration))
    ) {
      throw workerTurnSupersededError(name);
    }
  };
  let promptAccepted = false;

  try {
    return await retryBridgeRequest(async () => {
      // Cancellation closes the active ask stream. Before retrying what looks
      // like a transient connection failure, confirm an interrupt has not
      // advanced this persisted worker's generation.
      await assertTurnIsCurrent();
      const path = `/agents/${name}/ask?stream=true`;
      const body: Record<string, unknown> = { prompt };
      if (imageAttachments?.length) {
        body.imageAttachments = imageAttachments;
      }
      const res = await fetch(`${BRIDGE_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        let detail = `${res.status} ${res.statusText}`;
        try {
          const payload = await res.json() as { error?: unknown };
          if (typeof payload.error === "string" && payload.error.trim()) {
            detail = payload.error.trim();
          }
        } catch {
          // ignore malformed/non-json bodies and fall back to status text
        }
        throw Object.assign(new Error(`Ask failed: ${detail}`), {
          status: res.status,
          retryable: isAgentBusyError(detail) ? false : undefined,
        });
      }
      promptAccepted = true;
      const result = await readAskStream(res, signal, options.onAccepted).catch((error: unknown) => {
        // The stream opens before the runtime checks for a running turn, so a
        // refusal arrives inside it.
        if (isAgentBusyError(error)) promptAccepted = false;
        throw error;
      });
      // Some runtimes acknowledge cancellation with a normal terminal frame
      // instead of a connection error. Fence that late success as well.
      await assertTurnIsCurrent();
      // Claude sometimes finishes normally with only its quota notice. Route
      // that terminal response through the callers' existing quota recovery
      // handlers before they persist a healthy completion and mark it done.
      const quotaNotice = result.state === "idle" || result.state === "error" || result.state === "stopped"
        ? providerQuotaNoticeText(result.response)
        : null;
      if (quotaNotice) {
        throw Object.assign(new Error(quotaNotice), { retryable: false });
      }
      return result;
    }, {
      maxDelayMs: BRIDGE_CONNECTION_RESET_MAX_BACKOFF_MS,
      operationLabel: `Ask /agents/${name}/ask`,
      // An aborted turn must die on the spot. Without this, an abort mid-stream
      // reads as a connection failure and the "retry indefinitely" path revives
      // the very turn the user just stopped.
      retryIndefinitelyWhen: (error) =>
        !isWorkerTurnAbortedError(error)
        && isRecoverableBridgeConnectionError(error)
        && !isBridgeConnectionRefused(error),
    });
  } catch (error) {
    if (isWorkerTurnSupersededError(error) || isWorkerTurnAbortedError(error)) {
      if (promptAccepted) throw error;
      // A copy: an abort error is shared by everything the turn was running.
      throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), {
        name: error instanceof Error ? error.name : "Error",
        promptAccepted: false,
      });
    }
    if (isBridgeConnectionRefused(error)) {
      throw new Error(
        `OmniHarness agent runtime is not running at ${BRIDGE_URL}. Start it with pnpm dev or ` +
        `pnpm exec tsx scripts/agent-runtime.ts. Original error: ${describeError(error)}`,
      );
    }

    const detail = describeError(error);
    const normalizedDetail = stripRepeatedActionPrefix(detail, "Ask");

    throw new Error(`Ask failed: ${normalizedDetail}`);
  }
}

type BridgeReadOptions = {
  retryIndefinitely?: boolean;
  /** Abort the request (and any retries) once this much time has passed. */
  timeoutMs?: number;
};

function bridgeReadInit(options: BridgeReadOptions): RequestInit {
  return options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {};
}

export async function getAgent(name: string, options: BridgeReadOptions = {}) {
  const agent = await requestBridge<unknown>(`/agents/${name}`, bridgeReadInit(options), "Get agent", options);
  return normalizeAgentRecord(agent);
}

/** Agent name owning a peer-messaging token, or null when no live agent holds it. */
export async function resolveAgentPeerToken(token: string): Promise<string | null> {
  const res = await fetch(`${BRIDGE_URL}/agent-peers/resolve`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token }),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Resolve agent peer token failed: ${res.status} ${res.statusText}`);
  const payload = await res.json() as { name?: unknown };
  return typeof payload.name === "string" && payload.name ? payload.name : null;
}

export async function listAgents(options: BridgeReadOptions = {}) {
  const agents = await requestBridge<unknown>("/agents", bridgeReadInit(options), "List agents", options);
  return Array.isArray(agents) ? agents : [];
}

export async function getAgentOutput(name: string, options: { cursor?: number; limit?: number } = {}) {
  const params = new URLSearchParams();
  if (options.cursor !== undefined) {
    params.set("cursor", String(options.cursor));
  }
  if (options.limit !== undefined) {
    params.set("limit", String(options.limit));
  }
  const suffix = params.toString() ? `?${params.toString()}` : "";
  return requestBridge<AgentOutputPage>(`/agents/${name}/output${suffix}`, {}, "Get agent output");
}

export async function cancelAgent(name: string) {
  return requestBridge<unknown>(
    `/agents/${name}`,
    {
      method: "DELETE",
    },
    "Cancel",
  );
}

/**
 * Cancel only the worker's active turn (and any pending permissions) while
 * keeping the worker process and ACP session alive. This is the control-plane
 * primitive behind Escape-to-interrupt: the current turn stops but the worker
 * stays ready to receive the queued/draft follow-up immediately.
 *
 * Distinct from `cancelAgent`, which fully stops the worker via DELETE.
 */
export async function cancelAgentTurn(name: string) {
  return requestBridge<{ ok: boolean; name: string; cancelledPermissions: number }>(
    `/agents/${name}/cancel`,
    {
      method: "POST",
    },
    "Cancel turn",
    { retryIndefinitely: false },
  );
}

export type SteerAgentTurnResult =
  | { name: string; outcome: "injected"; outputBoundaryEntryId?: string | null }
  | { name: string; outcome: "promptRequired"; reason: "unsupported" | "no_prompt_in_flight" | "adapter_idle" }
  | { name: string; outcome: "failed"; reason: string };

/**
 * Deliver a message into the worker's running turn without cancelling it
 * (AGY concurrent prompt or ACP `_session/steering`). Only `injected` confirms receipt; every
 * other outcome leaves delivery to the caller. Not retried: a retry after an
 * ambiguous failure could inject the same message twice.
 */
export async function steerAgentTurn(
  name: string,
  prompt: string,
  imageAttachments?: Array<{ path: string; mimeType: string }>,
) {
  return requestBridge<SteerAgentTurnResult>(
    `/agents/${name}/steer`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, ...(imageAttachments?.length ? { imageAttachments } : {}) }),
    },
    "Steer turn",
    { retryIndefinitely: false },
  );
}

export async function cancelAgentTerminalProcess(name: string, processId: string, toolCallId?: string | null) {
  return requestBridge<unknown>(
    `/agents/${name}/terminals/${encodeURIComponent(processId)}/cancel`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolCallId }),
    },
    "Cancel terminal",
  );
}

export async function approvePermission(name: string, optionId?: string, requestId?: number) {
  return requestBridge<unknown>(
    `/agents/${name}/approve`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(optionId ? { optionId } : {}), ...(requestId !== undefined ? { requestId } : {}) }),
    },
    "Approve",
  );
}

export async function denyPermission(name: string, optionId?: string, requestId?: number) {
  return requestBridge<unknown>(
    `/agents/${name}/deny`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(optionId ? { optionId } : {}), ...(requestId !== undefined ? { requestId } : {}) }),
    },
    "Deny",
  );
}

export type ElicitationAnswer =
  | { action: "accept"; content: Record<string, string | number | boolean | string[]> }
  | { action: "decline" }
  | { action: "cancel" };

export async function respondElicitation(name: string, answer: ElicitationAnswer, requestId?: number) {
  return requestBridge<unknown>(
    `/agents/${name}/elicitation`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...answer, ...(requestId !== undefined ? { requestId } : {}) }),
    },
    "Respond elicitation",
  );
}

export async function setWorkerMode(name: string, mode: string) {
  return requestBridge<unknown>(
    `/agents/${name}/mode`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode }),
    },
    "Set mode",
  );
}

export async function invokeAgentAcpMethod(
  name: string,
  method: string,
  params: Record<string, unknown> = {},
  notification = false,
) {
  return requestBridge<{ ok: true; result?: unknown }>(
    `/agents/${name}/acp`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ method, params, notification }),
    },
    "Invoke ACP method",
  );
}
