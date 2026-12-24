import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

type EnvLike = Record<string, string | undefined>;

export type SubscriptionSignIn = "codex_login" | "claude_credentials_file" | "claude_keychain" | "claude_oauth_token" | "managed_account";
export type StrayApiKeys = { keys: string[]; signIn: SubscriptionSignIn };

type StrayApiKeyOptions = {
  /** Values set for this agent on purpose, in its own config. Never stray. */
  chosenEnv?: EnvLike;
  /** OmniHarness has its own signed-in subscription account for this agent. */
  hasManagedSignIn?: boolean;
  homeDir?: string;
  codexHome?: string;
  platform?: NodeJS.Platform;
};

/**
 * Keys that make an agent bill per token instead of using its subscription.
 * OpenCode runs on provider keys, and Antigravity reads GEMINI_API_KEY only
 * when its own settings ask for it, so neither can be switched by a stray key.
 */
const BILLING_KEYS: Record<string, { keys: readonly string[]; baseUrl: string; officialHost: string }> = {
  codex: { keys: ["OPENAI_API_KEY", "CODEX_API_KEY"], baseUrl: "OPENAI_BASE_URL", officialHost: "api.openai.com" },
  claude: { keys: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], baseUrl: "ANTHROPIC_BASE_URL", officialHost: "api.anthropic.com" },
};

// An absent or unreadable login proves nothing, so callers keep the key.
function readText(filePath: string) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseRecord(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function hasText(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function pointsElsewhere(baseUrl: string | undefined, officialHost: string) {
  if (!baseUrl?.trim()) return false;
  try {
    return new URL(baseUrl.trim()).hostname !== officialHost;
  } catch {
    return true;
  }
}

function hasChatGptLogin(codexHome: string) {
  const auth = parseRecord(readText(join(codexHome, "auth.json")));
  const tokens = auth?.tokens as Record<string, unknown> | null | undefined;
  return auth?.auth_mode !== "apikey" && (hasText(tokens?.access_token) || hasText(tokens?.refresh_token));
}

/** Custom Codex providers name the variable that holds their key. */
function codexConfigUsesKey(codexHome: string, key: string) {
  const config = readText(join(codexHome, "config.toml")) ?? "";
  return new RegExp(`^\\s*(?!#).*\\benv_key\\s*=\\s*["']${key}["']`, "m").test(config);
}

function isClaudeLogin(raw: string | null) {
  const oauth = parseRecord(raw)?.claudeAiOauth as Record<string, unknown> | null | undefined;
  if (hasText(oauth?.refreshToken)) return true;
  const expired = typeof oauth?.expiresAt === "number" && oauth.expiresAt <= Date.now();
  return hasText(oauth?.accessToken) && !expired;
}

function readClaudeKeychain(homeDir: string) {
  try {
    // Naming the home's own Keychain keeps a different HOME from finding this user's login.
    return String(execFileSync("security", [
      "find-generic-password", "-s", "Claude Code-credentials", "-w",
      join(homeDir, "Library", "Keychains", "login.keychain-db"),
    ], { encoding: "utf8", timeout: 1_500, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
  } catch {
    return null;
  }
}

function findSubscriptionSignIn(
  workerType: string,
  env: EnvLike,
  options: { homeDir: string; codexHome: string; platform: NodeJS.Platform },
): SubscriptionSignIn | null {
  if (workerType === "codex") return hasChatGptLogin(options.codexHome) ? "codex_login" : null;
  if (hasText(env.CLAUDE_CODE_OAUTH_TOKEN)) return "claude_oauth_token";
  if (isClaudeLogin(readText(join(options.homeDir, ".claude", ".credentials.json")))) return "claude_credentials_file";
  if (options.platform === "darwin" && isClaudeLogin(readClaudeKeychain(options.homeDir))) return "claude_keychain";
  return null;
}

/**
 * API keys in `env` that would bill per token although this agent is signed in
 * with a subscription. Null when there is no such key, or no subscription to
 * use instead. A key sent to a custom endpoint was put there on purpose, and
 * the subscription login must not be sent to that endpoint.
 */
export function findStrayApiKeys(workerType: string, env: EnvLike, options: StrayApiKeyOptions = {}): StrayApiKeys | null {
  const billing = BILLING_KEYS[workerType];
  if (!billing || pointsElsewhere(env[billing.baseUrl], billing.officialHost)) return null;

  const homeDir = options.homeDir ?? (env.HOME?.trim() || homedir());
  const codexHome = options.codexHome ?? (env.CODEX_HOME?.trim() || join(homeDir, ".codex"));
  const keys = billing.keys.filter((key) => hasText(env[key]));
  if (keys.length === 0 || keys.some((key) => hasText(options.chosenEnv?.[key]))) return null;
  if (workerType === "codex" && keys.some((key) => codexConfigUsesKey(codexHome, key))) return null;

  const signIn = options.hasManagedSignIn ? "managed_account" : findSubscriptionSignIn(workerType, env, { homeDir, codexHome, platform: options.platform ?? process.platform });
  return signIn ? { keys, signIn } : null;
}
