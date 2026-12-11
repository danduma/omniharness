export const SUPPORTED_WORKER_TYPES = ["codex", "claude", "opencode", "antigravity"] as const;
export type SupportedWorkerType = (typeof SUPPORTED_WORKER_TYPES)[number];
export const DEFAULT_WORKER_TYPES: readonly SupportedWorkerType[] = SUPPORTED_WORKER_TYPES;
export const WORKER_TYPE_LABELS: Record<SupportedWorkerType, string> = {
  codex: "Codex",
  claude: "Claude Code",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

const WORKER_TYPE_ALIASES: Record<string, SupportedWorkerType> = {
  "claude": "claude",
  "claude-code": "claude",
  "claude_code": "claude",
  "claudecode": "claude",
  "codex": "codex",
  "codex-cli": "codex",
  "codex_acp": "codex",
  "codex-acp": "codex",
  "open-code": "opencode",
  "open_code": "opencode",
  "opencode": "opencode",
  "antigravity": "antigravity",
  "antigravity-cli": "antigravity",
  "google-antigravity": "antigravity",
  "agy": "antigravity",
};

export function isRetiredWorkerType(type: string) {
  return ["gemini", "gemini-cli", "geminicli"].includes(type.trim().toLowerCase().replace(/_/g, "-"));
}

export function normalizeWorkerType(type: string) {
  const normalized = type.trim().toLowerCase();
  return WORKER_TYPE_ALIASES[normalized] ?? normalized;
}

export function parseAllowedWorkerTypes(value: string | null | undefined): SupportedWorkerType[] {
  if (!value?.trim()) {
    return [...DEFAULT_WORKER_TYPES];
  }

  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [...DEFAULT_WORKER_TYPES];
    }

    const normalized = parsed
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => normalizeWorkerType(entry))
      .filter((entry): entry is SupportedWorkerType => SUPPORTED_WORKER_TYPES.includes(entry as SupportedWorkerType));

    return normalized.length > 0 ? Array.from(new Set(normalized)) : [...DEFAULT_WORKER_TYPES];
  } catch {
    return [...DEFAULT_WORKER_TYPES];
  }
}
