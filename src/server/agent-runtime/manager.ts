import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { constants, accessSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "fs";
import { readFile } from "fs/promises";
import { request as httpRequest } from "http";
import { request as httpsRequest } from "https";
import { homedir } from "os";
import { lowerWorkerProcessPriority } from "@/server/worker-process-priority";
import { basename, dirname, isAbsolute, join } from "path";
import { Readable, Writable } from "stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  appendElicitationOutcomeEntry as appendExtractedElicitationOutcomeEntry,
  appendPermissionOutcomeEntry as appendExtractedPermissionOutcomeEntry,
  findAutoApprovePermissionOptionId as findExtractedAutoApprovePermissionOptionId,
  findPermissionOptionId as findExtractedPermissionOptionId,
  RuntimeClient as ExtractedRuntimeClient,
  setPromptSuggestion,
  settleUnpromptedTurnAfterCancel,
} from "./acp/runtime-client";
import { PROMPT_SUGGESTIONS_SETTING } from "@/shared/prompt-suggestion";
import { operationalClientCapabilities } from "./acp/capability-registry";
import {
  abortWorkerPlanStartup,
  completeWorkerPlanStartup,
  createWorkerPlanStartupContext,
  initializeWorkerPlanSession,
} from "./acp/plan-stream";
import { invokeAgentRequest, sendAgentNotification } from "./acp/agent-methods";
import { initializeWorkerGoalSession } from "./acp/goal-state";
import { normalizeGoalAgentCapabilities } from "./acp/goal-normalization";
import { redactGoalErrorMessage } from "@/server/runs/goal-errors";
import { sanitizeAcpStream } from "./acp-stream-sanitizer";
import { applyCodexBridgeEnv, buildCodexAcpConfig, buildCodexConfigArgs, resolveCodexSessionMode, shouldSetRequestedMode } from "./codex";
import { normalizeReasoningEffort } from "@/shared/reasoning-effort";
import { isFullAccessPermissionMode, resolveNativeSessionMode } from "@/shared/worker-permission-modes";
import { SUPPORTED_WORKER_TYPES } from "@/shared/worker-types";
import { refuseRetiredWorker } from "@/server/workers/provider-support";
import { isRecoverableBridgeConnectionError, retryBridgeRequest } from "@/server/bridge-client/retry";
import { CLI_SELF_UPDATE_OFF, codexModelCatalogConfigArgs, commandAvailable, createToolDiagnostics, refreshCachedLoginShellPath, resolveClaudeAcpCommand, stripAmbientCodexSessionEnv, stripRunnerControlEnv, withCodexStandardTooling, withManagedPath } from "./tool-env";
import {
  appendOutputEntry,
  openAgentOutputArchive,
  renderOutputEntries,
  resolveAgentOutputArchivePath,
  resolveAgentRuntimeDataDir,
  selectLiveOutputEntries,
} from "./output-store";
import { RuntimeOutputRetentionManager } from "./output-retention";
import type {
  AgentRecord,
  AgentRuntimeConfig,
  AskResult,
  CancelTerminalProcessResult,
  DoctorResult,
  ElicitationResponse,
  PendingElicitation,
  PendingPermission,
  PromptTurnWatch,
  StartAgentInput,
} from "./types";
import { RuntimeHttpError } from "./types";
import {
  applyProviderConfigOptions,
  beginProviderConfigChange,
  markProviderConfigUnconfirmed,
  rejectProviderConfigChange,
} from "./config-state";
import {
  applyAccountCredentialEnv,
  resolveAccountCredentials,
} from "@/server/accounts/account-resolver";
import { attachAgentPeerToken } from "./agent-peer-token";
import {
  computeEnvFingerprint,
  computeWorkerPoolKey,
  WorkerPool,
} from "./worker-pool";
import { MemoryTracer } from "./memory-trace";
import { hasArmedWake } from "./acp/armed-wakes";
import { hasRunningServer, RUNNING_SERVER_MAX_IDLE_MS } from "./running-servers";
import {
  resolveRuntimeResourceSettings,
  RUNTIME_RESOURCE_SETTING_KEYS,
} from "@/lib/runtime-resource-settings";
import {
  acquireWorkerSpawnResources,
  assessResourcePressure,
  readSystemResourceSnapshot,
  type ResourcePressureLevel,
  type SystemResourceSnapshotProvider,
} from "./resource-admission";
import { emitNamedEvent } from "@/server/events/named-events";
import { validateClaudeGatewayRuntimeRequest } from "@/lib/claude-model-gateway";
import {
  resolveClaudeSessionModel,
  type ClaudeSessionModelOption,
  type ClaudeSessionModelOutcome,
} from "@/lib/claude-session-model";
import type { ResolvedAccountCredentials } from "@/server/accounts/account-resolver";
import { t } from "@/lib/i18n-core";
import { selectOpenCodeModel } from "./opencode-model";
import { splitAntigravityModel } from "@/shared/antigravity-model";
import { ANTIGRAVITY_COMMAND, buildAntigravityArgs, readAntigravityModel, selectAntigravityModel } from "./antigravity";
import { bridgeOpenCodeCredentials } from "./opencode-credentials";

const MAX_STDERR_LINES = 50;
const ENDPOINT_TIMEOUT_MS = 750;
const WORKER_CONNECTION_RESET_MAX_BACKOFF_MS = 15 * 60_000;
// Allow cold ACP startup to complete before declaring a launch failed.
const DEFAULT_AGENT_STARTUP_TIMEOUT_MS = 90_000;
const CLAUDE_THINKING_DISPLAY_ARGS = {
  "thinking-display": "summarized",
} as const;

type EnvLike = Record<string, string | undefined>;

type StartingAgentResources = {
  child?: ChildProcessWithoutNullStreams;
  client: ExtractedRuntimeClient;
  managedSkillLinks: string[];
};

type EndpointCheckResult = {
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  errorCode: string | null;
};

const endpointCheckCache = new Map<string, { result: EndpointCheckResult | null; refreshing: boolean }>();

function defaultCommandFor(type: string, model: string | null, env: EnvLike, mode?: string | null, extraCodexArgs: string[] = []): { command: string; args: string[] } | null {
  switch (type) {
    case "claude":
      return { command: resolveClaudeAcpCommand(env), args: [] };
    case "codex":
      return { command: "codex-acp", args: [...buildCodexConfigArgs({ model }), ...extraCodexArgs] };
    case "opencode":
      return { command: "opencode", args: ["acp"] };
    case "antigravity":
      return { command: ANTIGRAVITY_COMMAND, args: buildAntigravityArgs() };
    default:
      return null;
  }
}

function userHomeFromEnv(env: EnvLike) {
  return env.HOME?.trim() || homedir();
}

function bridgeCredentialFileIfMissing(source: string, target: string) {
  if (!existsSync(source) || existsSync(target)) {
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  try {
    symlinkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

function bridgeDirectoryIfMissing(source: string, target: string) {
  if (!existsSync(source) || existsSync(target)) {
    return;
  }
  if (!statSync(source).isDirectory()) {
    return;
  }
  mkdirSync(dirname(target), { recursive: true });
  try {
    symlinkSync(source, target, "dir");
  } catch {
    cpSync(source, target, { recursive: true });
  }
}

function bridgeProjectScopedCliCredentials(type: string, env: EnvLike) {
  if (type === "codex") {
    const scopedHome = env.CODEX_HOME?.trim();
    if (!scopedHome) return;
    const globalHome = join(userHomeFromEnv(env), ".codex");
    for (const fileName of ["auth.json", "config.toml"]) {
      bridgeCredentialFileIfMissing(join(globalHome, fileName), join(scopedHome, fileName));
    }
  }

  if (type === "claude") {
    const scopedConfigDir = env.CLAUDE_CONFIG_DIR?.trim();
    if (!scopedConfigDir) return;
    const globalHome = join(userHomeFromEnv(env), ".claude");
    bridgeDirectoryIfMissing(join(globalHome, "skills"), join(scopedConfigDir, "skills"));
    return;
  }

  if (type === "opencode") {
    const homeDir = userHomeFromEnv(env);
    const scopedConfigDir = env.OPENCODE_CONFIG_DIR?.trim();
    const scopedDataHome = env.XDG_DATA_HOME?.trim();
    const scopedStateHome = env.XDG_STATE_HOME?.trim();
    const scopedCacheHome = env.XDG_CACHE_HOME?.trim();

    if (scopedConfigDir) {
      bridgeDirectoryIfMissing(join(homeDir, ".config", "opencode"), scopedConfigDir);
      mkdirSync(scopedConfigDir, { recursive: true });
    }
    if (scopedDataHome) {
      const scopedDataDir = join(scopedDataHome, "opencode");
      mkdirSync(scopedDataDir, { recursive: true });
      bridgeCredentialFileIfMissing(join(homeDir, ".local", "share", "opencode", "auth.json"), join(scopedDataDir, "auth.json"));
      bridgeOpenCodeCredentials(join(homeDir, ".local", "share", "opencode", "opencode.db"), join(scopedDataDir, "opencode.db"));
    }
    if (scopedStateHome) {
      mkdirSync(join(scopedStateHome, "opencode"), { recursive: true });
    }
    if (scopedCacheHome) {
      mkdirSync(join(scopedCacheHome, "opencode"), { recursive: true });
    }
  }
}

function applyClaudeKeychainOAuthToken(env: EnvLike) {
  // omniharness spawns claude with a project-scoped CLAUDE_CONFIG_DIR, so the
  // worker process does not see the user's global ~/.claude state and the
  // underlying `claude` binary reports "Authentication required" on every
  // session/prompt. The user's OAuth credentials live in the macOS Keychain
  // entry "Claude Code-credentials"; extract the access token and forward it
  // as CLAUDE_CODE_OAUTH_TOKEN (the env var Claude Code 2.x reads at startup)
  // so OAuth-only users can talk to claude through ACP without configuring an
  // explicit ANTHROPIC_API_KEY.
  if (env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    return;
  }

  // Not every install keeps its OAuth tokens in the Keychain — plenty of
  // machines only have ~/.claude/.credentials.json. Reading the Keychain alone
  // made this a silent no-op there, so a scoped-config-dir worker launched with
  // no credential at all and the API answered "403 Account suspended", which
  // reads as a billing problem rather than a missing token.
  const token = readClaudeKeychainAccessToken() ?? readClaudeCredentialsFileAccessToken(env);
  if (token) {
    env.CLAUDE_CODE_OAUTH_TOKEN = token;
  }
}

function parseClaudeOAuthAccessToken(raw: string) {
  let parsed: { claudeAiOauth?: { accessToken?: string; expiresAt?: number } };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return null;
  }
  const token = parsed.claudeAiOauth?.accessToken?.trim();
  if (!token) {
    return null;
  }
  // An env-supplied token is static: Claude Code will not refresh it. Injecting
  // one that has already expired only trades "no credential" for "dead
  // credential", so leave it out and let the real config dir handle refresh.
  const expiresAt = parsed.claudeAiOauth?.expiresAt;
  if (typeof expiresAt === "number" && expiresAt <= Date.now()) {
    return null;
  }
  return token;
}

function readClaudeKeychainAccessToken() {
  if (process.platform !== "darwin") {
    return null;
  }
  try {
    const raw = String(execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], {
      encoding: "utf8",
      timeout: 1_500,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    })).trim();
    return raw ? parseClaudeOAuthAccessToken(raw) : null;
  } catch {
    return null;
  }
}

function readClaudeCredentialsFileAccessToken(env: EnvLike) {
  try {
    const credentialsPath = join(userHomeFromEnv(env), ".claude", ".credentials.json");
    if (!existsSync(credentialsPath)) {
      return null;
    }
    return parseClaudeOAuthAccessToken(readFileSync(credentialsPath, "utf8"));
  } catch {
    return null;
  }
}

function applyProjectScopedCliStorage(type: string, cwd: string, env: EnvLike, options: { bridgeCredentials?: boolean } = {}) {
  const cliHome = join(cwd, ".omniharness", "cli-home");
  let shouldBridgeCredentials = false;
  if (type === "codex") {
    const codexHome = join(cliHome, "codex", "home");
    if (!env.CODEX_HOME?.trim()) {
      env.CODEX_HOME = codexHome;
      shouldBridgeCredentials = true;
    }
    if (!env.CODEX_SQLITE_HOME?.trim()) {
      env.CODEX_SQLITE_HOME = join(cliHome, "codex", "sqlite");
    }
  }
  if (type === "claude" && !env.CLAUDE_CONFIG_DIR?.trim()) {
    env.CLAUDE_CONFIG_DIR = join(cliHome, "claude");
    shouldBridgeCredentials = true;
  }
  if (type === "opencode") {
    const opencodeHome = join(cliHome, "opencode");
    let opencodeUsesScopedStorage = false;
    if (!env.OPENCODE_CONFIG_DIR?.trim()) {
      env.OPENCODE_CONFIG_DIR = join(opencodeHome, "config");
      opencodeUsesScopedStorage = true;
    }
    if (!env.XDG_DATA_HOME?.trim()) {
      env.XDG_DATA_HOME = join(opencodeHome, "data");
      opencodeUsesScopedStorage = true;
    }
    if (!env.XDG_STATE_HOME?.trim()) {
      env.XDG_STATE_HOME = join(opencodeHome, "state");
      opencodeUsesScopedStorage = true;
    }
    if (!env.XDG_CACHE_HOME?.trim()) {
      env.XDG_CACHE_HOME = join(opencodeHome, "cache");
      opencodeUsesScopedStorage = true;
    }
    if (opencodeUsesScopedStorage) {
      shouldBridgeCredentials = true;
    }
  }
  if (shouldBridgeCredentials && options.bridgeCredentials !== false) {
    bridgeProjectScopedCliCredentials(type, env);
  }
}

function buildSessionMeta(agentType: string | undefined, skillRoots: string[]) {
  const meta: Record<string, unknown> = {};
  if (skillRoots.length > 0) {
    meta["omniharness/skillRoots"] = skillRoots;
  }
  if (agentType === "claude") {
    meta.claudeCode = {
      options: {
        extraArgs: CLAUDE_THINKING_DISPLAY_ARGS,
        settings: {
          showThinkingSummaries: true,
        },
      },
    };
  }
  return Object.keys(meta).length > 0 ? meta : undefined;
}

