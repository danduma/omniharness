import type { ChildProcessWithoutNullStreams } from "child_process";
import type * as acp from "@agentclientprotocol/sdk";
import type { PromptSuggestion } from "@/shared/prompt-suggestion";

export type AgentState = "starting" | "idle" | "working" | "stopped" | "error";

export type PendingPermission = {
  requestId: number;
  params: acp.RequestPermissionRequest;
  requestedAt: string;
  resolve: (response: acp.RequestPermissionResponse) => void;
};

export type ElicitationCreateParams = acp.CreateElicitationRequest & {
  sessionId?: string;
  toolCallId?: string | null;
  requestedSchema?: acp.ElicitationSchema;
  elicitationId?: string;
  url?: string;
};
export type ElicitationResponse =
  | { action: "accept"; content: Record<string, acp.ElicitationContentValue> }
  | { action: "decline" }
  | { action: "cancel" };

export type PendingElicitation = {
  requestId: number;
  params: ElicitationCreateParams;
  requestedAt: string;
  resolve: (response: ElicitationResponse) => void;
};

export type OutputEntry = {
  id: string;
  type: "message" | "thought" | "tool_call" | "tool_call_update" | "permission" | "elicitation"
    | "session_message" | "user_message_chunk" | "plan" | "plan_update" | "plan_removed" | "available_commands"
    | "current_mode" | "config_option" | "session_info" | "usage" | "agent_content" | "user_content";
  text: string;
  timestamp: string;
  toolCallId?: string;
  toolKind?: string;
  status?: string;
  raw?: unknown;
};

export type OutputArchiveStats = {
  totalEntries: number;
  byteSize: number;
  logPath: string;
  liveEntries: number;
  omittedLiveEntries: number;
};

export type OutputArchivePage = {
  name: string;
  cursor: number;
  nextCursor: number | null;
  totalEntries: number;
  entries: OutputEntry[];
};

export type AgentOutputArchiveHandle = {
  readonly filePath: string;
  append(input: Omit<OutputEntry, "id" | "timestamp"> & { timestamp?: string }): OutputEntry;
  stats(liveEntries?: number): OutputArchiveStats;
  readPage(input?: { cursor?: number; limit?: number }): Promise<OutputArchivePage>;
};

export type PromptTurnWatch = {
  /** A turn ended: the adapter reported the SDK's turn `result`. */
  onTurnResult(): void;
  /** A turn is producing output: a message, a thought or a new tool call. */
  onTurnActivity(): void;
};

export type AgentRecord = {
  name: string;
  type: string;
  accountId: string | null;
  cwd: string;
  additionalDirectories: string[];
  child: ChildProcessWithoutNullStreams;
  connection: acp.ClientSideConnection;
  runtimeClient: { dispose(): void };
  sessionId: string;
  state: AgentState;
  lastError: string | null;
  stderrBuffer: string[];
  protocolVersion: string | number | null;
  agentCapabilities: Record<string, unknown> | null;
  /** claude-agent-acp advertises `_meta.steering.supported` at initialize:
   *  it accepts `_session/steering`, which injects a message into the running
   *  turn instead of requiring cancel-and-replace. */
  steeringSupported?: boolean;
  /** Secret the `omni-peers` MCP server presents to identify this process. */
  peerToken?: string | null;
  authMethods: unknown[];
  requestedModel: string | null;
  pendingModel: string | null;
  effectiveModel: string | null;
  rejectedModel: string | null;
  modelStatus: import("./config-state").ProviderSettingStatus;
  modelConfigRevision: number;
  requestedEffort: string | null;
  pendingEffort: string | null;
  effectiveEffort: string | null;
  rejectedEffort: string | null;
  effortStatus: import("./config-state").ProviderSettingStatus;
  effortConfigRevision: number;
  credentialProfile: {
    name: string;
    status: "loaded";
    source: "file" | "command";
    envKeys: string[];
    unsetKeys: string[];
    expiresAt: string | null;
  } | null;
  sessionMode: string | null;
  claudeConfigDir: string | null;
  contextUsage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    maxTokens: number | null;
    fullnessPercent: number | null;
  } | null;
  lastText: string;
  currentText: string;
  activeOutputEntryId: string | null;
  outputEntries: OutputEntry[];
  outputArchive: AgentOutputArchiveHandle;
  stopReason: string | null;
  /**
   * Command names from the agent's latest `available_commands_update`. Kept off
   * `outputEntries` because that live window prunes the frame long before a
   * goal action needs to know whether `/goal` exists.
   */
  advertisedCommands?: string[];
  /** What the agent expects the user to say next. Cleared once a new turn starts. */
  promptSuggestion?: PromptSuggestion | null;
  /** True while `askAgent` awaits a prompt; that call owns `state` for its turn. */
  promptInFlight?: boolean;
  /** Last thread status the provider reported; true while it runs any turn, prompted or not. */
  providerTurnActive?: boolean;
  /**
   * Set by `askAgent` while its prompt is in flight on an adapter that queues
   * prompts. The session-update handler reports turn boundaries to it so a
   * prompt folded into another turn, and never settled, can be detected.
   */
  promptTurnWatch?: PromptTurnWatch | null;
  /**
   * Epoch ms when a wake the agent armed for itself (Monitor, ScheduleWakeup)
   * is due; null once a turn consumed it; undefined until this process has
   * produced output, so a stale wake from an earlier process is not trusted.
   */
  armedWakeAt?: number | null;
  pendingPermissions: PendingPermission[];
  pendingElicitations: PendingElicitation[];
  activeTask: { taskId: string; subtaskId: string } | null;
  managedSkillLinks: string[];
  createdAt: string;
  updatedAt: string;
};

export type AgentRuntimeConfig = {
  agents?: Record<string, {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    credentialProfile?: string;
    mode?: string;
    skillRoots?: string[];
    mcpServers?: acp.McpServer[];
  }>;
};

export type StartAgentInput = {
  type?: string;
  name: string;
  cwd?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  credentialProfile?: string;
  accountId?: string | null;
  credentialSource?: "gateway";
  mode?: string;
  model?: string;
  effort?: string;
  skillRoots?: string[];
  mcpServers?: acp.McpServer[];
  additionalDirectories?: string[];
  resumeSessionId?: string;
};

export type AskResult = {
  name: string;
  state: AgentState;
  stopReason: string | null;
  response: string;
};

export type CancelTerminalProcessResult = {
  ok: true;
  name: string;
  processId: string;
  toolCallId: string | null;
  signal: NodeJS.Signals;
};

export type DoctorResult = {
  type: string;
  status: "ok" | "warning" | "error";
  binary: boolean;
  apiKey: boolean | null;
  endpoint: boolean | null;
  tools?: import("./tool-env").ToolDiagnostics;
  message?: string;
};

export class RuntimeHttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "RuntimeHttpError";
  }
}
