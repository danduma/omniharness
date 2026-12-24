import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findStrayApiKeys } from "@/server/accounts/stray-api-keys";

let home: string;

function write(relativePath: string, content: unknown) {
  const filePath = join(home, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, typeof content === "string" ? content : JSON.stringify(content));
}

const chatGptLogin = { auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "a", refresh_token: "r" } };
const claudeLogin = (oauth: Record<string, unknown>) => ({ claudeAiOauth: oauth });

beforeEach(() => { home = mkdtempSync(join(tmpdir(), "oh-stray-keys-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("findStrayApiKeys for Codex", () => {
  const env = () => ({ HOME: home, OPENAI_API_KEY: "k", CODEX_API_KEY: "k2", ANTHROPIC_API_KEY: "other" });

  it("finds only Codex's own keys once ChatGPT is signed in", () => {
    write(".codex/auth.json", chatGptLogin);
    expect(findStrayApiKeys("codex", env())).toEqual({ keys: ["OPENAI_API_KEY", "CODEX_API_KEY"], signIn: "codex_login" });
  });

  it.each([
    ["no login", null],
    ["a key login", { auth_mode: "apikey", OPENAI_API_KEY: "k", tokens: null }],
    ["a key login with leftover tokens", { ...chatGptLogin, auth_mode: "apikey" }],
    ["a damaged login file", "{not json"],
  ])("keeps the key with %s", (_name, auth) => {
    if (auth) write(".codex/auth.json", auth);
    expect(findStrayApiKeys("codex", env())).toBeNull();
  });

  it("keeps keys that were set on purpose", () => {
    write(".codex/auth.json", chatGptLogin);
    expect(findStrayApiKeys("codex", env(), { chosenEnv: { OPENAI_API_KEY: "k" } })).toBeNull();
    expect(findStrayApiKeys("codex", { ...env(), OPENAI_BASE_URL: "https://proxy.example.test/v1" })).toBeNull();
    expect(findStrayApiKeys("codex", { ...env(), OPENAI_BASE_URL: "https://api.openai.com/v1" })).not.toBeNull();
    write(".codex/config.toml", '[model_providers.mine]\n# env_key = "CODEX_API_KEY"\n');
    expect(findStrayApiKeys("codex", env())).not.toBeNull();
    write(".codex/config.toml", '[model_providers.mine]\nenv_key = "OPENAI_API_KEY"\n');
    expect(findStrayApiKeys("codex", env())).toBeNull();
  });

  it("uses the login of the Codex home the agent runs with", () => {
    write("elsewhere/auth.json", chatGptLogin);
    expect(findStrayApiKeys("codex", env())).toBeNull();
    expect(findStrayApiKeys("codex", { ...env(), CODEX_HOME: join(home, "elsewhere") })).not.toBeNull();
    expect(findStrayApiKeys("codex", env(), { codexHome: join(home, "elsewhere") })).not.toBeNull();
  });
});

describe("findStrayApiKeys for Claude", () => {
  const env = () => ({ HOME: home, ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "other" });
  const past = Date.now() - 1_000;

  it.each([
    ["a current login", { accessToken: "a", expiresAt: Date.now() + 60_000 }, true],
    ["an expired login that can renew itself", { accessToken: "a", refreshToken: "r", expiresAt: past }, true],
    ["an expired login that cannot", { accessToken: "a", expiresAt: past }, false],
  ])("with %s", (_name, oauth, stray) => {
    write(".claude/.credentials.json", claudeLogin(oauth));
    expect(findStrayApiKeys("claude", env())).toEqual(stray ? { keys: ["ANTHROPIC_API_KEY"], signIn: "claude_credentials_file" } : null);
  });

  it("keeps the key without a login, or for a custom endpoint", () => {
    expect(findStrayApiKeys("claude", env())).toBeNull();
    write(".claude/.credentials.json", claudeLogin({ refreshToken: "r" }));
    expect(findStrayApiKeys("claude", { ...env(), ANTHROPIC_BASE_URL: "https://gateway.example.test" })).toBeNull();
  });

  it("counts a subscription token and an OmniHarness account as signed in", () => {
    expect(findStrayApiKeys("claude", { ...env(), CLAUDE_CODE_OAUTH_TOKEN: "t" })?.signIn).toBe("claude_oauth_token");
    expect(findStrayApiKeys("claude", env(), { hasManagedSignIn: true })?.signIn).toBe("managed_account");
  });
});

it("leaves agents alone that run on provider keys or choose them in their own settings", () => {
  const env = { HOME: home, GEMINI_API_KEY: "k", OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" };
  write(".codex/auth.json", chatGptLogin);
  expect(findStrayApiKeys("antigravity", env)).toBeNull();
  expect(findStrayApiKeys("opencode", env)).toBeNull();
});