function nowIso() {
  return new Date().toISOString();
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readPositiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

function startupTimeout(label: string, timeoutMs: number): Promise<never> {
  return new Promise((_, reject) => {
    const timeout = setTimeout(() => {
      reject(new RuntimeHttpError(400, `${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref?.();
  });
}

/** Sessionless claude-agent-acp request for the models Claude Code knows. */
const CLAUDE_PROVIDER_MODELS_METHOD = "_providers/models";

/**
 * Reads `{ knownModels: [{ id, name }] }` from `_providers/models`, keeping
 * the adapter's order: built-in models first, then confirmed candidates.
 * Rows without a `claude-` id are dropped: the catalog pins models by
 * canonical id, so aliases (`opus`, `default`) must never reach it.
 */
export function parseClaudeKnownModels(answer: unknown): Array<{ value: string; label: string }> {
  const rows = asRecord(answer)?.knownModels;
  if (!Array.isArray(rows)) {
    throw new RuntimeHttpError(502, "Claude model discovery answer had no knownModels list");
  }
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    const record = asRecord(row);
    const value = asNonEmptyString(record?.id)?.trim();
    if (!value || !value.startsWith("claude-") || seen.has(value)) return [];
    seen.add(value);
    return [{ value, label: asNonEmptyString(record?.name)?.trim() || value }];
  });
}

function updateContextUsage(record: AgentRecord, patch: Partial<NonNullable<AgentRecord["contextUsage"]>>) {
  const existing: NonNullable<AgentRecord["contextUsage"]> = record.contextUsage ?? {
    inputTokens: null,
    outputTokens: null,
    totalTokens: null,
    maxTokens: null,
    fullnessPercent: null,
  };
  const inputTokens = finiteNumber(patch.inputTokens) ?? existing.inputTokens ?? null;
  const outputTokens = finiteNumber(patch.outputTokens) ?? existing.outputTokens ?? null;
  const totalTokens = finiteNumber(patch.totalTokens) ?? existing.totalTokens ?? null;
  const maxTokens = finiteNumber(patch.maxTokens) ?? existing.maxTokens ?? null;
  const explicitFullnessPercent = finiteNumber(patch.fullnessPercent);
  const fullnessPercent = explicitFullnessPercent ?? (
    totalTokens !== null && maxTokens !== null && maxTokens > 0
      ? Math.min(100, Math.max(0, (totalTokens / maxTokens) * 100))
      : existing.fullnessPercent ?? null
  );

  record.contextUsage = {
    inputTokens,
    outputTokens,
    totalTokens,
    maxTokens,
    fullnessPercent,
  };
}

/**
 * Per-turn usage from a prompt response. Its `totalTokens` is a cumulative spend
 * counter for the whole session, not the live context size — a long session
 * reports millions against a 200k window. `contextUsage.totalTokens` means
 * "tokens currently in context" and drives `fullnessPercent`, so letting prompt
 * usage write it pinned every long-running agent to 100% full forever.
 *
 * Only the runtime client's `session/update` usage (`used`/`size`)
 * measures the live window, and it is the sole source of `maxTokens`. So once a
 * window is known, leave the context fields to it and record spend only.
 */
function applyPromptUsage(record: AgentRecord, usage: unknown) {
  const payload = asRecord(usage);
  if (!payload) {
    return;
  }

  const hasSessionReportedWindow = finiteNumber(record.contextUsage?.maxTokens) !== null;
  updateContextUsage(record, {
    inputTokens: finiteNumber(payload.inputTokens),
    outputTokens: finiteNumber(payload.outputTokens),
    ...(hasSessionReportedWindow ? {} : { totalTokens: finiteNumber(payload.totalTokens) }),
  });
}

function expandHomePath(input: string, env: EnvLike = process.env) {
  if (input.startsWith("~/")) {
    return join(env.HOME || homedir(), input.slice(2));
  }
  return input;
}

function asStringArray(value: unknown, field: string): string[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0)) {
    throw new RuntimeHttpError(400, `${field} must be an array of non-empty strings.`);
  }
  return value.map((item) => item.trim());
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const ABSORBED_PROMPT = Symbol("absorbed-prompt");

/** ACP steering extension method: injects a message into the running turn. */
export const ACP_STEER_METHOD = "_session/steering";

export type SteerAgentResult =
  /** `outputBoundaryEntryId`: the last output entry that existed when the
   *  steer landed. Everything up to it was written before the steer, so the
   *  control plane persists it ahead of the steer's transcript entry. */
  | { name: string; outcome: "injected"; outputBoundaryEntryId: string | null }
  | { name: string; outcome: "promptRequired"; reason: "unsupported" | "no_prompt_in_flight" | "adapter_idle" }
  | { name: string; outcome: "failed"; reason: string };

/** The steering capability is advertised in the top-level initialize `_meta`
 *  (a sibling of `agentCapabilities`), not inside `agentCapabilities`. */
function readSteeringSupport(initialization: Record<string, unknown> | null | undefined) {
  const meta = asRecord(initialization?._meta);
  return asRecord(meta?.steering)?.supported === true;
}

/** claude-agent-acp advertises `_meta.claudeCode.promptQueueing` at initialize. */
function adapterQueuesPrompts(record: AgentRecord) {
  const meta = asRecord(record.agentCapabilities?._meta);
  return asRecord(meta?.claudeCode)?.promptQueueing === true;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function findSessionConfigOption(options: unknown[], configId: string): Record<string, unknown> | null {
  const normalizedId = configId.trim().toLowerCase();
  for (const option of options) {
    const record = asRecord(option);
    if (asNonEmptyString(record?.id)?.toLowerCase() === normalizedId) {
      return record;
    }
  }
  return null;
}

function sessionConfigValue(options: unknown[], configId: string): string | null {
  return asNonEmptyString(findSessionConfigOption(options, configId)?.currentValue);
}

/**
 * Flatten a select config option's choices. The ACP adapter allows a choice to
 * be a group (`{ name, options: [...] }`) instead of a leaf value.
 */
function sessionConfigChoices(option: Record<string, unknown> | null): ClaudeSessionModelOption[] {
  const choices = Array.isArray(option?.options) ? option.options : [];
  return choices.flatMap((choice) => {
    const record = asRecord(choice);
    if (!record) {
      return [];
    }
    if (Array.isArray(record.options)) {
      return sessionConfigChoices(record);
    }
    const value = asNonEmptyString(record.value);
    return value
      ? [{ value, name: asNonEmptyString(record.name), description: asNonEmptyString(record.description) }]
      : [];
  });
}

export function normalizeMcpServers(value: unknown, field: string): acp.McpServer[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new RuntimeHttpError(400, `${field} must be an array.`);
  }

  return value.map((item, index) => {
    const record = asRecord(item);
    if (!record) {
      throw new RuntimeHttpError(400, `${field}[${index}] must be an object.`);
    }
    if (record.type !== "stdio" && record.type !== "http" && record.type !== "sse" && record.type !== "acp") {
      throw new RuntimeHttpError(400, `${field}[${index}].type must be stdio, http, sse, or acp.`);
    }
    if (typeof record.name !== "string" || record.name.trim().length === 0) {
      throw new RuntimeHttpError(400, `${field}[${index}].name is required.`);
    }

    if (record.type === "stdio") {
      if (typeof record.command !== "string" || record.command.trim().length === 0) {
        throw new RuntimeHttpError(400, `${field}[${index}].command is required for stdio MCP servers.`);
      }
      return {
        type: "stdio",
        name: record.name.trim(),
        command: record.command.trim(),
        args: asStringArray(record.args, `${field}[${index}].args`),
        env: normalizeNameValueList(record.env, `${field}[${index}].env`),
        ...(record._meta != null ? { _meta: record._meta as Record<string, unknown> } : {}),
      };
    }

    if (record.type === "acp") {
      if (typeof record.id !== "string" || record.id.trim().length === 0) {
        throw new RuntimeHttpError(400, `${field}[${index}].id is required for ACP MCP servers.`);
      }
      return {
        type: "acp",
        id: record.id.trim(),
        name: record.name.trim(),
        ...(record._meta != null ? { _meta: record._meta as Record<string, unknown> } : {}),
      };
    }

    if (typeof record.url !== "string" || record.url.trim().length === 0) {
      throw new RuntimeHttpError(400, `${field}[${index}].url is required for ${record.type} MCP servers.`);
    }
    return {
      type: record.type,
      name: record.name.trim(),
      url: record.url.trim(),
      headers: normalizeNameValueList(record.headers, `${field}[${index}].headers`),
      ...(record._meta != null ? { _meta: record._meta as Record<string, unknown> } : {}),
    } as acp.McpServer;
  });
}

function normalizeNameValueList(value: unknown, field: string): Array<{ name: string; value: string; _meta?: Record<string, unknown> | null }> {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new RuntimeHttpError(400, `${field} must be an array.`);
  }
  return value.map((item, index) => {
    const record = asRecord(item);
    if (!record || typeof record.name !== "string" || typeof record.value !== "string") {
      throw new RuntimeHttpError(400, `${field}[${index}] must include string name and value.`);
    }
    return {
      name: record.name,
      value: record.value,
      ...(record._meta != null ? { _meta: record._meta as Record<string, unknown> } : {}),
    };
  });
}

function executableExists(filePath: string) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function commandExists(command: string, env: EnvLike): boolean {
  const expanded = expandHomePath(command, env);
  return expanded.includes("/") ? executableExists(expanded) : commandAvailable(expanded, { env });
}

function pushStderrLine(buffer: string[], line: string) {
  const normalized = line.trim();
  if (!normalized) {
    return;
  }
  buffer.push(normalized);
  if (buffer.length > MAX_STDERR_LINES) {
    buffer.splice(0, buffer.length - MAX_STDERR_LINES);
  }
}

function sanitizePathPart(input: string) {
  const sanitized = input.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || "skill";
}

function discoverSkillDirs(skillRoot: string, env: EnvLike): string[] {
  const expanded = expandHomePath(skillRoot, env);
  if (!existsSync(expanded)) {
    throw new RuntimeHttpError(400, `skill root not found: ${skillRoot}`);
  }
  if (!statSync(expanded).isDirectory()) {
    throw new RuntimeHttpError(400, `skill root is not a directory: ${skillRoot}`);
  }
  if (existsSync(join(expanded, "SKILL.md"))) {
    return [expanded];
  }
  return readdirSync(expanded, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => join(expanded, entry.name))
    .filter((candidate) => existsSync(join(candidate, "SKILL.md")));
}

function materializeSkillRoots(cwd: string, workerName: string, skillRoots: string[], env: EnvLike): string[] {
  if (skillRoots.length === 0) {
    return [];
  }

  const skillsDir = join(cwd, ".agents", "skills");
  mkdirSync(skillsDir, { recursive: true });
  const createdLinks: string[] = [];
  try {
    for (const skillRoot of skillRoots) {
      const skillDirs = discoverSkillDirs(skillRoot, env);
      if (skillDirs.length === 0) {
        throw new RuntimeHttpError(400, `skill root contains no skill directories: ${skillRoot}`);
      }
      for (const skillDir of skillDirs) {
        const linkBase = `omniharness-${sanitizePathPart(workerName)}-${sanitizePathPart(basename(skillDir))}`;
        let linkPath = join(skillsDir, linkBase);
        let suffix = 2;
        while (existsSync(linkPath)) {
          linkPath = join(skillsDir, `${linkBase}-${suffix}`);
          suffix += 1;
        }
        symlinkSync(skillDir, linkPath, "dir");
        createdLinks.push(linkPath);
      }
    }
    return createdLinks;
  } catch (error) {
    cleanupSkillLinks(createdLinks);
    throw error;
  }
}

function cleanupSkillLinks(linkPaths: string[]) {
  for (const linkPath of linkPaths) {
    try {
      if (lstatSync(linkPath).isSymbolicLink()) {
        rmSync(linkPath, { force: true, recursive: true });
      }
    } catch {
      // Best-effort cleanup for worker-scoped temporary skill links.
    }
  }
}

async function terminateUnregisteredAgentChild(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let forceTimer: NodeJS.Timeout | null = null;
    let settleTimer: NodeJS.Timeout | null = null;
    const cleanup = () => {
      child.off("exit", onExit);
      child.off("error", onError);
      if (forceTimer) clearTimeout(forceTimer);
      if (settleTimer) clearTimeout(settleTimer);
    };
    const finish = (error?: Error) => {
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const onExit = () => finish();
    const onError = (error: Error) => finish(error);

    child.once("exit", onExit);
    child.once("error", onError);
    try {
      child.kill("SIGTERM");
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    forceTimer = setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      try {
        child.kill("SIGKILL");
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      settleTimer = setTimeout(() => {
        finish(new Error(`Agent process ${child.pid ?? "unknown"} did not exit after SIGKILL.`));
      }, 500);
    }, 500);
  });
}

function describeUnknownError(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

let closedPipeConsoleSuppressionDepth = 0;
let originalConsoleError: typeof console.error | null = null;

function collectErrorCodes(value: unknown, seen = new Set<unknown>()): string[] {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);
  const record = value as { code?: unknown; cause?: unknown };
  return [
    typeof record.code === "string" ? record.code : null,
    ...collectErrorCodes(record.cause, seen),
  ].filter((code): code is string => Boolean(code));
}

function isClosedPipeAcpWriteConsoleError(args: unknown[]) {
  if (args[0] !== "ACP write error:") {
    return false;
  }
  const codes = new Set(collectErrorCodes(args[1]));
  return codes.has("EPIPE")
    || codes.has("ABORT_ERR")
    || codes.has("ERR_STREAM_PREMATURE_CLOSE")
    || codes.has("ERR_STREAM_DESTROYED");
}

async function suppressClosedPipeAcpWriteConsoleError<T>(operation: () => Promise<T>): Promise<T> {
  if (!originalConsoleError) {
    originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      if (closedPipeConsoleSuppressionDepth > 0 && isClosedPipeAcpWriteConsoleError(args)) {
        return;
      }
      originalConsoleError?.(...args);
    };
  }

  closedPipeConsoleSuppressionDepth += 1;
  try {
    return await operation();
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    closedPipeConsoleSuppressionDepth -= 1;
    if (closedPipeConsoleSuppressionDepth === 0 && originalConsoleError) {
      console.error = originalConsoleError;
      originalConsoleError = null;
    }
  }
}

function childExitDetail(record: AgentRecord) {
  if (record.child.exitCode === null && record.child.signalCode === null) {
    return null;
  }
  return `exit code=${record.child.exitCode} signal=${record.child.signalCode}`;
}

function assertAgentCanReceiveRequest(record: AgentRecord) {
  const exitDetail = childExitDetail(record);
  if (exitDetail || record.state === "stopped") {
    const detail = record.lastError || exitDetail;
    throw new RuntimeHttpError(
      409,
      `Agent is not running: ${record.name}${detail ? ` (${detail})` : ""}`,
    );
  }
}

function isInitializeMethodNotFound(error: unknown) {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const record = error as { message?: unknown; data?: { method?: unknown } | null };
  const message = typeof record.message === "string" ? record.message : "";
  const method = typeof record.data?.method === "string" ? record.data.method : "";
  return /\bmethod not found\b/i.test(message) && (/\binitialize\b/i.test(message) || method === "initialize");
}

function normalizeAgentStartupError(input: { type: string; command: string; error: unknown; stderrBuffer: string[] }) {
  if (input.error instanceof RuntimeHttpError) {
    return input.error;
  }

  const details = {
    command: input.command,
    recentStderr: [...input.stderrBuffer],
    rawError: input.error,
  };

  if (isInitializeMethodNotFound(input.error)) {
    const commandLabel = input.command.includes("/") ? input.command : `"${input.command}"`;
    const typeSpecificHint =
      input.type === "codex"
        ? "Install codex-acp or configure an ACP-compatible Codex command."
        : "Configure an ACP-compatible command for this worker.";
    return new RuntimeHttpError(
      400,
      `${commandLabel} rejected ACP initialize. This command speaks MCP, not ACP. ${typeSpecificHint}`,
      details,
    );
  }

  return new RuntimeHttpError(
    400,
    `failed to start ${input.type} agent via ${input.command}: ${describeUnknownError(input.error)}`,
    details,
  );
}

function getTypeBaseUrl(type: string, env: EnvLike) {
  if (type === "codex") return env.OPENAI_BASE_URL || "https://api.openai.com/v1";
  if (type === "claude") return env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
  return null;
}

function getApiKeyValue(type: string, env: EnvLike) {
  if (type === "codex") return env.OPENAI_API_KEY?.trim() || null;
  if (type === "claude") return env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || null;
  return null;
}

function getApiKeyRequirement(type: string) {
  void type;
  return { required: false, message: null as string | null };
}

function endpointCheck(urlString: string): Promise<EndpointCheckResult> {
  return new Promise((resolve) => {
    let timeout: NodeJS.Timeout | null = null;
    let settled = false;
    const finish = (result: EndpointCheckResult) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeout) {
        clearTimeout(timeout);
      }
      resolve(result);
    };

    let url: URL;
    try {
      url = new URL(urlString);
    } catch {
      finish({ reachable: false, statusCode: null, latencyMs: null, errorCode: "EINVAL" });
      return;
    }

    const start = Date.now();
    const requestImpl = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requestImpl(
      {
        method: "HEAD",
        hostname: url.hostname,
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
      },
      (res) => {
        res.resume();
        res.once("end", () => {
          finish({
            reachable: res.statusCode !== null,
            statusCode: res.statusCode ?? null,
            latencyMs: Date.now() - start,
            errorCode: null,
          });
        });
      },
    );

    timeout = setTimeout(() => {
      req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
      finish({ reachable: false, statusCode: null, latencyMs: Date.now() - start, errorCode: "ETIMEDOUT" });
    }, ENDPOINT_TIMEOUT_MS);
    timeout.unref?.();
    req.setTimeout(ENDPOINT_TIMEOUT_MS, () => {
      req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    });
    req.once("error", (error: NodeJS.ErrnoException) => {
      finish({ reachable: false, statusCode: null, latencyMs: Date.now() - start, errorCode: error.code || "UNKNOWN" });
    });
    req.end();
  });
}

function refreshEndpointCheck(urlString: string) {
  const cached = endpointCheckCache.get(urlString);
  if (cached?.refreshing) {
    return;
  }

  endpointCheckCache.set(urlString, { result: cached?.result ?? null, refreshing: true });
  void endpointCheck(urlString)
    .then((result) => {
      endpointCheckCache.set(urlString, { result, refreshing: false });
    })
    .catch(() => {
      endpointCheckCache.set(urlString, {
        result: cached?.result ?? null,
        refreshing: false,
      });
    });
}

function readCachedEndpointCheck(urlString: string): EndpointCheckResult | null {
  const cached = endpointCheckCache.get(urlString);
  refreshEndpointCheck(urlString);
  return cached?.result ?? null;
}

export class AgentRuntimeManager {
  readonly agents = new Map<string, AgentRecord>();
  private readonly promptSettlements = new WeakMap<AgentRecord, Promise<void>>();
  // AGY ends the previous RPC on each steer. The original ask still owns
  // the stream, but must follow the latest RPC for the final result and usage.
  private readonly antigravityPrompts = new WeakMap<AgentRecord, Promise<unknown>>();
  private readonly chunkSubscribers = new Map<string, Set<(chunk: string) => void>>();
  private readonly workerPool = new WorkerPool();
  private readonly startingAgentAccounts = new Map<string, string | null>();
  private readonly startingAgentResources = new Map<string, StartingAgentResources>();
  private readonly memoryTracer: MemoryTracer;
  private readonly outputRetentionManager = new RuntimeOutputRetentionManager();
  private readonly pendingAgentReaps = new Map<string, NodeJS.Timeout>();
  /** Idle stamp each protected agent was last reported under, so the skip is logged once per idle period. */
  private readonly reapSkippedIdleSince = new Map<string, string>();
  private idleReapInFlight = false;
  /** Armed wake last written for each agent, so the sweep writes only changes. */
  private readonly persistedArmedWakeAt = new Map<string, number | null>();
  private armedWakeSyncInFlight = false;
  private reapSweepTimer: NodeJS.Timeout | null = null;
  private resourcePressureTimer: NodeJS.Timeout | null = null;
  private resourcePressureCheckInFlight = false;
  private lastResourcePressureLevel: ResourcePressureLevel = "normal";
  private readonly runtimeStartedAt = Date.now();
  private lastAgentUseAt = this.runtimeStartedAt;
  private runtimeSettingsEnv: EnvLike = {};
  private outputRetentionReady = false;
  private readonly poolMemberMaxAgeMs: number;
  private readonly agentIdleTimeoutMs: number;
  private readonly agentExitGraceMs: number;
  private readonly absorbedPromptQuietMs: number;
  /** How long a steer request may take before the caller falls back to
   *  cancel-and-replace. The adapter answers as soon as the message is pushed
   *  onto the session input, so this only trips on a wedged adapter. */
  private readonly steerRequestTimeoutMs: number;

  constructor(
    private readonly options: {
      config?: AgentRuntimeConfig;
      env?: EnvLike;
      resourceSnapshotProvider?: SystemResourceSnapshotProvider;
      /** Which of these agents hold an active goal; defaults to the goal table. */
      findGoalHoldingAgents?: (names: readonly string[]) => Promise<Set<string>>;
      /** Store a worker's armed wake; defaults to the workers table. */
      persistArmedWake?: (workerId: string, wakeAt: number | null) => Promise<void>;
    } = {},
  ) {
    const baseEnv = this.options.env || process.env;
    this.outputRetentionReady = typeof baseEnv[RUNTIME_RESOURCE_SETTING_KEYS.outputLogMaxMb] === "string";
    const sizeRaw = baseEnv.OMNIHARNESS_WORKER_POOL_SIZE ?? baseEnv.OMNIHARNESS_GEMINI_POOL_SIZE;
    const parsed = sizeRaw ? Number.parseInt(sizeRaw, 10) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      this.workerPool.setMaxPerKey(parsed);
    } else {
      this.workerPool.setMaxPerKey(1);
    }
    this.workerPool.setMaxTotal(
      readPositiveInteger(baseEnv.OMNIHARNESS_WORKER_POOL_MAX_TOTAL, 4),
    );
    this.poolMemberMaxAgeMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_WORKER_POOL_MAX_AGE_MS,
      30 * 60_000,
    );
    this.agentIdleTimeoutMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_AGENT_IDLE_TIMEOUT_MS,
      30 * 60_000,
    );
    this.agentExitGraceMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_AGENT_EXIT_GRACE_MS,
      60_000,
    );
    // Longer than a queued prompt takes to show output once the turn ahead of
    // it ends (hooks plus time to first token on a large context), short
    // enough that an absorbed prompt does not hold the conversation for long.
    this.absorbedPromptQuietMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_ABSORBED_PROMPT_QUIET_MS,
      30_000,
    );
    this.steerRequestTimeoutMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_STEER_TIMEOUT_MS,
      10_000,
    );
    const sweepIntervalMs = readPositiveInteger(
      baseEnv.OMNIHARNESS_RUNTIME_SWEEP_INTERVAL_MS,
      60_000,
    );
    this.reapSweepTimer = setInterval(() => this.runReapSweep(), sweepIntervalMs);
    this.reapSweepTimer.unref?.();
    if (baseEnv.OMNIHARNESS_RESOURCE_PRESSURE !== "0") {
      const pressureIntervalMs = readPositiveInteger(
        baseEnv.OMNIHARNESS_RESOURCE_PRESSURE_INTERVAL_MS,
        30_000,
      );
      this.resourcePressureTimer = setInterval(() => {
        void this.runResourcePressureCheck();
      }, pressureIntervalMs);
      this.resourcePressureTimer.unref?.();
    }
    this.memoryTracer = new MemoryTracer({
      env: baseEnv as Record<string, string | undefined>,
      getCounts: () => ({
        agents: this.agents.size,
        poolMembers: this.workerPool.countAll(),
      }),
    });
  }

  applyRuntimeSettings(env: EnvLike, options: { emit?: boolean } = {}): { ok: true; keys: string[] } {
    const settingKeys = Object.values(RUNTIME_RESOURCE_SETTING_KEYS);
    const nextEnv = { ...this.runtimeSettingsEnv };
    const changed: string[] = [];

    for (const key of settingKeys) {
      const value = env[key];
      if (typeof value !== "string") continue;
      if (nextEnv[key] === value) continue;
      nextEnv[key] = value;
      changed.push(key);
    }

    const outputRetentionWasReady = this.outputRetentionReady;
    if (typeof env[RUNTIME_RESOURCE_SETTING_KEYS.outputLogMaxMb] === "string") {
      this.outputRetentionReady = true;
    }

    if (changed.length > 0) {
      this.runtimeSettingsEnv = nextEnv;
      if (options.emit !== false) {
        emitNamedEvent({ kind: "runtime.settings_updated", keys: changed });
      }
    }

    if (
      changed.includes(RUNTIME_RESOURCE_SETTING_KEYS.outputLogMaxMb)
      || (!outputRetentionWasReady && this.outputRetentionReady)
    ) {
      this.runOutputRetentionSweep();
    }

    return { ok: true, keys: changed };
  }

  private getRuntimeEnv(overrides: EnvLike = {}): EnvLike {
    return {
      ...(this.options.env || process.env),
      ...CLI_SELF_UPDATE_OFF,
      ...this.runtimeSettingsEnv,
      ...overrides,
    };
  }

  private async runResourcePressureCheck(): Promise<void> {
    if (this.resourcePressureCheckInFlight) return;
    this.resourcePressureCheckInFlight = true;
    try {
      const baseEnv = this.getRuntimeEnv();
      const snapshot = this.options.resourceSnapshotProvider
        ? await this.options.resourceSnapshotProvider()
        : await readSystemResourceSnapshot(process.cwd());
      const assessment = assessResourcePressure(snapshot, baseEnv);
      if (assessment.level === "normal") {
        this.lastResourcePressureLevel = "normal";
        return;
      }

      const poolMembersBefore = this.workerPool.countAll();
      const evictedPoolMembers = assessment.level === "critical"
        ? this.workerPool.evictAll()
        : 0;
      const shouldSurface =
        assessment.level !== this.lastResourcePressureLevel || evictedPoolMembers > 0;
      this.lastResourcePressureLevel = assessment.level;
      if (!shouldSurface) return;

      emitNamedEvent({
        kind: "runtime.resource_pressure",
        level: assessment.level,
        memoryFreePercent: snapshot.memoryFreePercent ?? null,
        diskFreeMb: snapshot.diskFreeMb ?? null,
        activeAgents: this.agents.size,
        poolMembers: poolMembersBefore,
        evictedPoolMembers,
        reasons: assessment.reasons,
      });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "runtime.resource_pressure",
        message: assessment.level === "critical"
          ? `System resources are critically low. OmniHarness evicted ${evictedPoolMembers} prewarmed worker${evictedPoolMembers === 1 ? "" : "s"} and will refuse new workers until resources recover.`
          : "System resources are low. OmniHarness will refuse new workers until resources recover.",
        surface: "toast",
      });
    } catch (error) {
      process.stderr.write(`[resource-pressure] check failed: ${describeUnknownError(error)}\n`);
    } finally {
      this.resourcePressureCheckInFlight = false;
    }
  }

  private runReapSweep(): void {
    try {
      this.workerPool.sweepExpired(this.poolMemberMaxAgeMs);
    } catch (error) {
      process.stderr.write(`[runtime-sweep] pool sweep failed: ${describeUnknownError(error)}\n`);
    }
    const now = Date.now();
    const staleIdleAgents: string[] = [];
    for (const [name, record] of this.agents) {
      if (this.isStaleIdleAgent(record, now)) staleIdleAgents.push(name);
    }
    if (staleIdleAgents.length > 0) void this.reapStaleIdleAgents(staleIdleAgents);
    void this.syncArmedWakes();
    this.runIdleCleanupSweep(now);
    this.runOutputRetentionSweep();
  }

  private isStaleIdleAgent(record: AgentRecord, now: number) {
    if (record.state !== "idle") return false;
    const updatedAt = Date.parse(record.updatedAt);
    return Number.isFinite(updatedAt) && now - updatedAt >= this.agentIdleTimeoutMs;
  }

  private async persistArmedWake(workerId: string, wakeAt: number | null) {
    if (this.options.persistArmedWake) return this.options.persistArmedWake(workerId, wakeAt);
    const { persistWorkerArmedWake } = await import("@/server/runs/armed-wake-continuation");
    await persistWorkerArmedWake(workerId, wakeAt);
  }

  /**
   * Store each agent's armed wake where it outlives the process. The runtime
   * holds the wake only in memory, so a restart or crash lost both the wake and
   * any record that the agent was waiting on one; the continuation sweep reads
   * this to start the turn the wake would have.
   */
  private async syncArmedWakes() {
    if (this.armedWakeSyncInFlight) return;
    this.armedWakeSyncInFlight = true;
    try {
      for (const [name, record] of this.agents) {
        const wakeAt = record.armedWakeAt;
        if (wakeAt === undefined || this.persistedArmedWakeAt.get(name) === wakeAt) continue;
        try {
          await this.persistArmedWake(name, wakeAt);
          this.persistedArmedWakeAt.set(name, wakeAt);
          emitNamedEvent({ kind: "runtime.armed_wake_persisted", workerId: name, wakeAt });
        } catch (error) {
          emitNamedEvent({
            kind: "error.surfaced",
            code: "worker.armed_wake.persist_failed",
            message: `Could not record the wake this agent armed; it will not be resumed if it stops first: ${describeUnknownError(error)}`,
            surface: "log",
            workerId: name,
          });
        }
      }
      for (const name of this.persistedArmedWakeAt.keys()) {
        if (!this.agents.has(name)) this.persistedArmedWakeAt.delete(name);
      }
    } finally {
      this.armedWakeSyncInFlight = false;
    }
  }

  private async findGoalHoldingAgents(names: readonly string[]) {
    if (this.options.findGoalHoldingAgents) return this.options.findGoalHoldingAgents(names);
    const { listWorkersHoldingActiveGoals } = await import("@/server/runs/goal-worker-lease");
    return listWorkersHoldingActiveGoals(names);
  }

  /**
   * Stop idle agents, except those running a server for the user, pursuing a
   * goal, or waiting on a wake they armed (Monitor, ScheduleWakeup). A server
   * the agent started dies with it, which broke the link it had just given the
   * user. An agent with a goal or a wake ends its turn while the work
   * it started runs in the background and is woken by that work's
   * notification. Reaping it killed the agent and its monitors, so the
   * notification had nothing to wake and the work stalled until the user
   * noticed. When the lookup fails nothing is reaped: a live agent costs memory,
   * a reaped one costs the user's work.
   */
  private async reapStaleIdleAgents(names: string[]) {
    if (this.idleReapInFlight) return;
    this.idleReapInFlight = true;
    try {
      let goalHolders: Set<string>;
      try {
        goalHolders = await this.findGoalHoldingAgents(names);
      } catch (error) {
        process.stderr.write(`[runtime-sweep] goal lookup failed; skipping idle reap: ${describeUnknownError(error)}\n`);
        return;
      }
      const now = Date.now();
      for (const name of names) {
        const record = this.agents.get(name);
        if (!record || !this.isStaleIdleAgent(record, now)) continue;
        const skipReason = goalHolders.has(name)
          ? "active_goal"
          : hasArmedWake(record, now)
            ? "armed_wake"
            : await this.isRunningServer(record, now) ? "running_server" : null;
        // The server check yields, so the agent may have started a turn since.
        if (this.agents.get(name) !== record || !this.isStaleIdleAgent(record, Date.now())) continue;
        if (skipReason) {
          if (this.reapSkippedIdleSince.get(name) !== record.updatedAt) {
            this.reapSkippedIdleSince.set(name, record.updatedAt);
            emitNamedEvent({ kind: "runtime.agent_reap_skipped", workerId: name, reason: skipReason });
          }
          continue;
        }
        this.reapSkippedIdleSince.delete(name);
        emitNamedEvent({
          kind: "runtime.agent_reaped",
          workerId: name,
          idleMs: now - Date.parse(record.updatedAt),
        });
        await this.stopAgent(name).catch((error) => {
          process.stderr.write(
            `[runtime-sweep] failed to reap idle agent ${name}: ${describeUnknownError(error)}\n`,
          );
        });
      }
    } finally {
      this.idleReapInFlight = false;
    }
  }

  private async isRunningServer(record: AgentRecord, now: number) {
    const pid = record.child.pid;
    if (pid === undefined || now - Date.parse(record.updatedAt) >= RUNNING_SERVER_MAX_IDLE_MS) return false;
    try {
      return await hasRunningServer(pid);
    } catch (error) {
      // Without lsof this would fail for every agent, and none would ever be stopped.
      process.stderr.write(`[runtime-sweep] could not check ${record.name} for running servers: ${describeUnknownError(error)}\n`);
      return false;
    }
  }

  private runOutputRetentionSweep(): void {
    if (!this.outputRetentionReady) return;

    const env = this.getRuntimeEnv();
    const settings = resolveRuntimeResourceSettings(env);
    const dataDir = resolveAgentRuntimeDataDir({
      dataDir: env.OMNIHARNESS_RUNTIME_DATA_DIR,
      rootDir: env.OMNIHARNESS_ROOT,
    });
    const protectedPaths = new Set<string>();
    for (const record of this.agents.values()) {
      if (record.state === "stopped" || record.state === "error") continue;
      protectedPaths.add(record.outputArchive.filePath);
    }
    for (const name of this.startingAgentAccounts.keys()) {
      protectedPaths.add(resolveAgentOutputArchivePath({ dataDir, name }));
    }

    this.outputRetentionManager.sweep({
      dataDir,
      maxBytes: settings.outputLogMaxMb * 1024 * 1024,
      protectedPaths,
    });
  }

  private runIdleCleanupSweep(now: number): void {
    const settings = resolveRuntimeResourceSettings(this.getRuntimeEnv());
    if (!settings.idleCleanupEnabled) return;

    const activeAgents = Array.from(this.agents.values())
      .filter((record) => record.state !== "stopped" && record.state !== "error")
      .length;
    if (activeAgents > 0) return;

    const poolMembers = this.workerPool.countAll();
    if (poolMembers === 0) return;

    const quietSince = Math.max(this.runtimeStartedAt, this.lastAgentUseAt);
    const idleMs = now - quietSince;
    if (idleMs < settings.idleCleanupAfterMs) return;

    const evictedPoolMembers = this.workerPool.evictAll();
    if (evictedPoolMembers === 0) return;

    this.lastAgentUseAt = now;
    emitNamedEvent({
      kind: "runtime.idle_cleanup",
      idleMs,
      activeAgents,
      evictedPoolMembers,
    });
  }

  private scheduleAgentRecordReap(name: string, targetRecord?: AgentRecord): void {
    const existing = this.pendingAgentReaps.get(name);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.pendingAgentReaps.delete(name);
      const record = this.agents.get(name);
      if (!record) return;
      // Never reap a newer replacement record registered under the same name.
      if (targetRecord && record !== targetRecord) return;
      // Only reap if the record is still in a terminal state. If the agent was
      // restarted under the same name in the grace window, leave it alone.
      if (record.state !== "stopped" && record.state !== "error") return;
      this.agents.delete(name);
    }, this.agentExitGraceMs);
    timer.unref?.();
    this.pendingAgentReaps.set(name, timer);
  }

  toStatus(record: AgentRecord) {
    const outputEntries = selectLiveOutputEntries(record);
    return {
      name: record.name,
      type: record.type,
      cwd: record.cwd,
      additionalDirectories: record.additionalDirectories,
      state: record.state,
      sessionId: record.sessionId,
      protocolVersion: record.protocolVersion,
      agentCapabilities: record.agentCapabilities,
      authMethods: record.authMethods,
      requestedModel: record.requestedModel,
      pendingModel: record.pendingModel,
      effectiveModel: record.effectiveModel,
      rejectedModel: record.rejectedModel,
      modelStatus: record.modelStatus,
      requestedEffort: record.requestedEffort,
      pendingEffort: record.pendingEffort,
      effectiveEffort: record.effectiveEffort,
      rejectedEffort: record.rejectedEffort,
      effortStatus: record.effortStatus,
      credentialProfile: record.credentialProfile,
      sessionMode: record.sessionMode,
      claudeConfigDir: record.claudeConfigDir,
      contextUsage: record.contextUsage,
      lastError: record.lastError,
      recentStderr: [...record.stderrBuffer],
      stderrBuffer: [...record.stderrBuffer],
      lastText: record.lastText,
      currentText: record.currentText,
      renderedOutput: renderOutputEntries(outputEntries),
      outputEntries,
      advertisedCommands: record.advertisedCommands ?? [],
      promptSuggestion: record.promptSuggestion ?? null,
      outputArchive: record.outputArchive.stats(outputEntries.length),
      stopReason: record.stopReason,
      pendingPermissions: record.pendingPermissions.map((item) => ({
        requestId: item.requestId,
        requestedAt: item.requestedAt,
        sessionId: item.params.sessionId,
        toolCall: (() => {
          const toolCall = asRecord(item.params.toolCall);
          return toolCall
            ? {
                toolCallId: asNonEmptyString(toolCall.toolCallId),
                kind: asNonEmptyString(toolCall.kind),
                title: asNonEmptyString(toolCall.title),
                status: asNonEmptyString(toolCall.status),
              }
            : null;
        })(),
        options: item.params.options.map((option) => ({
          optionId: option.optionId,
          kind: option.kind,
          name: option.name,
        })),
      })),
      pendingElicitations: record.pendingElicitations.map((item) => ({
        requestId: item.requestId,
        requestedAt: item.requestedAt,
        sessionId: item.params.sessionId ?? null,
        toolCallId: item.params.toolCallId ?? null,
        mode: item.params.mode,
        elicitationId: item.params.elicitationId ?? null,
        url: item.params.url ?? null,
        message: item.params.message ?? null,
        requestedSchema: item.params.requestedSchema ?? null,
      })),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  listAgents() {
    return Array.from(this.agents.values()).map((agent) => this.toStatus(agent));
  }

  getAgent(name: string) {
    const record = this.agents.get(name);
    return record ? this.toStatus(record) : null;
  }

  /** Name of the live agent whose process was launched with this peer token. */
  resolvePeerToken(token: string): string | null {
    if (!token) return null;
    for (const record of this.agents.values()) {
      if (record.peerToken === token && record.state !== "stopped" && record.state !== "error") {
        return record.name;
      }
    }
    return null;
  }

  async readAgentOutput(name: string, options?: { cursor?: number; limit?: number }) {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, `Agent not found: ${name}`);
    }
    return record.outputArchive.readPage(options);
  }

  private async runAgentRequest<T>(record: AgentRecord, request: () => Promise<T>): Promise<T> {
    assertAgentCanReceiveRequest(record);
    return await new Promise<T>((resolve, reject) => {
      const rejectForExit = (code: number | null, signal: NodeJS.Signals | null) => {
        const message = `Agent is not running: ${record.name} (exit code=${code} signal=${signal})`;
        record.state = "stopped";
        record.lastError = record.lastError ?? `exit code=${code} signal=${signal}`;
        record.updatedAt = nowIso();
        reject(new RuntimeHttpError(409, message));
      };
      const rejectForError = (error: Error) => {
        const message = `Agent process error: ${error.message}`;
        record.state = "error";
        record.lastError = message;
        record.updatedAt = nowIso();
        reject(new RuntimeHttpError(500, message));
      };
      const cleanup = () => {
        record.child.off("exit", rejectForExit);
        record.child.off("error", rejectForError);
      };

      record.child.once("exit", rejectForExit);
      record.child.once("error", rejectForError);
      suppressClosedPipeAcpWriteConsoleError(request).then(resolve, reject).finally(cleanup);
    });
  }

  async startAgent(input: StartAgentInput) {
    refuseRetiredWorker(input.type ?? "", "start", { workerId: input.name?.trim() || "pending-agent" });
    const accountId = input.accountId?.trim() || null;
    if (this.workerPool.isAccountFenced(accountId)) {
      throw new RuntimeHttpError(409, `Account ${accountId} is quiesced for a lifecycle operation.`);
    }
    const name = input.name?.trim() || "pending-agent";
    if (this.startingAgentAccounts.has(name)) {
      const message = `Agent is already starting: ${name}`;
      emitNamedEvent({
        kind: "runtime.agent_start_coalesced",
        workerId: name,
      });
      throw new RuntimeHttpError(409, message);
    }
    this.startingAgentAccounts.set(name, accountId);
    try {
      const result = await this.startAgentUnfenced(input);
      if (this.workerPool.isAccountFenced(accountId)) {
        await this.stopAgent(input.name).catch(() => false);
        throw new RuntimeHttpError(409, `Account ${accountId} was quiesced while the agent was starting.`);
      }
      return result;
    } catch (error) {
      await this.cleanupStartingAgentResources(name, error);
      throw error;
    } finally {
      this.startingAgentAccounts.delete(name);
    }
  }

  private async cleanupStartingAgentResources(name: string, primaryError: unknown) {
    const resources = this.startingAgentResources.get(name);
    if (!resources) {
      return;
    }
    this.startingAgentResources.delete(name);

    const cleanupErrors: string[] = [];
    try {
      resources.client.dispose();
    } catch (error) {
      cleanupErrors.push(`client: ${describeUnknownError(error)}`);
    }
    if (resources.child) {
      try {
        await terminateUnregisteredAgentChild(resources.child);
      } catch (error) {
        cleanupErrors.push(`process: ${describeUnknownError(error)}`);
      }
    }
    cleanupSkillLinks(resources.managedSkillLinks);

    if (cleanupErrors.length > 0) {
      const message = `Failed to fully clean up rejected worker launch ${name}: ${cleanupErrors.join("; ")}`;
      process.stderr.write(`[${name}] ${message}; original failure: ${describeUnknownError(primaryError)}\n`);
      emitNamedEvent({
        kind: "error.surfaced",
        code: "worker.spawn.failed",
        message,
        surface: "log",
        workerId: name,
        cause: primaryError instanceof Error
          ? { name: primaryError.name, message: primaryError.message }
          : null,
      });
    }
  }

  private async startAgentUnfenced(input: StartAgentInput) {
    this.lastAgentUseAt = Date.now();
    const type = input.type?.trim() || "opencode";
    const gatewayOverlay = validateClaudeGatewayRuntimeRequest({ ...input, type });
    if (!gatewayOverlay) this.applyRuntimeSettings(input.env ?? {}, { emit: false });
    const name = input.name?.trim();
    if (!name) {
      throw new RuntimeHttpError(400, "Agent name is required");
    }

    const cwd = input.cwd || process.cwd();
    const additionalDirectories = asStringArray(input.additionalDirectories, "additionalDirectories");
    if (additionalDirectories.some((directory) => !isAbsolute(directory))) {
      throw new RuntimeHttpError(400, "additionalDirectories must contain absolute paths.");
    }
    let resumeSessionId = input.resumeSessionId?.trim() || null;

    const existing = this.agents.get(name);
    if (existing) {
      const existingIsDead = existing.state === "stopped"
        || existing.state === "error"
        || childExitDetail(existing) !== null;
      if (existingIsDead) {
        // Evict a dead tombstone left behind in the exit grace window so
        // resume/recreate spawns a live process instead of returning a corpse
        // or failing with "Agent already exists".
        await this.stopAgent(name);
      } else if (
        resumeSessionId
        && existing.sessionId === resumeSessionId
        && existing.type === type
        && existing.cwd === cwd
      ) {
        return this.toStatus(existing);
      } else {
        throw new RuntimeHttpError(400, `Agent already exists: ${name}`);
      }
    }

    const requestedModel = input.model?.trim() || null;
    const agySelection = type === "antigravity" && requestedModel ? splitAntigravityModel(requestedModel) : null;
    const requestedEffort = agySelection?.effort ?? normalizeReasoningEffort(input.effort);
    const configuredAgent = this.options.config?.agents?.[type];
    const baseEnv = this.getRuntimeEnv();
    const skillRoots = [
      ...asStringArray(configuredAgent?.skillRoots, `agents.${type}.skillRoots`),
      ...asStringArray(input.skillRoots, "skillRoots"),
    ];
    const mcpServers = [
      ...normalizeMcpServers(configuredAgent?.mcpServers, `agents.${type}.mcpServers`),
      ...normalizeMcpServers(input.mcpServers, "mcpServers"),
    ];

    let defaultArgs: string[] = [];
    if (type === "opencode") {
      defaultArgs = ["acp"];
    } else if (type === "antigravity") {
      defaultArgs = buildAntigravityArgs();
    } else if (type === "codex") {
      defaultArgs = buildCodexConfigArgs({
        model: requestedModel,
        effort: requestedEffort,
      });
    }
    const configuredArgs = configuredAgent?.args && configuredAgent.args.length > 0 ? configuredAgent.args : undefined;
    const requestedArgs = input.args && input.args.length > 0 ? input.args : undefined;
    const useCodexFallback = type === "codex" && !input.command && !configuredAgent?.command && !requestedArgs && !configuredArgs;
    const finalEnv = withManagedPath({
      ...stripAmbientCodexSessionEnv(baseEnv),
      ...(configuredAgent?.env || {}),
      ...(input.env || {}),
    }, cwd);
    const accountCredentials: ResolvedAccountCredentials = gatewayOverlay ? {
      account: null,
      env: {},
      unset: [],
      credentialProfile: { env: {}, unset: [], status: null },
      allowGlobalCredentialBridge: false,
    } : await resolveAccountCredentials({
      workerType: type,
      cwd,
      env: finalEnv,
      chosenEnv: configuredAgent?.env,
      accountId: input.accountId,
      requestedCredentialProfile: input.credentialProfile,
      configuredCredentialProfile: configuredAgent?.credentialProfile,
    });
    if (accountCredentials.account?.authMode === "isolated_cli_home") {
      Object.assign(finalEnv, accountCredentials.env);
    }
    applyProjectScopedCliStorage(type, cwd, finalEnv, {
      bridgeCredentials: accountCredentials.allowGlobalCredentialBridge,
    });
    applyAccountCredentialEnv(finalEnv, accountCredentials);

    if (type === "codex") {
      Object.assign(finalEnv, withCodexStandardTooling(finalEnv));
      Object.assign(finalEnv, applyCodexBridgeEnv(finalEnv, null));
      defaultArgs = [...defaultArgs, ...codexModelCatalogConfigArgs(finalEnv)];
    }
    if (type === "opencode") {
      Object.assign(finalEnv, withCodexStandardTooling(finalEnv));
    }
    if (type === "claude" && accountCredentials.allowGlobalCredentialBridge) {
      applyClaudeKeychainOAuthToken(finalEnv);
    }
    if (gatewayOverlay) Object.assign(finalEnv, gatewayOverlay);
    if (type === "claude" && requestedModel && !gatewayOverlay) {
      finalEnv.ANTHROPIC_MODEL = requestedModel;
    }
    if (useCodexFallback && (requestedModel || requestedEffort)) {
      finalEnv.CODEX_CONFIG = buildCodexAcpConfig({
        existingConfig: finalEnv.CODEX_CONFIG,
        model: requestedModel,
        effort: requestedEffort,
      });
    }
    const agentProcessEnv = stripRunnerControlEnv(finalEnv);

    const requestedMode = input.mode || configuredAgent?.mode;
    const defaultCommand = input.command || configuredAgent?.command || type;
    const defaultArgsList = requestedArgs || configuredArgs || defaultArgs;
    const useClaudeDefault = type === "claude" && !input.command && !configuredAgent?.command && !requestedArgs && !configuredArgs;
    const useOpencodeDefault = type === "opencode" && !input.command && !configuredAgent?.command && !requestedArgs && !configuredArgs;
    const useAntigravityDefault = type === "antigravity" && !input.command && !configuredAgent?.command && !requestedArgs && !configuredArgs;

    const eligibleForPool =
      (useClaudeDefault || useCodexFallback || useOpencodeDefault || useAntigravityDefault)
      && !resumeSessionId
      && skillRoots.length === 0
      && additionalDirectories.length === 0;
    const poolKey = eligibleForPool
      ? computeWorkerPoolKey({
          type,
          cwd,
          model: requestedModel,
          mode: requestedMode ?? null,
          mcpServers,
          skillRoots,
          envFingerprint: computeEnvFingerprint(agentProcessEnv as NodeJS.ProcessEnv),
          accountId: accountCredentials.account?.id ?? input.accountId?.trim() ?? null,
        })
      : null;
    const planStartupContext = await createWorkerPlanStartupContext(name, resumeSessionId);
    // Do not remove a child from the pool until every failure-prone setup step
    // that precedes startup ownership has completed. Once checked out, the
    // member is registered below synchronously before the next await.
    const pooledMember = poolKey ? this.workerPool.checkout(poolKey) : null;
    try {

    let recordRef: { current?: AgentRecord };
    let stderrBuffer: string[];
    let client: ExtractedRuntimeClient;
    let child: ChildProcessWithoutNullStreams | undefined;
    let connection: acp.ClientSideConnection | undefined;
    let init: unknown;
    let session: unknown;
    let peerToken: string | null = null;
    let managedSkillLinks: string[] = [];

    if (pooledMember) {
      recordRef = pooledMember.recordRef;
      stderrBuffer = pooledMember.stderrBuffer;
      client = pooledMember.client as ExtractedRuntimeClient;
      client.setWorkerPlanStartupContext(planStartupContext);
      child = pooledMember.child;
      connection = pooledMember.connection;
      init = pooledMember.init;
      session = pooledMember.session;
      peerToken = pooledMember.peerToken;
      managedSkillLinks = [];
      this.startingAgentResources.set(name, {
        child,
        client,
        managedSkillLinks,
      });
    } else {
      recordRef = { current: undefined };
      stderrBuffer = [];
      client = new ExtractedRuntimeClient(
        () => recordRef.current,
        (agentName, chunk) => this.publishChunk(agentName, chunk),
        [cwd, ...additionalDirectories],
        undefined,
        undefined,
        planStartupContext,
      );
      this.startingAgentResources.set(name, {
        client,
        managedSkillLinks,
      });
      const candidates = (useCodexFallback
        ? [{ command: "codex-acp", args: defaultArgsList }]
        : useClaudeDefault
          ? [{ command: resolveClaudeAcpCommand(finalEnv), args: [] as string[] }]
          : useAntigravityDefault
              ? [{ command: ANTIGRAVITY_COMMAND, args: defaultArgsList }]
              : [{ command: defaultCommand, args: defaultArgsList }])
        .filter((candidate) => commandExists(candidate.command, finalEnv));

      if (candidates.length === 0) {
        if (type === "codex" && !input.command && !configuredAgent?.command) {
          if (commandExists("codex", finalEnv)) {
            throw new RuntimeHttpError(400, "codex on PATH is MCP-only and cannot be used by OmniHarness runtime. Install codex-acp or configure an ACP-compatible Codex command.");
          }
          throw new RuntimeHttpError(400, "codex-acp binary not found on PATH. Install codex-acp or configure an ACP-compatible Codex command.");
        }
        throw new RuntimeHttpError(400, `No runnable command is available for worker type "${type}".`);
      }

      managedSkillLinks = materializeSkillRoots(cwd, name, skillRoots, finalEnv);
      this.startingAgentResources.get(name)!.managedSkillLinks = managedSkillLinks;
      let lastError: unknown;

      for (const candidate of candidates) {
        try {
          const result = await this.spawnAgentConnection({
            cwd,
            command: expandHomePath(candidate.command, finalEnv),
            args: candidate.args,
            env: agentProcessEnv as NodeJS.ProcessEnv,
            startupTimeoutMs: readPositiveInteger(
              baseEnv.OMNIHARNESS_AGENT_STARTUP_TIMEOUT_MS,
              DEFAULT_AGENT_STARTUP_TIMEOUT_MS,
            ),
            mcpServers,
            additionalDirectories,
            skillRoots,
            ...(resumeSessionId ? { resumeSessionId } : {}),
            getClient: () => client,
            onSpawned: (spawnedChild) => {
              const resources = this.startingAgentResources.get(name);
              if (resources) {
                resources.child = spawnedChild;
              }
            },
            onStderrLine: (line) => {
              pushStderrLine(stderrBuffer, line);
              if (recordRef.current) {
                recordRef.current.updatedAt = nowIso();
              }
            },
            agentType: type,
            spawnPurpose: "run",
          });
          child = result.child;
          connection = result.connection;
          init = result.init;
          session = result.session;
          peerToken = result.peerToken;
          break;
        } catch (error) {
          lastError = normalizeAgentStartupError({ type, command: candidate.command, error, stderrBuffer });
        }
      }

      if (!child || !connection || !session) {
        cleanupSkillLinks(managedSkillLinks);
        throw normalizeAgentStartupError({ type, command: defaultCommand, error: lastError ?? new Error("failed to start agent"), stderrBuffer });
      }
    }
    const sessionRecord = asRecord(session);
    const sessionId = resumeSessionId ?? asNonEmptyString(sessionRecord?.sessionId);
    if (!sessionId) {
      cleanupSkillLinks(managedSkillLinks);
      throw new RuntimeHttpError(500, "Agent session did not include a session id.");
    }

    const modesRecord = asRecord(sessionRecord?.modes);
    const currentModeId = asNonEmptyString(modesRecord?.currentModeId);
    const requestedSessionMode = type === "codex"
      ? resolveCodexSessionMode(requestedMode, modesRecord?.availableModes)
      : resolveNativeSessionMode(type, requestedMode);
    if (connection && shouldSetRequestedMode(requestedSessionMode, currentModeId, modesRecord?.availableModes)) {
      try {
        const setModeParams = {
          sessionId,
          modeId: requestedSessionMode,
        } as Parameters<acp.ClientSideConnection["setSessionMode"]>[0];
        await connection.setSessionMode(setModeParams);
      } catch (modeError: unknown) {
        process.stderr.write(`[${name}] setSessionMode("${requestedSessionMode}") failed: ${describeUnknownError(modeError)}\n`);
      }
    }

    let sessionConfigOptions = Array.isArray(sessionRecord?.configOptions)
      ? sessionRecord.configOptions
      : [];

    if (connection && type === "opencode" && requestedModel) {
      sessionConfigOptions = await selectOpenCodeModel({
        connection,
        sessionId,
        workerId: name,
        requestedModel,
        configOptions: sessionConfigOptions,
      });
    }

    if (connection && type === "antigravity" && requestedModel) {
      sessionConfigOptions = await selectAntigravityModel({
        connection,
        sessionId,
        workerId: name,
        // Legacy saved ids already include the level. ACP accepts the CLI id
        // and returns the base model and thought_level for verification.
        requestedModel: agySelection && requestedEffort && !requestedModel.startsWith("gemini-pro-orchestrator")
          ? `${agySelection.model}-${requestedEffort}`
          : requestedModel,
        configOptions: sessionConfigOptions,
      });
    }

    // Explicit selections were already passed to the process through
    // ANTHROPIC_MODEL. Verify the provider's reported value against the model
    // menu before applying effort. A provider alias is acceptable only when
    // its family and version are unambiguous; explicit requests never trigger
    // a post-start menu translation.
    // Antigravity's picker may not use the `model` id, so read back the value
    // its own option reports instead of the generic lookup below.
    let pinnedModel: string | null = type === "antigravity"
      ? readAntigravityModel(sessionConfigOptions, requestedModel)
      : null;
    const modelConfig = findSessionConfigOption(sessionConfigOptions, "model");
    const modelConfigId = asNonEmptyString(modelConfig?.id);
    if (connection && type === "claude" && !gatewayOverlay && !modelConfigId && requestedModel) {
      // ANTHROPIC_MODEL carries the exact request into the process, but without
      // a model config response there is no independent proof of what started.
      // Fail closed instead of recording our own request as observed reality.
      const message = t("runtime.model.verifyUnavailable", { model: requestedModel });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "worker.model.pin_unsupported",
        message,
        surface: "toast",
        workerId: name,
        cause: null,
      });
      throw new RuntimeHttpError(409, message);
    }
    if (connection && type === "claude" && !gatewayOverlay && modelConfigId) {
      const reportedModel = sessionConfigValue(sessionConfigOptions, "model");
      let modelResolution: ClaudeSessionModelOutcome;
      if (requestedModel) {
        modelResolution = resolveClaudeSessionModel({
          options: sessionConfigChoices(modelConfig),
          requested: requestedModel,
          current: reportedModel,
        });
        if (modelResolution.status === "pin") {
          const message = t("runtime.model.mismatch", {
            requested: requestedModel,
            reported: reportedModel ?? t("runtime.model.noneReported"),
          });
          emitNamedEvent({
            kind: "error.surfaced",
            code: "worker.model.version_unavailable",
            message,
            surface: "toast",
            workerId: name,
            cause: null,
          });
          throw new RuntimeHttpError(409, message);
        }
      } else {
        modelResolution = resolveClaudeSessionModel({
          options: sessionConfigChoices(modelConfig),
          requested: null,
          current: reportedModel,
        });
      }
      if (modelResolution.status === "unavailable") {
        // Refuse rather than run a different product. A worker the user
        // launched as Fable that quietly executes on Opus is worse than a
        // failed launch: every answer it gives is attributed to a model that
        // never ran, and the cost lands on the wrong line too.
        const family = modelResolution.requestedFamily;
        const version = modelResolution.requestedVersion;
        const versionUnavailable = modelResolution.reason === "version_unavailable";
        const message = versionUnavailable
          ? `Requested model "${modelResolution.requested}" uses ${family ?? "an unknown family"} version ${version ?? "unknown"}, which this Claude CLI did not activate. Available: ${modelResolution.available.join(", ")}`
          : `Requested model "${modelResolution.requested}" is not offered by this Claude CLI`
            + `${family ? ` — it lists no ${family} option` : ""}. Available: ${modelResolution.available.join(", ")}`;
        emitNamedEvent({
          kind: "error.surfaced",
          code: versionUnavailable ? "worker.model.version_unavailable" : "worker.model.family_unavailable",
          message,
          surface: "toast",
          workerId: name,
          cause: null,
        });
        throw new RuntimeHttpError(409, message);
      }
      let modelConfigReadBack = false;
      if (modelResolution.status === "pin") {
        try {
          const result = await connection.setSessionConfigOption({
            sessionId,
            configId: modelConfigId,
            value: modelResolution.value,
          });
          const resultRecord = asRecord(result);
          if (Array.isArray(resultRecord?.configOptions)) {
            sessionConfigOptions = resultRecord.configOptions;
            modelConfigReadBack = true;
          }
          // Only the refreshed config is a witness to what the pin landed on.
          // The pre-pin snapshot still reports the model we just moved off, and
          // it is non-null, so `?? modelResolution.value` would never save us.
          pinnedModel = (modelConfigReadBack ? sessionConfigValue(sessionConfigOptions, "model") : null)
            ?? modelResolution.value;
          emitNamedEvent({
            kind: "worker.model_pinned",
            workerId: name,
            requestedModel,
            selectedModel: pinnedModel,
            reason: modelResolution.reason,
          });
        } catch (modelError: unknown) {
          // The pin never landed, so the session is still on whatever it had.
          // Record that, not the model we failed to move it to and not the one
          // that was requested — a failed pin is exactly when the worker row is
          // most tempted to claim a model that never ran.
          pinnedModel = sessionConfigValue(sessionConfigOptions, "model");
          process.stderr.write(`[${name}] could not pin Claude model to "${modelResolution.value}": ${describeUnknownError(modelError)}\n`);
          emitNamedEvent({
            kind: "worker.model_pin_failed",
            workerId: name,
            requestedModel,
            selectedModel: modelResolution.value,
            reason: describeUnknownError(modelError),
          });
        }
      }
      if (modelResolution.status === "keep") {
        // Not a no-op worth staying quiet about. `keep` means the session was
        // already on the model we resolved to, which may be a substitution
        // (a lower version, or a `[1m]`-only family) that the launch still has
        // to record. Leaving `pinnedModel` null here is what let
        // `effectiveModel` fall back to the *requested* string and write a
        // model that never ran into the worker row.
        pinnedModel = modelResolution.value ?? sessionConfigValue(sessionConfigOptions, "model");
        emitNamedEvent({
          kind: "worker.model_kept",
          workerId: name,
          requestedModel,
          selectedModel: pinnedModel ?? "",
          reason: modelResolution.reason,
        });
      }
      // Whatever happened above, the session's own config is the only witness
      // to what will actually run. Never let the requested model stand in for
      // it — but only trust the config we are actually holding. A pin that
      // succeeded while its response omitted `configOptions` leaves
      // `sessionConfigOptions` on the *pre-pin* snapshot, and reading that back
      // would record the model we just moved off. In that case the value we
      // sent is the better witness, and the pin/failure branches above have
      // already set it.
      if (modelResolution.status !== "pin" || modelConfigReadBack) {
        pinnedModel = sessionConfigValue(sessionConfigOptions, "model") ?? pinnedModel;
      }
    }

    const effortConfig = (type === "antigravity" ? findSessionConfigOption(sessionConfigOptions, "thought_level") : null)
      ?? findSessionConfigOption(sessionConfigOptions, "effort")
      ?? findSessionConfigOption(sessionConfigOptions, "reasoning_effort");
    const effortConfigId = asNonEmptyString(effortConfig?.id);
    let effectiveEffort = effortConfigId
      ? normalizeReasoningEffort(sessionConfigValue(sessionConfigOptions, effortConfigId))
      : null;
    let pendingEffort: string | null = null;
    let rejectedEffort: string | null = null;
    let effortStatus: AgentRecord["effortStatus"] = effectiveEffort ? "effective" : requestedEffort ? "unknown" : "unset";
    const shouldApplyRequestedEffort = type === "codex" || (type === "claude" && !gatewayOverlay);
    if (
      connection
      && shouldApplyRequestedEffort
      && requestedEffort
      && effortConfigId
      && effectiveEffort !== requestedEffort
    ) {
      pendingEffort = requestedEffort;
      effortStatus = "pending";
      try {
        const result = await connection.setSessionConfigOption({
          sessionId,
          configId: effortConfigId,
          value: requestedEffort,
        });
        const resultRecord = asRecord(result);
        if (Array.isArray(resultRecord?.configOptions)) {
          sessionConfigOptions = resultRecord.configOptions;
          effectiveEffort = normalizeReasoningEffort(sessionConfigValue(sessionConfigOptions, effortConfigId));
          pendingEffort = null;
          const confirmed = effectiveEffort === requestedEffort;
          rejectedEffort = confirmed ? null : requestedEffort;
          effortStatus = confirmed ? "effective" : "rejected";
          if (!confirmed) {
            emitNamedEvent({
              kind: "error.surfaced",
              code: "worker.configuration.rejected",
              message: `The ${type} provider reported effort "${effectiveEffort ?? "unknown"}" after "${requestedEffort}" was requested.`,
              surface: "toast",
              workerId: name,
              cause: null,
            });
          }
        } else {
          effectiveEffort = null;
          pendingEffort = null;
          effortStatus = "unknown";
          emitNamedEvent({
            kind: "error.surfaced",
            code: "worker.configuration.unconfirmed",
            message: `The ${type} provider accepted effort "${requestedEffort}" but did not confirm the effective value.`,
            surface: "toast",
            workerId: name,
            cause: null,
          });
        }
      } catch (effortError: unknown) {
        pendingEffort = null;
        rejectedEffort = requestedEffort;
        effortStatus = "rejected";
        process.stderr.write(`[${name}] could not set ${type} effort to "${requestedEffort}": ${describeUnknownError(effortError)}\n`);
        emitNamedEvent({
          kind: "error.surfaced",
          code: "worker.configuration.rejected",
          message: `The ${type} provider rejected effort "${requestedEffort}": ${describeUnknownError(effortError)}`,
          surface: "toast",
          workerId: name,
          cause: effortError instanceof Error ? { name: effortError.name, message: effortError.message } : null,
        });
      }
    } else if (requestedEffort && shouldApplyRequestedEffort && !effortConfigId) {
      emitNamedEvent({
        kind: "error.surfaced",
        code: "worker.configuration.unconfirmed",
        message: `The ${type} provider did not expose an effort setting, so "${requestedEffort}" could not be confirmed.`,
        surface: "toast",
        workerId: name,
        cause: null,
      });
    }

    const created = nowIso();
    const initRecord = asRecord(init);
    const protocolVersion = typeof initRecord?.protocolVersion === "number" || typeof initRecord?.protocolVersion === "string"
      ? initRecord.protocolVersion
      : null;
    const record: AgentRecord = {
      name,
      type,
      accountId: accountCredentials.account?.id ?? input.accountId?.trim() ?? null,
      cwd,
      additionalDirectories,
      child,
      connection,
      runtimeClient: client,
      sessionId,
      state: "idle",
      lastError: null,
      stderrBuffer,
      protocolVersion,
      agentCapabilities: normalizeGoalAgentCapabilities(initRecord),
      steeringSupported: readSteeringSupport(initRecord),
      peerToken,
      authMethods: Array.isArray(initRecord?.authMethods) ? initRecord.authMethods : [],
      requestedModel,
      pendingModel: null,
      effectiveModel: pinnedModel ?? sessionConfigValue(sessionConfigOptions, "model"),
      rejectedModel: null,
      modelStatus: pinnedModel || sessionConfigValue(sessionConfigOptions, "model") ? "effective" : requestedModel ? "unknown" : "unset",
      modelConfigRevision: 0,
      requestedEffort,
      pendingEffort,
      effectiveEffort,
      rejectedEffort,
      effortStatus,
      effortConfigRevision: 0,
      credentialProfile: accountCredentials.credentialProfile.status,
      sessionMode: requestedMode || currentModeId || null,
      claudeConfigDir: type === "claude" ? agentProcessEnv.CLAUDE_CONFIG_DIR?.trim() || null : null,
      contextUsage: null,
      lastText: "",
      currentText: "",
      activeOutputEntryId: null,
      outputEntries: [],
      outputArchive: openAgentOutputArchive({
        name,
        dataDir: baseEnv.OMNIHARNESS_RUNTIME_DATA_DIR,
        rootDir: baseEnv.OMNIHARNESS_ROOT,
        resume: Boolean(input.resumeSessionId),
      }),
      stopReason: null,
      pendingPermissions: [],
      pendingElicitations: [],
      activeTask: null,
      managedSkillLinks,
      createdAt: created,
      updatedAt: created,
    };
    if (modesRecord) {
      appendOutputEntry(record, {
        type: "current_mode",
        text: requestedMode || currentModeId || "",
        raw: {
          sessionUpdate: "current_mode_update",
          currentModeId: requestedMode || currentModeId,
          availableModes: modesRecord.availableModes,
        },
      });
    }
    if (sessionConfigOptions.length > 0) {
      appendOutputEntry(record, {
        type: "config_option",
        text: sessionConfigOptions.flatMap((option) => {
          const optionRecord = asRecord(option);
          return asNonEmptyString(optionRecord?.name) ?? asNonEmptyString(optionRecord?.id) ?? [];
        }).join("\n"),
        raw: { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions },
      });
    }
    recordRef.current = record;
    this.agents.set(name, record);
    this.startingAgentResources.delete(name);

    try {
      if (planStartupContext) {
        await completeWorkerPlanStartup(planStartupContext, sessionId);
      } else {
        await initializeWorkerPlanSession(name, sessionId);
      }
    } catch {
      // Plan binding failures are surfaced by the plan stream; ordinary ACP
      // output remains usable while the worker lifecycle continues.
      if (planStartupContext) abortWorkerPlanStartup(planStartupContext);
    } finally {
      client.setWorkerPlanStartupContext(null);
    }
    try {
      await initializeWorkerGoalSession(name, sessionId, { agentCapabilities: record.agentCapabilities });
    } catch (error) {
      const message = redactGoalErrorMessage(error);
      emitNamedEvent({
        kind: "error.surfaced",
        code: "goal.reconciliation.failed",
        message: `Failed to initialize goal control for the ACP session: ${message}`,
        surface: "log",
        workerId: name,
        cause: error instanceof Error ? { name: error.name, message } : null,
      });
    }

    child.on("exit", (code, signal) => {
      const target = this.agents.get(name);
      // A stopped agent's delayed SIGKILL can fire after a replacement agent
      // has already been registered under the same name. Only mutate/dispose
      // if this exiting child still owns the active record for `name`.
      if (!target || target !== record) {
        return;
      }
      target.runtimeClient.dispose();
      this.cancelAllPendingPermissions(target);
      this.cancelAllPendingElicitations(target);
      cleanupSkillLinks(target.managedSkillLinks);
      target.updatedAt = nowIso();
      target.state = target.state === "error" ? "error" : "stopped";
      target.lastError = target.lastError ?? `exit code=${code} signal=${signal}`;
      // Reap the record after a short grace period so the supervisor observer
      // and UI polling get to see the stopped/error transition. Without this
      // the record stays in this.agents forever, retaining its output buffer,
      // closed ACP connection, and child handle.
      this.scheduleAgentRecordReap(name, record);
    });

    if (poolKey) {
      this.scheduleWorkerPoolRefill({
        type,
        cwd,
        model: requestedModel,
        mode: requestedMode ?? null,
        env: input.env,
        accountId: accountCredentials.account?.id ?? input.accountId?.trim() ?? null,
        mcpServers: input.mcpServers ?? [],
      });
    }

    return this.toStatus(record);
    } catch (error) {
      if (planStartupContext) abortWorkerPlanStartup(planStartupContext);
      throw error;
    }
  }

  async stopAgent(name: string) {
    const record = this.agents.get(name);
    if (!record) {
      return false;
    }
    try {
      const cancelParams = { sessionId: record.sessionId } as Parameters<acp.ClientSideConnection["cancel"]>[0];
      void record.connection.cancel(cancelParams).catch(() => undefined);
      this.cancelAllPendingPermissions(record);
      this.cancelAllPendingElicitations(record);
      record.runtimeClient.dispose();
      cleanupSkillLinks(record.managedSkillLinks);
      record.state = "stopped";
      record.updatedAt = nowIso();
      const child = record.child;
      child.kill("SIGTERM");
      const forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 500);
      forceKillTimer.unref?.();
    } finally {
      const pending = this.pendingAgentReaps.get(name);
      if (pending) {
        clearTimeout(pending);
        this.pendingAgentReaps.delete(name);
      }
      this.agents.delete(name);
    }
    return true;
  }

  async invokeAcpMethod(
    name: string,
    method: string,
    params: Record<string, unknown>,
    notification = false,
  ) {
    const record = this.agents.get(name);
    if (!record) throw new RuntimeHttpError(404, `Agent not found: ${name}`);
    const configId = method === acp.AGENT_METHODS.session_set_config_option
      ? asNonEmptyString(params.configId)
      : null;
    const configValue = configId ? asNonEmptyString(params.value) : null;
    const configOperation = configId && configValue
      ? beginProviderConfigChange(record, configId, configValue)
      : null;
    emitNamedEvent({ kind: "acp.method_started", workerId: name, method, notification });
    try {
      if (notification) {
        await sendAgentNotification(record.connection, method, params);
        record.updatedAt = nowIso();
        emitNamedEvent({ kind: "acp.method_completed", workerId: name, method, notification });
        return { ok: true };
      }
      const result = await this.runAgentRequest(record, () => invokeAgentRequest(record.connection, method, params));
      const resultRecord = asRecord(result);
      const nextSessionId = asNonEmptyString(resultRecord?.sessionId);
      if (nextSessionId) record.sessionId = nextSessionId;
      if (method === acp.AGENT_METHODS.session_set_mode) {
        record.sessionMode = asNonEmptyString(params.modeId) ?? record.sessionMode;
        appendOutputEntry(record, {
          type: "current_mode",
          text: record.sessionMode ?? "",
          raw: { sessionUpdate: "current_mode_update", currentModeId: record.sessionMode },
        });
      }
      if (method === acp.AGENT_METHODS.session_set_config_option) {
        if (Array.isArray(resultRecord?.configOptions)) {
          applyProviderConfigOptions(record, resultRecord.configOptions, configOperation);
          appendOutputEntry(record, {
            type: "config_option",
            text: resultRecord.configOptions.flatMap((option) => asNonEmptyString(asRecord(option)?.name) ?? []).join("\n"),
            raw: { sessionUpdate: "config_option_update", configOptions: resultRecord.configOptions },
          });
          const settingRejected = configId === "model"
            ? record.modelStatus === "rejected"
            : configId === "effort" || configId === "reasoning_effort"
              ? record.effortStatus === "rejected"
              : false;
          if (settingRejected) {
            emitNamedEvent({
              kind: "error.surfaced",
              code: "worker.configuration.rejected",
              message: `The provider did not activate the requested ${configId} value.`,
              surface: "toast",
              workerId: name,
              cause: null,
            });
          }
        } else if (configId) {
          markProviderConfigUnconfirmed(record, configId, configOperation);
          emitNamedEvent({
            kind: "error.surfaced",
            code: "worker.configuration.unconfirmed",
            message: `The provider accepted ${configId} but did not confirm its effective value.`,
            surface: "toast",
            workerId: name,
            cause: null,
          });
        }
      }
      record.updatedAt = nowIso();
      emitNamedEvent({ kind: "acp.method_completed", workerId: name, method, notification });
      return { ok: true, result };
    } catch (error) {
      if (configId) rejectProviderConfigChange(record, configId, configOperation);
      emitNamedEvent({
        kind: "acp.method_failed",
        workerId: name,
        method,
        notification,
        reason: describeUnknownError(error),
      });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "acp.method.failed",
        message: describeUnknownError(error),
        surface: "log",
        workerId: name,
        cause: error instanceof Error ? { name: error.name, message: error.message } : null,
      });
      throw error;
    }
  }

  private async buildPromptContentBlocks(
    name: string,
    prompt: string,
    imageAttachments?: Array<{ path: string; mimeType: string }>,
  ): Promise<Array<acp.ContentBlock>> {
    const contentBlocks: Array<acp.ContentBlock> = [{ type: "text", text: prompt }];
    if (imageAttachments?.length) {
      for (const img of imageAttachments) {
        try {
          const buffer = await readFile(img.path);
          const data = buffer.toString("base64");
          contentBlocks.push({
            type: "image",
            data,
            mimeType: img.mimeType || "image/png",
          });
        } catch (error) {
          // Skip an unreadable image rather than failing the whole prompt,
          // but never silently: the agent is about to answer a question
          // about a picture it cannot see, and that must be diagnosable.
          emitNamedEvent({
            kind: "error.surfaced",
            code: "worker.prompt.image_attachment_unreadable",
            message: `Image attachment could not be read and was dropped from the prompt: ${img.path}`,
            surface: "toast",
            workerId: name,
            cause: error instanceof Error ? { name: error.name, message: error.message } : null,
          });
        }
      }
    }
    return contentBlocks;
  }

  /** AGY 1.5.29 acknowledges a concurrent prompt by returning end_turn
   * on the previous request. The new request can run for the entire turn. */
  private async steerAntigravity(
    record: AgentRecord, previous: Promise<unknown>, prompt: acp.ContentBlock[],
  ): Promise<SteerAgentResult> {
    const { name, sessionId } = record;
    const outputBoundaryEntryId = record.outputEntries.at(-1)?.id ?? null;
    record.activeOutputEntryId = null;
    const method = "session/prompt";
    emitNamedEvent({ kind: "acp.method_started", workerId: name, method, notification: false });
    const next = this.runAgentRequest(record, () => record.connection.prompt({ sessionId, prompt }));
    this.antigravityPrompts.set(record, next);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      // Observe rejection immediately, even before askAgent reaches this RPC.
      // Never retry a steer: AGY may already have accepted the message.
      await Promise.race([
        previous,
        next,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`AGY steer handoff timed out after ${this.steerRequestTimeoutMs}ms`)), this.steerRequestTimeoutMs);
          timeout.unref?.();
        }),
      ]);
    } catch (error) {
      if (this.antigravityPrompts.get(record) === next) this.antigravityPrompts.set(record, previous);
      const reason = describeUnknownError(error);
      emitNamedEvent({ kind: "acp.method_failed", workerId: name, method, notification: false, reason });
      emitNamedEvent({ kind: "error.surfaced", code: "worker.steer.failed", workerId: name, surface: "log", message: reason, cause: null });
      return { name, outcome: "failed", reason };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    record.updatedAt = nowIso();
    emitNamedEvent({ kind: "acp.method_completed", workerId: name, method, notification: false });
    emitNamedEvent({ kind: "acp.steer_injected", workerId: name });
    return { name, outcome: "injected", outputBoundaryEntryId };
  }

  /** The original ask owns the output stream across all in-turn steers. */
  async steerAgent(
    name: string,
    prompt: string,
    imageAttachments?: Array<{ path: string; mimeType: string }>,
  ): Promise<SteerAgentResult> {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, `Agent not found: ${name}`);
    }
    assertAgentCanReceiveRequest(record);
    const nativePrompt = record.type === "antigravity";
    if (!nativePrompt && !record.steeringSupported) {
      emitNamedEvent({ kind: "acp.steer_skipped", workerId: name, reason: "unsupported" });
      return { name, outcome: "promptRequired", reason: "unsupported" };
    }
    const previous = this.antigravityPrompts.get(record);
    const providerTurn = !nativePrompt && !record.promptInFlight && record.state === "working";
    if (nativePrompt ? (!record.promptInFlight || !previous) : (!record.promptInFlight && !providerTurn)) {
      emitNamedEvent({ kind: "acp.steer_skipped", workerId: name, reason: "no_prompt_in_flight" });
      return { name, outcome: "promptRequired", reason: "no_prompt_in_flight" };
    }
    const contentBlocks = await this.buildPromptContentBlocks(name, prompt, imageAttachments);
    if (nativePrompt && previous) {
      // Attachment reads can outlive the turn they were intended for.
      if (this.antigravityPrompts.get(record) !== previous) {
        emitNamedEvent({ kind: "acp.steer_skipped", workerId: name, reason: "adapter_idle" });
        return { name, outcome: "promptRequired", reason: "adapter_idle" };
      }
      return this.steerAntigravity(record, previous, contentBlocks);
    }
    if (providerTurn && !record.promptInFlight && record.state !== "working") {
      emitNamedEvent({ kind: "acp.steer_skipped", workerId: name, reason: "adapter_idle" });
      return { name, outcome: "promptRequired", reason: "adapter_idle" };
    }
    // Claude's autonomous turns (such as one started by a background-task
    // notification) have no ACP prompt in the adapter, so `promptRequired`
    // refuses the steer with `noRunningTurn`. Omitting it pushes the message
    // into the SDK input stream, where the running cycle picks it up or a
    // detached turn answers it.
    const allowDetachedTurn = !record.promptInFlight && record.state === "working" && adapterQueuesPrompts(record);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let response: unknown;
    try {
      response = await Promise.race([
        this.runAgentRequest(record, () => invokeAgentRequest(record.connection, ACP_STEER_METHOD, {
          sessionId: record.sessionId,
          prompt: contentBlocks,
          ...(allowDetachedTurn ? {} : {
            // Without this the adapter starts a detached turn when it is idle,
            // whose reply no prompt request would carry. With it the adapter
            // hands the message back and the caller sends a normal prompt.
            _meta: { steering: { idleBehavior: "promptRequired" } },
          }),
        })),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Steer request timed out after ${this.steerRequestTimeoutMs}ms`)), this.steerRequestTimeoutMs);
          timeout.unref?.();
        }),
      ]);
    } catch (error) {
      const reason = describeUnknownError(error);
      emitNamedEvent({ kind: "acp.method_failed", workerId: name, method: ACP_STEER_METHOD, notification: false, reason });
      emitNamedEvent({ kind: "error.surfaced", code: "worker.steer.failed", workerId: name, surface: "log", message: reason, cause: null });
      return { name, outcome: "failed", reason };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    const outcome = asRecord(response)?.outcome;
    if (outcome === "injected" || (allowDetachedTurn && outcome === "startedNewTurn")) {
      const outputBoundaryEntryId = record.outputEntries.at(-1)?.id ?? null;
      // End the assistant message that was streaming when the steer landed, so
      // the reply to the steer starts a new entry after the user's message
      // instead of being glued onto the text written before it.
      record.activeOutputEntryId = null;
      if (outcome === "startedNewTurn") {
        record.state = "working";
        record.stopReason = null;
      }
      record.updatedAt = nowIso();
      emitNamedEvent({ kind: "acp.method_completed", workerId: name, method: ACP_STEER_METHOD, notification: false });
      emitNamedEvent({ kind: "acp.steer_injected", workerId: name });
      return { name, outcome: "injected", outputBoundaryEntryId };
    }
    if (outcome === "promptRequired") {
      emitNamedEvent({ kind: "acp.steer_skipped", workerId: name, reason: "adapter_idle" });
      return { name, outcome: "promptRequired", reason: "adapter_idle" };
    }
    const reason = `Unexpected steer outcome: ${JSON.stringify(outcome ?? null)}`;
    emitNamedEvent({ kind: "acp.method_failed", workerId: name, method: ACP_STEER_METHOD, notification: false, reason });
    emitNamedEvent({ kind: "error.surfaced", code: "worker.steer.failed", workerId: name, surface: "log", message: reason, cause: null });
    return { name, outcome: "failed", reason };
  }

  async askAgent(
    name: string,
    prompt: string,
    imageAttachments?: Array<{ path: string; mimeType: string }>,
    onChunk?: (chunk: string) => void,
    /** Called once the agent is claimed for this prompt, so it can no longer be refused as busy. */
    onAccepted?: () => void,
  ): Promise<AskResult> {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, `Agent not found: ${name}`);
    }
    assertAgentCanReceiveRequest(record);
    if (record.state === "working" || record.promptInFlight) {
      throw new RuntimeHttpError(409, `Agent is busy: ${name}`);
    }
    record.state = "working";
    record.updatedAt = nowIso();
    record.currentText = "";
    record.activeOutputEntryId = null;
    record.lastError = null;
    record.stopReason = null;
    record.promptInFlight = true;
    setPromptSuggestion(record, null);
    let settlePrompt!: () => void;
    this.promptSettlements.set(record, new Promise<void>((resolve) => { settlePrompt = resolve; }));
    const unsubscribe = onChunk ? this.subscribeChunks(name, onChunk) : null;

    try {
      onAccepted?.();
      const contentBlocks = await this.buildPromptContentBlocks(name, prompt, imageAttachments);
      const promptParams = {
        sessionId: record.sessionId,
        prompt: contentBlocks,
      } as Parameters<acp.ClientSideConnection["prompt"]>[0];
      const absorption = this.watchForAbsorbedPrompt(record);
      let abandoned = false;
      const promptRequest = retryBridgeRequest(
        () => {
          // A retry re-sends the prompt. Once absorbed, the model has already
          // answered it, so sending it again would deliver the message twice.
          if (abandoned) throw new Error(`Absorbed prompt abandoned: ${name}`);
          return this.runAgentRequest(record, () => record.connection.prompt(promptParams));
        },
        {
          maxDelayMs: WORKER_CONNECTION_RESET_MAX_BACKOFF_MS,
          retryIndefinitelyWhen: isRecoverableBridgeConnectionError,
        },
      );
      let response: unknown;
      try {
        if (record.type === "antigravity") {
          let current: Promise<unknown> = promptRequest;
          this.antigravityPrompts.set(record, current);
          for (;;) {
            response = await current;
            const latest = this.antigravityPrompts.get(record);
            if (!latest || latest === current) break;
            current = latest;
          }
        } else {
          response = await Promise.race([promptRequest, absorption.absorbed]);
        }
      } finally {
        this.antigravityPrompts.delete(record);
        absorption.dispose();
      }
      if (response === ABSORBED_PROMPT) {
        // The model answered this prompt inside the turn that absorbed it, and
        // that turn is over. The abandoned request belongs to no turn now; if
        // the adapter ever settles or fails it, nothing is waiting for it.
        abandoned = true;
        promptRequest.catch(() => undefined);
        emitNamedEvent({ kind: "acp.prompt_absorbed", workerId: name, quietMs: this.absorbedPromptQuietMs });
        response = { stopReason: "end_turn" };
      }
      const responseRecord = asRecord(response);
      record.stopReason = typeof responseRecord?.stopReason === "string" ? responseRecord.stopReason : null;
      applyPromptUsage(record, responseRecord?.usage);
      record.lastText = record.currentText;
      record.currentText = "";
      // A Codex /goal starts its next turn on its own, often before this
      // prompt's response arrives. Reporting idle then would let the runner
      // settle the conversation while the provider keeps working.
      if (record.providerTurnActive) {
        record.stopReason = null;
      }
      record.state = record.providerTurnActive ? "working" : "idle";
      record.updatedAt = nowIso();
      return {
        name,
        state: record.state,
        stopReason: record.stopReason,
        response: record.lastText,
      };
    } catch (error) {
      record.state = error instanceof RuntimeHttpError && error.statusCode === 409 ? "stopped" : "error";
      record.lastError = describeUnknownError(error);
      record.updatedAt = nowIso();
      throw error;
    } finally {
      record.promptInFlight = false;
      this.promptSettlements.delete(record);
      settlePrompt();
      unsubscribe?.();
    }
  }

  /**
   * claude-agent-acp queues prompts (`promptQueueing`). A prompt that arrives
   * while Claude runs a turn of its own, such as one started by a background
   * task notification, is folded into that turn at the next tool boundary. The
   * model answers it there, but the adapter never settles the prompt request,
   * so the ask used to wait forever and every later message on the worker
   * queued behind it (session fc8d9cb681ef ignored the user for 35 minutes).
   *
   * A turn ending while the prompt is unsettled is not proof by itself: the
   * prompt may be queued behind that turn and start next. So the watch waits
   * for a quiet period after a turn result. Any output (a message, a thought,
   * a new tool call) means a turn started and disarms it; the next result
   * re-arms it.
   */
  private watchForAbsorbedPrompt(record: AgentRecord): { absorbed: Promise<typeof ABSORBED_PROMPT>; dispose(): void } {
    if (!adapterQueuesPrompts(record)) {
      return { absorbed: new Promise(() => undefined), dispose: () => undefined };
    }
    let quietTimer: ReturnType<typeof setTimeout> | null = null;
    let markAbsorbed!: (value: typeof ABSORBED_PROMPT) => void;
    const absorbed = new Promise<typeof ABSORBED_PROMPT>((resolve) => { markAbsorbed = resolve; });
    const disarm = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = null;
    };
    const watch: PromptTurnWatch = {
      onTurnResult: () => {
        disarm();
        quietTimer = setTimeout(() => markAbsorbed(ABSORBED_PROMPT), this.absorbedPromptQuietMs);
        quietTimer.unref?.();
      },
      onTurnActivity: disarm,
    };
    record.promptTurnWatch = watch;
    return {
      absorbed,
      dispose: () => {
        disarm();
        if (record.promptTurnWatch === watch) record.promptTurnWatch = null;
      },
    };
  }

  async cancelAgentTurn(name: string) {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, "not_found");
    }
    assertAgentCanReceiveRequest(record);
    const cancelParams = { sessionId: record.sessionId } as Parameters<acp.ClientSideConnection["cancel"]>[0];
    // Sending the cancel notification does not settle the outstanding prompt.
    // Keep admission closed until its owner has finished updating the record.
    const settlement = this.promptSettlements.get(record);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let cancelledPermissions = 0;
    let cancelledElicitations = 0;
    try {
      await Promise.race([
        (async () => {
          await this.runAgentRequest(record, () => record.connection.cancel(cancelParams));
          cancelledPermissions = this.cancelAllPendingPermissions(record);
          cancelledElicitations = this.cancelAllPendingElicitations(record);
          await settlement;
        })(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new RuntimeHttpError(409, `Agent cancellation did not settle: ${name}`)), 5_000);
        }),
      ]);
    } catch (error) {
      emitNamedEvent({ kind: "acp.method_failed", workerId: name, method: "session/cancel", notification: true, reason: describeUnknownError(error) });
      emitNamedEvent({ kind: "error.surfaced", code: "worker.cancel.failed", workerId: name, surface: "log", message: describeUnknownError(error), cause: null });
      throw error;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    settleUnpromptedTurnAfterCancel(record);
    record.updatedAt = nowIso();
    emitNamedEvent({ kind: "acp.method_completed", workerId: name, method: "session/cancel", notification: true });
    return { ok: true, name: record.name, cancelledPermissions, cancelledElicitations };
  }

  cancelTerminalProcess(name: string, processId: string, toolCallId?: string | null): CancelTerminalProcessResult {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, "not_found");
    }

    const normalizedProcessId = processId.trim();
    if (!/^\d+$/.test(normalizedProcessId)) {
      throw new RuntimeHttpError(400, "processId must be a numeric terminal process id");
    }

    const pid = Number(normalizedProcessId);
    const signal: NodeJS.Signals = "SIGINT";
    try {
      process.kill(pid, signal);
    } catch (error) {
      throw new RuntimeHttpError(404, `terminal process not found: ${normalizedProcessId}`, {
        processId: normalizedProcessId,
        error: describeUnknownError(error),
      });
    }

    const normalizedToolCallId = asNonEmptyString(toolCallId) ?? null;
    record.updatedAt = nowIso();
    appendOutputEntry(record, {
      type: "tool_call_update",
      text: `Terminal process ${normalizedProcessId} cancelled by user.`,
      toolCallId: normalizedToolCallId ?? undefined,
      status: "cancelled",
      raw: {
        sessionUpdate: "tool_call_update",
        toolCallId: normalizedToolCallId ?? undefined,
        status: "cancelled",
        rawOutput: {
          process_id: normalizedProcessId,
          formatted_output: "Terminal process cancelled by user.",
        },
      },
    });

    return {
      ok: true,
      name: record.name,
      processId: normalizedProcessId,
      toolCallId: normalizedToolCallId,
      signal,
    };
  }

  async setMode(name: string, mode: string) {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, "not_found");
    }
    assertAgentCanReceiveRequest(record);
    const requestedSessionMode = record.type === "codex"
      ? resolveCodexSessionMode(mode)
      : resolveNativeSessionMode(record.type, mode);
    // A null native mode means the CLI has no equivalent (OpenCode full
    // access); the runtime enforces it by auto-approving permission requests.
    if (requestedSessionMode) {
      const setModeParams = {
        sessionId: record.sessionId,
        modeId: requestedSessionMode,
      } as Parameters<acp.ClientSideConnection["setSessionMode"]>[0];
      await this.runAgentRequest(record, () => record.connection.setSessionMode(setModeParams));
    }
    record.sessionMode = mode;
    record.updatedAt = nowIso();
    appendOutputEntry(record, {
      type: "current_mode",
      text: mode,
      raw: { sessionUpdate: "current_mode_update", currentModeId: mode },
    });
    // Switching into a full-access mode means every *new* permission request is
    // auto-approved (see requestPermission). Permission requests that queued up
    // while the session was in an interactive mode would otherwise linger in
    // pendingPermissions forever: the agent's tool call stays blocked on a
    // promise no one will resolve, and the UI keeps showing the permission
    // warning even though the mode now grants everything automatically. Drain
    // them with the same auto-approve decision a live request would have gotten.
    const autoApprovedPending = isFullAccessPermissionMode(mode)
      ? this.autoApproveAllPendingPermissions(record)
      : 0;
    return { ok: true, name: record.name, mode, autoApprovedPending };
  }

  approvePermission(name: string, optionId?: string, requestId?: number) {
    return this.resolvePermission(name, "approve", optionId, requestId);
  }

  denyPermission(name: string, optionId?: string, requestId?: number) {
    return this.resolvePermission(name, "deny", optionId, requestId);
  }

  respondElicitation(name: string, response: ElicitationResponse, requestId?: number) {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, "not_found");
    }
    const pending = this.resolvePendingElicitation(record, response, requestId);
    if (!pending) {
      throw new RuntimeHttpError(409, "no_pending_elicitations");
    }
    return {
      ok: true,
      name: record.name,
      action: response.action,
      requestId: pending.requestId,
      pendingElicitations: record.pendingElicitations.length,
    };
  }

  async doctor(options: { refresh?: boolean } = {}) {
    const types = SUPPORTED_WORKER_TYPES;
    const baseEnv = this.options.env || process.env;
    if (options.refresh) {
      await refreshCachedLoginShellPath(baseEnv);
    }
    const env = withManagedPath(baseEnv, undefined, { loginShellPathMode: "cached" });
    const tools = createToolDiagnostics({ env, assumeManagedPath: true });
    const results = await Promise.all(types.map((type) => this.runDoctorForType(type, { env, tools })));
    return { results };
  }

  /**
   * The environment a worker launched outside a conversation (prewarm, model
   * discovery) runs with: same account credentials, project-scoped CLI home
   * and credential bridging as a real launch, so whatever the child reports
   * matches what a worker started from the composer would see.
   */
  private async buildDetachedWorkerEnv(input: {
    type: string;
    cwd: string;
    env?: Record<string, string>;
    accountId?: string | null;
    credentialProfile?: string | null;
    gatewayOverlay?: ReturnType<typeof validateClaudeGatewayRuntimeRequest>;
    requestedModel?: string | null;
  }) {
    const { type, cwd, gatewayOverlay, requestedModel } = input;
    const configuredAgent = this.options.config?.agents?.[type];
    const finalEnv = withManagedPath({
      ...stripAmbientCodexSessionEnv(this.getRuntimeEnv()),
      ...(configuredAgent?.env || {}),
      ...(input.env || {}),
    }, cwd);
    const accountCredentials: ResolvedAccountCredentials = gatewayOverlay ? {
      account: null,
      env: {},
      unset: [],
      credentialProfile: { env: {}, unset: [], status: null },
      allowGlobalCredentialBridge: false,
    } : await resolveAccountCredentials({
      workerType: type,
      cwd,
      env: finalEnv,
      chosenEnv: configuredAgent?.env,
      accountId: input.accountId,
      requestedCredentialProfile: input.credentialProfile,
      configuredCredentialProfile: configuredAgent?.credentialProfile,
    });
    if (accountCredentials.account?.authMode === "isolated_cli_home") {
      Object.assign(finalEnv, accountCredentials.env);
    }
    applyProjectScopedCliStorage(type, cwd, finalEnv, {
      bridgeCredentials: accountCredentials.allowGlobalCredentialBridge,
    });
    applyAccountCredentialEnv(finalEnv, accountCredentials);

    if (type === "codex") {
      Object.assign(finalEnv, withCodexStandardTooling(finalEnv));
      Object.assign(finalEnv, applyCodexBridgeEnv(finalEnv, null));
    }
    if (type === "opencode") {
      Object.assign(finalEnv, withCodexStandardTooling(finalEnv));
    }
    if (type === "claude" && accountCredentials.allowGlobalCredentialBridge) {
      applyClaudeKeychainOAuthToken(finalEnv);
    }
    if (gatewayOverlay) Object.assign(finalEnv, gatewayOverlay);
    if (type === "claude" && requestedModel && !gatewayOverlay) {
      finalEnv.ANTHROPIC_MODEL = requestedModel;
    }
    return { finalEnv, agentProcessEnv: stripRunnerControlEnv(finalEnv), accountCredentials };
  }

  /**
   * Asks the Claude ACP adapter which models the signed-in account can use.
   *
   * `_providers/models` is sessionless: the adapter starts Claude Code, reads
   * the model rows of its `initialize` answer and closes it, so no session or
   * transcript is created. The answer carries canonical ids (`claude-opus-5-5`)
   * already resolved from the CLI's aliases, with display names.
   *
   * The adapter's built-in rows hold only the account's current model of each
   * family. `candidateModels` asks Claude Code about further ids (older
   * versions OmniHarness offers): it confirms the ones it still knows, after
   * the built-ins, and leaves out unknown or retired ones.
   *
   * The method is a JetBrains AIR extension the adapter registers for every
   * client, so an adapter without it answers with a method-not-found error;
   * the caller falls back to the built-in list.
   */
  async discoverClaudeModels(input: { cwd?: string; candidateModels?: string[] } = {}): Promise<{ models: Array<{ value: string; label: string }> }> {
    const type = "claude";
    const cwd = input.cwd?.trim() || process.cwd();
    const { finalEnv, agentProcessEnv } = await this.buildDetachedWorkerEnv({ type, cwd });
    const candidate = defaultCommandFor(type, null, finalEnv, null, []);
    if (!candidate) {
      throw new RuntimeHttpError(400, "Claude has no default ACP command; cannot discover models");
    }
    if (!commandExists(candidate.command, finalEnv)) {
      throw new RuntimeHttpError(400, `${candidate.command} binary not found on PATH; cannot discover models`);
    }

    const client = new ExtractedRuntimeClient(
      () => undefined,
      () => undefined,
      cwd,
      undefined,
      undefined,
      null,
    );
    let child: ChildProcessWithoutNullStreams | null = null;
    try {
      const startupTimeoutMs = readPositiveInteger(
        this.getRuntimeEnv().OMNIHARNESS_AGENT_STARTUP_TIMEOUT_MS,
        DEFAULT_AGENT_STARTUP_TIMEOUT_MS,
      );
      const result = await this.spawnAgentConnection({
        cwd,
        command: expandHomePath(candidate.command, finalEnv),
        args: candidate.args,
        env: agentProcessEnv as NodeJS.ProcessEnv,
        startupTimeoutMs,
        mcpServers: [],
        skillRoots: [],
        getClient: () => client,
        agentType: type,
        spawnPurpose: "probe",
      });
      child = result.child;
      const answer = await Promise.race([
        result.connection.extMethod(CLAUDE_PROVIDER_MODELS_METHOD, {
          candidateModels: (input.candidateModels ?? []).map((id) => id.trim()).filter((id) => id.startsWith("claude-")),
        }),
        startupTimeout("Claude model discovery", startupTimeoutMs),
      ]);
      return { models: parseClaudeKnownModels(answer) };
    } finally {
      try {
        client.dispose();
      } catch (error) {
        process.stderr.write(`[model-discovery] failed to dispose probe client: ${describeUnknownError(error)}\n`);
      }
      if (child) {
        await terminateUnregisteredAgentChild(child).catch((error) => {
          process.stderr.write(`[model-discovery] failed to terminate probe process: ${describeUnknownError(error)}\n`);
        });
      }
    }
  }

  async prewarmWorker(input: {
    type: string;
    cwd: string;
    model?: string | null;
    mode?: string | null;
    env?: Record<string, string>;
    accountId?: string | null;
    credentialProfile?: string | null;
    credentialSource?: "gateway";
    mcpServers?: acp.McpServer[];
  }): Promise<{ ok: true; key: string; size: number; warmed: boolean }> {
    refuseRetiredWorker(input.type, "prewarm", { workerId: `prewarm:${input.type}` });
    const gatewayOverlay = validateClaudeGatewayRuntimeRequest(input);
    if (!gatewayOverlay) this.applyRuntimeSettings(input.env ?? {}, { emit: false });
    const type = input.type;
    const cwd = input.cwd || process.cwd();
    const requestedModel = input.model?.trim() || null;
    const configuredAgent = this.options.config?.agents?.[type];
    const baseEnv = this.getRuntimeEnv();
    const mcpServers = [
      ...normalizeMcpServers(configuredAgent?.mcpServers, `agents.${type}.mcpServers`),
      ...normalizeMcpServers(input.mcpServers, "mcpServers"),
    ];
    const skillRoots: string[] = [];

    const { finalEnv, agentProcessEnv, accountCredentials } = await this.buildDetachedWorkerEnv({
      type,
      cwd,
      env: input.env,
      accountId: input.accountId,
      credentialProfile: input.credentialProfile,
      gatewayOverlay,
      requestedModel,
    });

    const requestedMode = input.mode || configuredAgent?.mode || null;
    const poolKey = computeWorkerPoolKey({
      type,
      cwd,
      model: requestedModel,
      mode: requestedMode,
      mcpServers,
      skillRoots,
      envFingerprint: computeEnvFingerprint(agentProcessEnv as NodeJS.ProcessEnv),
      accountId: accountCredentials.account?.id ?? input.accountId?.trim() ?? null,
    });

    const candidate = defaultCommandFor(
      type,
      requestedModel,
      finalEnv,
      requestedMode,
      type === "codex" ? codexModelCatalogConfigArgs(finalEnv) : [],
    );
    if (!candidate) {
      throw new RuntimeHttpError(400, `Worker type "${type}" has no default ACP command; cannot prewarm`);
    }
    if (!commandExists(candidate.command, finalEnv)) {
      throw new RuntimeHttpError(400, `${candidate.command} binary not found on PATH; cannot prewarm`);
    }

    // Atomic check-and-reserve. Without this, two concurrent prewarm POSTs
    // (e.g. the UI firing on focus+keystroke at the same instant) can both
    // pass needsWarm() before either calls beginInFlight(), and we end up
    // spawning two children for a pool that only ever holds one.
    const resolvedAccountId = accountCredentials.account?.id ?? input.accountId?.trim() ?? null;
    if (!this.workerPool.tryBeginWarm(poolKey, resolvedAccountId)) {
      return { ok: true, key: poolKey, size: this.workerPool.countMembers(poolKey), warmed: false };
    }
    let provisionalClient: ExtractedRuntimeClient | null = null;
    let provisionalChild: ChildProcessWithoutNullStreams | null = null;
    let transferredToPool = false;
    try {
      const recordRef: { current?: AgentRecord } = {};
      const stderrBuffer: string[] = [];
      const client = new ExtractedRuntimeClient(
        () => recordRef.current,
        (agentName, chunk) => this.publishChunk(agentName, chunk),
        cwd,
        undefined,
        undefined,
        null,
      );
      provisionalClient = client;

      const result = await this.spawnAgentConnection({
        cwd,
        command: expandHomePath(candidate.command, finalEnv),
        args: candidate.args,
        env: agentProcessEnv as NodeJS.ProcessEnv,
        startupTimeoutMs: readPositiveInteger(
          baseEnv.OMNIHARNESS_AGENT_STARTUP_TIMEOUT_MS,
          DEFAULT_AGENT_STARTUP_TIMEOUT_MS,
        ),
        mcpServers,
        skillRoots,
        getClient: () => client,
        onStderrLine: (line) => {
          pushStderrLine(stderrBuffer, line);
        },
        agentType: type,
        spawnPurpose: "prewarm",
      });
      provisionalChild = result.child;

      const sessionRecord = asRecord(result.session);
      const sessionId = asNonEmptyString(sessionRecord?.sessionId);
      if (!sessionId) {
        throw new RuntimeHttpError(500, `${type} prewarm session did not include a session id.`);
      }
      const initRecord = asRecord(result.init);
      const protocolVersion = typeof initRecord?.protocolVersion === "number" || typeof initRecord?.protocolVersion === "string"
        ? initRecord.protocolVersion
        : null;

      transferredToPool = this.workerPool.add({
        key: poolKey,
        type,
        cwd,
        accountId: resolvedAccountId,
        recordRef,
        client,
        stderrBuffer,
        child: result.child,
        connection: result.connection,
        init: result.init,
        session: result.session,
        sessionId,
        protocolVersion,
        peerToken: result.peerToken,
        warmedAt: Date.now(),
      });

      return {
        ok: true,
        key: poolKey,
        size: this.workerPool.countMembers(poolKey),
        warmed: transferredToPool,
      };
    } finally {
      try {
        if (!transferredToPool) {
          try {
            provisionalClient?.dispose();
          } catch (error) {
            process.stderr.write(`[worker-pool] failed to dispose rejected prewarm client: ${describeUnknownError(error)}\n`);
          }
          if (provisionalChild) {
            await terminateUnregisteredAgentChild(provisionalChild).catch((error) => {
              process.stderr.write(`[worker-pool] failed to terminate rejected prewarm process: ${describeUnknownError(error)}\n`);
            });
          }
        }
      } finally {
        // Capacity reservation ownership is independent of client/process
        // cleanup. A cleanup throw must never permanently consume a pool slot.
        this.workerPool.endInFlight(poolKey);
      }
    }
  }

  private scheduleWorkerPoolRefill(input: {
    type: string;
    cwd: string;
    model: string | null;
    mode: string | null;
    env?: Record<string, string>;
    accountId?: string | null;
    mcpServers: acp.McpServer[];
    additionalDirectories?: string[];
  }) {
    setImmediate(() => {
      this.prewarmWorker(input).catch((error) => {
        process.stderr.write(`[worker-pool] refill failed (${input.type}): ${describeUnknownError(error)}\n`);
      });
    });
  }

  shutdownPools() {
    this.workerPool.shutdown();
    this.memoryTracer.stop();
    if (this.reapSweepTimer) {
      clearInterval(this.reapSweepTimer);
      this.reapSweepTimer = null;
    }
    if (this.resourcePressureTimer) {
      clearInterval(this.resourcePressureTimer);
      this.resourcePressureTimer = null;
    }
    for (const timer of this.pendingAgentReaps.values()) clearTimeout(timer);
    this.pendingAgentReaps.clear();
  }

  quiesceAccount(accountId: string) {
    const normalized = accountId.trim();
    if (!normalized) throw new RuntimeHttpError(400, "Account id is required.");
    const pool = this.workerPool.quiesceAccount(normalized);
    const liveAgents = [...this.agents.values()]
      .filter((record) => record.accountId === normalized && record.state !== "stopped" && record.state !== "error")
      .map((record) => ({ name: record.name, state: record.state }));
    const startingAgents = [...this.startingAgentAccounts.entries()]
      .filter(([, candidateAccountId]) => candidateAccountId === normalized)
      .map(([name]) => name);
    return {
      ok: true as const,
      accountId: normalized,
      fenced: true as const,
      prewarmedEvicted: pool.prewarmedEvicted,
      startingCount: pool.startingCount + startingAgents.length,
      startingAgents,
      liveAgents,
    };
  }

  resumeAccount(accountId: string) {
    const normalized = accountId.trim();
    if (!normalized) throw new RuntimeHttpError(400, "Account id is required.");
    this.workerPool.resumeAccount(normalized);
    return { ok: true as const, accountId: normalized, fenced: false as const };
  }

  private async spawnAgentConnection(input: {
    cwd: string;
    command: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    startupTimeoutMs: number;
    mcpServers: acp.McpServer[];
    additionalDirectories?: string[];
    skillRoots: string[];
    resumeSessionId?: string;
    getClient: () => acp.Client;
    onSpawned?: (child: ChildProcessWithoutNullStreams) => void;
    onStderrLine?: (line: string) => void;
    agentType?: string;
    /** `probe` opens the ACP connection only; no session is created. */
    spawnPurpose?: "run" | "prewarm" | "probe";
  }) {
    const peerAttachment = attachAgentPeerToken(input.mcpServers);
    const resourceAdmission = await acquireWorkerSpawnResources({
      cwd: input.cwd,
      env: input.env,
      snapshotProvider: this.options.resourceSnapshotProvider,
    });

    try {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(input.command, input.args, {
          cwd: input.cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: input.env,
        });
      } catch (error) {
        throw new RuntimeHttpError(400, `failed to spawn agent process: ${describeUnknownError(error)}`);
      }
      input.onSpawned?.(child);
      lowerWorkerProcessPriority(child.pid);
      this.memoryTracer.onSpawn(child, input.agentType ?? "unknown", {
        command: input.command,
        cwd: input.cwd,
        purpose: input.spawnPurpose ?? "run",
        resumed: Boolean(input.resumeSessionId),
      });

      const processFailure = new Promise<never>((_, reject) => {
        child.once("error", (error) => {
          reject(new RuntimeHttpError(400, `failed to spawn agent process: ${error.message}`));
        });
        child.once("exit", (code, signal) => {
          reject(new RuntimeHttpError(400, `agent process exited before ACP startup completed (code=${code}, signal=${signal})`));
        });
      });

      child.stderr.on("data", (data) => {
        const lines = data
          .toString("utf8")
          .split(/\r?\n/g)
          .map((line: string) => line.trim())
          .filter((line: string) => line.length > 0);
        for (const line of lines) {
          input.onStderrLine?.(line);
        }
      });

      const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      const connection = new acp.ClientSideConnection(input.getClient, sanitizeAcpStream(stream));
      try {
        const initializeParams = {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientInfo: { name: "OmniHarness", version: "0.1.0" },
          clientCapabilities: operationalClientCapabilities({
            promptSuggestions: input.env?.[PROMPT_SUGGESTIONS_SETTING] !== "false",
          }),
        } as Parameters<acp.ClientSideConnection["initialize"]>[0];
        const init = await Promise.race([
          suppressClosedPipeAcpWriteConsoleError(() => connection.initialize(initializeParams)),
          processFailure,
          startupTimeout("Agent ACP initialize", input.startupTimeoutMs),
        ]);
        if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
          throw new RuntimeHttpError(400, `Unsupported ACP protocol version: ${String(init.protocolVersion)}`);
        }
        if (input.spawnPurpose === "probe") {
          return { child, connection, init, session: null, peerToken: peerAttachment.peerToken };
        }
        const sessionMeta = buildSessionMeta(input.agentType, input.skillRoots);
        const sessionSetupParams = {
          cwd: input.cwd,
          mcpServers: peerAttachment.mcpServers,
          ...(input.additionalDirectories?.length ? { additionalDirectories: input.additionalDirectories } : {}),
          ...(sessionMeta ? { _meta: sessionMeta } : {}),
        } as Parameters<acp.ClientSideConnection["newSession"]>[0];
        const session = input.resumeSessionId
          ? await this.resumeOrLoadSession(
            connection,
            input.resumeSessionId,
            sessionSetupParams,
            processFailure,
            input.startupTimeoutMs,
          )
          : await Promise.race([
            suppressClosedPipeAcpWriteConsoleError(() => connection.newSession(sessionSetupParams)),
            processFailure,
            startupTimeout("Agent ACP new session", input.startupTimeoutMs),
          ]);
        return { child, connection, init, session, peerToken: peerAttachment.peerToken };
      } catch (error) {
        try {
          await terminateUnregisteredAgentChild(child);
        } catch (cleanupError) {
          process.stderr.write(
            `[agent-startup] failed to terminate rejected ACP process ${child.pid ?? "unknown"}: ${describeUnknownError(cleanupError)}\n`,
          );
        }
        throw error;
      }
    } finally {
      resourceAdmission.release();
    }
  }

  private async resumeOrLoadSession(
    connection: acp.ClientSideConnection,
    sessionId: string,
    sessionSetupParams: Parameters<acp.ClientSideConnection["newSession"]>[0],
    spawnError: Promise<never>,
    startupTimeoutMs: number,
  ) {
    // Newer ACP adapter builds (e.g. @agentclientprotocol/claude-agent-acp)
    // validate `session/resume` with a zod schema that requires `cwd` (and
    // any other session-setup params) alongside `sessionId`; sending only
    // `{ sessionId }` returns `-32602 Invalid params` with `cwd: { _errors }`
    // even when the session is otherwise resumable. Pass the full setup
    // payload to both `resume` and `load` so old and new adapters work.
    try {
      const resumeParams = {
        sessionId,
        ...sessionSetupParams,
      } as Parameters<acp.ClientSideConnection["resumeSession"]>[0];
      return await Promise.race([
        suppressClosedPipeAcpWriteConsoleError(() => connection.resumeSession(resumeParams)),
        spawnError,
        startupTimeout("Agent ACP resume session", startupTimeoutMs),
      ]);
    } catch {
      const loadParams = {
        sessionId,
        ...sessionSetupParams,
      } as Parameters<acp.ClientSideConnection["loadSession"]>[0];
      return await Promise.race([
        suppressClosedPipeAcpWriteConsoleError(() => connection.loadSession(loadParams)),
        spawnError,
        startupTimeout("Agent ACP load session", startupTimeoutMs),
      ]);
    }
  }

  private subscribeChunks(name: string, callback: (chunk: string) => void) {
    const set = this.chunkSubscribers.get(name) || new Set<(chunk: string) => void>();
    set.add(callback);
    this.chunkSubscribers.set(name, set);
    return () => {
      const current = this.chunkSubscribers.get(name);
      if (!current) {
        return;
      }
      current.delete(callback);
      if (current.size === 0) {
        this.chunkSubscribers.delete(name);
      }
    };
  }

  private publishChunk(name: string, chunk: string) {
    const subscribers = this.chunkSubscribers.get(name);
    if (!subscribers || subscribers.size === 0) {
      return;
    }
    for (const callback of subscribers) {
      callback(chunk);
    }
  }

  private cancelAllPendingPermissions(record: AgentRecord) {
    let count = 0;
    while (this.resolvePendingPermission(record, "cancel")) {
      count += 1;
    }
    return count;
  }

  // Approve every queued permission using the auto-approve option a live
  // full-access request would select (allow_always, falling back to any
  // allow). Mirrors the full-access branch of RuntimeClient.requestPermission
  // so draining a backlog and handling a fresh request behave identically.
  private autoApproveAllPendingPermissions(record: AgentRecord) {
    let count = 0;
    let pending: PendingPermission | undefined;
    while ((pending = record.pendingPermissions.shift())) {
      const optionId = findExtractedAutoApprovePermissionOptionId(pending.params);
      appendExtractedPermissionOutcomeEntry(record, pending.requestId, pending.params, "approve", optionId);
      pending.resolve(optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } });
      count += 1;
    }
    if (count > 0) {
      record.updatedAt = nowIso();
    }
    return count;
  }

  private resolvePendingElicitation(record: AgentRecord, response: ElicitationResponse, expectedRequestId?: number): PendingElicitation | null {
    const index = expectedRequestId === undefined ? 0 : record.pendingElicitations.findIndex((candidate) => candidate.requestId === expectedRequestId);
    const pending = index >= 0 ? record.pendingElicitations.splice(index, 1)[0] : undefined;
    if (!pending) {
      return null;
    }
    appendExtractedElicitationOutcomeEntry(record, pending.requestId, response);
    emitNamedEvent({ kind: "acp.interaction_resolved", workerId: record.name, interaction: "elicitation", requestId: pending.requestId, outcome: response.action });
    pending.resolve(response);
    record.updatedAt = nowIso();
    return pending;
  }

  private cancelAllPendingElicitations(record: AgentRecord) {
    let count = 0;
    while (this.resolvePendingElicitation(record, { action: "cancel" })) {
      count += 1;
    }
    return count;
  }

  private resolvePermission(name: string, decision: "approve" | "deny", explicitOptionId?: string, expectedRequestId?: number) {
    const record = this.agents.get(name);
    if (!record) {
      throw new RuntimeHttpError(404, "not_found");
    }
    const pending = this.resolvePendingPermission(record, decision, explicitOptionId, expectedRequestId);
    if (!pending) {
      throw new RuntimeHttpError(409, "no_pending_permissions");
    }
    return {
      ok: true,
      name: record.name,
      action: decision,
      requestId: pending.requestId,
      pendingPermissions: record.pendingPermissions.length,
    };
  }

  private resolvePendingPermission(record: AgentRecord, decision: "approve" | "deny" | "cancel", explicitOptionId?: string, expectedRequestId?: number): PendingPermission | null {
    const index = expectedRequestId === undefined ? 0 : record.pendingPermissions.findIndex((candidate) => candidate.requestId === expectedRequestId);
    const pending = index >= 0 ? record.pendingPermissions.splice(index, 1)[0] : undefined;
    if (!pending) {
      return null;
    }

    if (decision === "cancel") {
      appendExtractedPermissionOutcomeEntry(record, pending.requestId, pending.params, decision, null);
      pending.resolve({ outcome: { outcome: "cancelled" } });
    } else {
      const optionId = findExtractedPermissionOptionId(pending.params, decision, explicitOptionId);
      appendExtractedPermissionOutcomeEntry(record, pending.requestId, pending.params, decision, optionId);
      pending.resolve(optionId
        ? { outcome: { outcome: "selected", optionId } }
        : { outcome: { outcome: "cancelled" } });
    }
    emitNamedEvent({ kind: "acp.interaction_resolved", workerId: record.name, interaction: "permission", requestId: pending.requestId, outcome: decision });
    record.updatedAt = nowIso();
    return pending;
  }

  private async runDoctorForType(type: string, input: { env: EnvLike; tools: ReturnType<typeof createToolDiagnostics> }): Promise<DoctorResult> {
    const { env, tools } = input;
    const commandHint =
      type === "codex"
        ? "codex-acp"
        : type === "claude"
          ? resolveClaudeAcpCommand(env)
          : type === "antigravity"
              ? ANTIGRAVITY_COMMAND
              : "opencode";
    const binary = commandExists(commandHint, env);
    let endpoint: boolean | null = null;
    let message = binary ? undefined : `${commandHint} binary not found on PATH`;
    const keyRequirement = getApiKeyRequirement(type);
    const apiKey = keyRequirement.required ? Boolean(getApiKeyValue(type, env)) : null;

    if (binary && (apiKey === null || apiKey)) {
      const baseUrl = getTypeBaseUrl(type, env);
      if (baseUrl) {
        const endpointResult = readCachedEndpointCheck(baseUrl);
        endpoint = endpointResult?.reachable ?? null;
        if (endpointResult && !endpoint && !message) {
          message = `Endpoint ${baseUrl} is unreachable (${endpointResult.errorCode || "UNKNOWN"})`;
        }
      }
    }

    return {
      type,
      status: binary && (endpoint !== false) ? "ok" : "warning",
      binary,
      apiKey,
      endpoint,
      tools,
      ...(message ? { message } : {}),
    };
  }
}
