import { AGENT_AUTO_UPDATE_SETTING } from "@/shared/agent-clis";
import { PROMPT_SUGGESTIONS_SETTING } from "@/shared/prompt-suggestion";
import type { ComposerWorkerOption, WorkerModelCatalog, WorkerType } from "./types";
import { DEFAULT_WORKER_TYPES, WORKER_TYPE_LABELS } from "@/shared/worker-types";
import {
  GIT_AUTO_COMMIT_MILESTONES_SETTING,
  GIT_PUSH_ON_COMMIT_SETTING,
} from "@/lib/commit-workflow";
import { DEFAULT_RUNTIME_RESOURCE_SETTINGS, runtimeResourceSettingsToEnv } from "@/lib/runtime-resource-settings";

export const PRODUCT_NAME = "OmniHarness";
export const DEFAULT_CONVERSATION_SIDEBAR_WIDTH = 280;
export const DESKTOP_CONVERSATION_SIDEBAR_WIDTH = DEFAULT_CONVERSATION_SIDEBAR_WIDTH;
export const CONVERSATION_SIDEBAR_MIN_WIDTH = 220;
export const CONVERSATION_SIDEBAR_MAX_WIDTH_FALLBACK = 640;
export const PROJECT_SESSION_DISPLAY_BATCH_SIZE = 10;
export const WORKERS_SIDEBAR_MIN_WIDTH = 320;
export const WORKERS_SIDEBAR_MIN_MAIN_WIDTH = 360;
export const WORKERS_SIDEBAR_MAX_WIDTH_FALLBACK = 1120;
export const DEFAULT_WORKERS_SIDEBAR_WIDTH = 580;
export const DEFAULT_TERMINAL_PANEL_WIDTH = 520;
export const TERMINAL_PANEL_MIN_WIDTH = 320;
export const TERMINAL_PANEL_MIN_MAIN_WIDTH = 360;

