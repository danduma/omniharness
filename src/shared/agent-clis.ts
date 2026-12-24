import type { SupportedWorkerType } from "@/shared/worker-types";

/** Setting that lets OmniHarness install CLI updates by itself. On unless it is "false". */
export const AGENT_AUTO_UPDATE_SETTING = "AGENT_AUTO_UPDATE";

/**
 * Every CLI copy OmniHarness looks after. Codex and Claude can exist twice:
 * the copy OmniHarness runs, and the one the user runs in their terminal.
 */
export const AGENT_CLI_IDS = [
  "codex",
  "claude",
  "opencode",
  "antigravity",
  "codex-terminal",
  "claude-terminal",
] as const;

export type AgentCliId = typeof AGENT_CLI_IDS[number];

export function isAgentCliId(value: unknown): value is AgentCliId {
  return typeof value === "string" && (AGENT_CLI_IDS as readonly string[]).includes(value);
}

/** Why an install, update or sign-in did not finish. The interface owns the wording. */
export type AgentCliFailure =
  | "in_use"
  | "locked"
  | "timeout"
  | "disk_full"
  | "permission"
  | "network"
  | "unsupported"
  | "not_confirmed"
  | "failed";

export type AgentCliResult = {
  outcome: "installed" | "updated" | "current" | "failed";
  previousVersion: string | null;
  version: string | null;
  /** True when OmniHarness started it, false when someone pressed a button. */
  automatic: boolean;
  /** ISO time it ended; also identifies the result for "already seen". */
  at: string;
  failure?: AgentCliFailure;
  /** Last line the installer printed, for a failure. */
  detail?: string;
};

export type AgentCliInfo = {
  id: AgentCliId;
  workerType: SupportedWorkerType;
  terminalCopy: boolean;
  installed: boolean;
  version: string | null;
  /** Newer version OmniHarness can install, or null when there is nothing to offer. */
  availableVersion: string | null;
  canInstall: boolean;
  activity: "idle" | "queued" | "installing" | "updating";
  /** The automatic update is waiting for agents that are using this CLI. */
  waitingForIdle: boolean;
  lastResult: AgentCliResult | null;
};

export type AgentSignInType = "codex" | "antigravity";

export type AgentSignIn = {
  workerType: AgentSignInType;
  phase: "installing" | "starting" | "waiting" | "completed" | "failed" | "cancelled";
  /** "browser" finishes by itself on the runner's own computer; "code" works from any device. */
  method: "browser" | "code";
  url: string | null;
  /** One-time code to type into the sign-in page. */
  userCode: string | null;
  /** The page ends with a code to paste back. */
  acceptsCode: boolean;
  failure?: AgentCliFailure;
  detail?: string;
};

export type AgentCliSnapshot = {
  autoUpdate: boolean;
  checking: boolean;
  /** ISO time of the last check that reached at least one release server. */
  checkedAt: string | null;
  /** CLIs whose newest version could not be looked up last time. */
  uncheckedIds: AgentCliId[];
  clis: AgentCliInfo[];
  signIns: AgentSignIn[];
};

export type AgentCliAction =
  | { action: "check" }
  | { action: "update"; ids: AgentCliId[] }
  | { action: "install"; id: AgentCliId }
  | { action: "sign_in"; workerType: AgentSignInType; method: "browser" | "code" }
  | { action: "sign_in_code"; workerType: AgentSignInType; code: string }
  | { action: "sign_in_cancel"; workerType: AgentSignInType };