function isFiniteViewportWidth(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function getWorkersSidebarMaxWidth(viewportWidth?: number | null) {
  if (!isFiniteViewportWidth(viewportWidth)) {
    return WORKERS_SIDEBAR_MAX_WIDTH_FALLBACK;
  }

  return Math.max(
    WORKERS_SIDEBAR_MIN_WIDTH,
    Math.round(viewportWidth - DESKTOP_CONVERSATION_SIDEBAR_WIDTH - WORKERS_SIDEBAR_MIN_MAIN_WIDTH),
  );
}

export function clampWorkersSidebarWidth(width: number, viewportWidth?: number | null) {
  return Math.min(
    getWorkersSidebarMaxWidth(viewportWidth),
    Math.max(WORKERS_SIDEBAR_MIN_WIDTH, Math.round(width)),
  );
}

export function clampTerminalPanelWidth(width: number, viewportWidth?: number | null) {
  const max = isFiniteViewportWidth(viewportWidth)
    ? Math.max(TERMINAL_PANEL_MIN_WIDTH, Math.round(viewportWidth - TERMINAL_PANEL_MIN_MAIN_WIDTH))
    : Math.max(TERMINAL_PANEL_MIN_WIDTH, 1120);
  return Math.min(max, Math.max(TERMINAL_PANEL_MIN_WIDTH, Math.round(width)));
}

export function getConversationSidebarMaxWidth(viewportWidth?: number | null) {
  if (!isFiniteViewportWidth(viewportWidth)) {
    return CONVERSATION_SIDEBAR_MAX_WIDTH_FALLBACK;
  }

  return Math.max(
    CONVERSATION_SIDEBAR_MIN_WIDTH,
    Math.round(viewportWidth - WORKERS_SIDEBAR_MIN_WIDTH - WORKERS_SIDEBAR_MIN_MAIN_WIDTH),
  );
}

export function clampConversationSidebarWidth(width: number, viewportWidth?: number | null) {
  return Math.min(
    getConversationSidebarMaxWidth(viewportWidth),
    Math.max(CONVERSATION_SIDEBAR_MIN_WIDTH, Math.round(width)),
  );
}

export function getDefaultConversationSidebarWidth(viewportWidth?: number | null) {
  return clampConversationSidebarWidth(DEFAULT_CONVERSATION_SIDEBAR_WIDTH, viewportWidth);
}

export function getDefaultWorkersSidebarWidth(viewportWidth?: number | null) {
  if (!isFiniteViewportWidth(viewportWidth)) {
    return DEFAULT_WORKERS_SIDEBAR_WIDTH;
  }

  const remainingAfterConversationSidebar = Math.max(
    0,
    viewportWidth - DESKTOP_CONVERSATION_SIDEBAR_WIDTH,
  );
  return clampWorkersSidebarWidth(remainingAfterConversationSidebar / 2, viewportWidth);
}

export const DEFAULT_SERVER_SETTINGS: Record<string, string> = {
  WORKER_DEFAULT_TYPE: "codex",
  WORKER_ALLOWED_TYPES: "",
  WORKER_YOLO_MODE: "true",
  [AGENT_AUTO_UPDATE_SETTING]: "true",
  [PROMPT_SUGGESTIONS_SETTING]: "true",
  OMNIHARNESS_CREDENTIAL_PROFILES_DIR: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_CODEX: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_CODEX: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_CLAUDE: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_CLAUDE: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_OPENCODE: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_OPENCODE: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_ANTIGRAVITY: "",
  OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_ANTIGRAVITY: "",
  BUSY_MESSAGE_ACTION: "queue",
  [GIT_AUTO_COMMIT_MILESTONES_SETTING]: "false",
  [GIT_PUSH_ON_COMMIT_SETTING]: "false",
  RECOVERY_POLICY: JSON.stringify({
    autoRecoverDirectRuns: false,
    maxAutoAttemptsPerIncident: 3,
    baseBackoffMs: 5000,
    maxBackoffMs: 60000,
    sessionResumeFirst: true,
    preserveQueuedMessages: true,
  }),
  PROJECTS: "[]",
  ...runtimeResourceSettingsToEnv(DEFAULT_RUNTIME_RESOURCE_SETTINGS),
};
export const WORKER_OPTIONS: Array<{ value: WorkerType; label: string }> = DEFAULT_WORKER_TYPES.map((value) => ({
  value, label: WORKER_TYPE_LABELS[value],
}));
export const COMPOSER_WORKER_OPTIONS: Array<{ value: ComposerWorkerOption; label: string }> = [
  { value: "auto", label: "Auto" },
  ...WORKER_OPTIONS,
] as const;
export const DEFAULT_ALLOWED_WORKER_TYPES = JSON.stringify(WORKER_OPTIONS.map((option) => option.value));
DEFAULT_SERVER_SETTINGS.WORKER_ALLOWED_TYPES = DEFAULT_ALLOWED_WORKER_TYPES;
export const FALLBACK_WORKER_MODEL_OPTIONS: WorkerModelCatalog = {
  codex: [
    { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
    { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { value: "gpt-6-sol", label: "GPT-6 Sol" },
    { value: "gpt-6-luna", label: "GPT-6 Luna" },
    { value: "gpt-6-astra", label: "GPT-6 Astra" },
    { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { value: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { value: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
  ],
  claude: [
    { value: "claude-opus-5-6", label: "Opus 5.6" },
    { value: "claude-opus-5-5", label: "Opus 5.5" },
    { value: "claude-fable-5-2", label: "Fable 5.2" },
    { value: "claude-fable-5-1", label: "Fable 5.1" },
    { value: "claude-fable-5", label: "Fable 5" },
    { value: "claude-opus-5", label: "Opus 5" },
    { value: "claude-sonnet-5-6", label: "Sonnet 5.6" },
    { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
    { value: "claude-sonnet-5", label: "Sonnet 5" },
    { value: "claude-haiku-5-5", label: "Haiku 5.5" },
  ],
  gemini: [], // Preserve the historical record shape without offering models.
  opencode: [
    { value: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { value: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { value: "openai/gpt-6-sol", label: "GPT-6 Sol" },
    { value: "openai/gpt-6-luna", label: "GPT-6 Luna" },
    { value: "openai/gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { value: "openai/gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { value: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { value: "openai/gpt-5.5", label: "GPT-5.5" },
    { value: "openai/gpt-5.4", label: "GPT-5.4" },
    { value: "openai/gpt-5.4-mini", label: "GPT-5.4 Mini" },
    { value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
    { value: "anthropic/claude-sonnet-5-6", label: "Sonnet 5.6" },
    { value: "anthropic/claude-sonnet-5-5", label: "Sonnet 5.5" },
    { value: "anthropic/claude-sonnet-5", label: "Sonnet 5" },
  ],
  antigravity: [],
};
export const EFFORT_OPTIONS = ["Low", "Medium", "High", "Extra High", "Max"];
export const DEFAULT_COMPOSER_EFFORT = "High";
export const COMPOSER_WORKER_STORAGE_KEY = "omni-composer-worker";
export const COMPOSER_MODEL_STORAGE_KEY = "omni-composer-model";
/** The model each worker last launched a conversation on, so switching back to it restores that model. */
export function getWorkerModelStorageKey(worker: string): string {
  return `${COMPOSER_MODEL_STORAGE_KEY}:${worker}`;
}
const COMPOSER_EFFORT_STORAGE_KEY_PREFIX = "omni-composer-effort";
export function getEffortStorageKey(worker: string, model: string): string {
  return `${COMPOSER_EFFORT_STORAGE_KEY_PREFIX}:${worker}:${model}`;
}
export const RUN_PATH_PATTERN = /^\/session\/([0-9a-fA-F]{12}|[0-9a-fA-F-]{36})\/?$/;
