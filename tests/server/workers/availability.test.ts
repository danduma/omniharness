import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockExecFileSync } = vi.hoisted(() => ({
  mockExecFileSync: vi.fn(),
}));

vi.mock("child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("child_process")>(),
  execFileSync: mockExecFileSync,
}));

describe("selectSpawnableWorkerType", () => {
  beforeEach(() => {
    mockExecFileSync.mockReset();
    // Whatever this machine has installed must not decide these tests.
    vi.stubEnv("OMNIHARNESS_CLAUDE_ACP_NPM_ROOT", "/nonexistent/claude-acp");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("finds OmniHarness's own Claude copy when nothing is on PATH", async () => {
    const root = mkdtempSync(join(tmpdir(), "oh-claude-copy-"));
    const bin = join(root, "installs", "install.a", "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "claude-agent-acp"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(root, "active-install"), `${join(root, "installs", "install.a")}\n`);
    vi.stubEnv("OMNIHARNESS_CLAUDE_ACP_NPM_ROOT", root);
    mockExecFileSync.mockImplementation(() => { throw new Error("not found"); });
    const { getWorkerInstallationInfo } = await import("@/server/workers/availability");
    expect(getWorkerInstallationInfo("claude", { env: { PATH: "/nonexistent" } }).path).toBe(join(bin, "claude-agent-acp"));
    rmSync(root, { recursive: true });
  });

  it("uses the requested worker type when it is spawnable", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "opencode") {
        return Buffer.from("/usr/local/bin/opencode\n");
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("opencode", {}, ["opencode"])).toEqual({
      type: "opencode",
      requestedType: "opencode",
      fallbackReason: null,
    });
  });

  it("falls back when the requested worker binary is unavailable", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "opencode") {
        return Buffer.from("/usr/local/bin/opencode\n");
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("claude-code", { OPENAI_API_KEY: "key" })).toEqual({
      type: "opencode",
      requestedType: "claude",
      fallbackReason: "claude worker binary is not installed.",
    });
  });

  it("uses Antigravity rather than legacy Gemini in the default fallback order", async () => {
    mockExecFileSync.mockImplementation((_command: string, args: string[]) => {
      if (args[0] === "gemini" || args[0] === "agy") return Buffer.from(`/bin/${args[0]}\n`);
      throw new Error("not found");
    });
    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");
    expect(selectSpawnableWorkerType("gemini", {})).toMatchObject({
      type: "antigravity", fallbackReason: 'requested worker "gemini" is not allowed for this run.',
    });
  });

  it("uses the configured allowed-worker order when choosing a fallback", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "opencode" || args[0] === "gemini") {
        return Buffer.from(`/usr/local/bin/${args[0]}\n`);
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("codex", {}, ["opencode", "antigravity", "codex"])).toEqual({
      type: "opencode",
      requestedType: "codex",
      fallbackReason: "codex ACP adapter is not installed.",
    });
  });

  it("accepts codex when the ACP adapter is available even without OPENAI_API_KEY", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "codex-acp") {
        return Buffer.from("/usr/local/bin/codex-acp\n");
      }
      if (command === "codex" && args[0] === "login" && args[1] === "status") {
        return Buffer.from("Logged in using ChatGPT\n");
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("codex", {})).toEqual({
      type: "codex",
      requestedType: "codex",
      fallbackReason: null,
    });
  });

  it("falls back from codex when only the MCP-only codex binary is installed", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "codex" || args[0] === "opencode") {
        return Buffer.from(`/usr/local/bin/${args[0]}\n`);
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("codex", {})).toEqual({
      type: "opencode",
      requestedType: "codex",
      fallbackReason: "codex ACP adapter is not installed.",
    });
  });

  it("accepts claude when the ACP adapter is available even without Anthropic env vars", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "claude-agent-acp") {
        return Buffer.from("/usr/local/bin/claude-agent-acp\n");
      }
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("claude", {})).toEqual({
      type: "claude",
      requestedType: "claude",
      fallbackReason: null,
    });
  });

  it("uses the live process executable path when runtime settings env omits PATH entries", async () => {
    const previousNvmBin = process.env.NVM_BIN;
    process.env.NVM_BIN = "/Users/tester/.nvm/versions/node/v22.22.3/bin";
    mockExecFileSync.mockImplementation((command: string, args: string[], options: { env?: Record<string, string> } = {}) => {
      if (
        command === "which"
        && args[0] === "claude-agent-acp"
        && options.env?.PATH?.includes("/Users/tester/.nvm/versions/node/v22.22.3/bin")
      ) {
        return Buffer.from("/Users/tester/.nvm/versions/node/v22.22.3/bin/claude-agent-acp\n");
      }
      throw new Error("not found");
    });

    try {
      const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

      expect(selectSpawnableWorkerType("claude", {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
      }, ["claude"])).toEqual({
        type: "claude",
        requestedType: "claude",
        fallbackReason: null,
      });
    } finally {
      if (previousNvmBin === undefined) {
        delete process.env.NVM_BIN;
      } else {
        process.env.NVM_BIN = previousNvmBin;
      }
    }
  });

  it("checks Claude auth using the managed runtime PATH", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[], options: { env?: Record<string, string> } = {}) => {
      if (command === "claude" && args[0] === "auth" && args[1] === "status" && options.env?.PATH?.includes("/Users/tester/.local/bin")) {
        return Buffer.from(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }));
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin" },
      // Isolate from any ambient credential-profile dir under the test cwd so
      // this case exercises the CLI status probe, not profile detection.
      fileExists: () => false,
    })).toMatchObject({
      status: "authenticated",
      method: "status_command",
    });
  });

  it("detects claude login from the macOS Keychain when auth status lies", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: false, authMethod: "none" }));
      }
      if (command === "security" && args[0] === "find-generic-password" && args[2] === "Claude Code-credentials") {
        return Buffer.from("keychain: ...\nattributes: ...\n");
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin" },
      homeDir: "/Users/tester",
      fileExists: () => false,
      platform: "darwin",
    })).toMatchObject({
      status: "authenticated",
      method: "session_file",
    });
  });

  it("detects claude keychain credentials even when the caller refuses CLI probes", async () => {
    // The frontend catalog route injects a commandRunner that throws to avoid
    // blocking on slow CLI probes. The macOS Keychain lookup is a fast native
    // call and must still be performed via the real execFileSync.
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "security" && args[0] === "find-generic-password" && args[2] === "Claude Code-credentials") {
        return Buffer.from("keychain: ...\nattributes: ...\n");
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    const refusingRunner = (() => {
      throw new Error("Frontend catalog requests skip blocking CLI probes.");
    }) as unknown as NonNullable<Parameters<typeof getWorkerAuthenticationInfo>[1]>["commandRunner"];

    expect(getWorkerAuthenticationInfo("claude", {
      env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin" },
      homeDir: "/Users/tester",
      fileExists: () => false,
      platform: "darwin",
      commandRunner: refusingRunner,
    })).toMatchObject({
      status: "authenticated",
      method: "session_file",
    });
  });

  it("detects claude login from the legacy credentials file", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: false, authMethod: "none" }));
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: {},
      homeDir: "/Users/tester",
      fileExists: (filePath) => filePath === "/Users/tester/.claude/.credentials.json",
      platform: "linux",
    })).toMatchObject({
      status: "authenticated",
      method: "session_file",
    });
  });

  it("reports claude as not authenticated when no credentials exist anywhere", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: false, authMethod: "none" }));
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: {},
      homeDir: "/Users/tester",
      fileExists: () => false,
      platform: "darwin",
    })).toMatchObject({
      status: "not_authenticated",
      method: "missing",
    });
  });

  it("treats a command-backed credential profile as authenticated without login", async () => {
    // No CLI login, no API key, no session files — only a configured provider
    // script. The agent gets its credentials at spawn time, so the wizard must
    // not demand an interactive login.
    mockExecFileSync.mockImplementation(() => {
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: {
        HOME: "/Users/tester",
        PATH: "/usr/bin:/bin",
        OMNIHARNESS_CREDENTIAL_COMMAND_CLAUDE: "/Users/tester/.local/bin/baton",
        OMNIHARNESS_CREDENTIAL_COMMAND_ARGS_CLAUDE: '["credential-profile"]',
      },
      homeDir: "/Users/tester",
      fileExists: () => false,
      platform: "darwin",
    })).toMatchObject({
      status: "authenticated",
      method: "credential_profile",
    });
  });

  it("treats a credential profile directory as authenticated without login", async () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: { HOME: "/Users/tester", PATH: "/usr/bin:/bin" },
      homeDir: "/Users/tester",
      // Simulate a `.omniharness/credential-profiles/claude` profile dir.
      fileExists: (filePath) => filePath.endsWith("/credential-profiles/claude"),
      platform: "linux",
    })).toMatchObject({
      status: "authenticated",
      method: "credential_profile",
    });
  });

  it("ignores credential profiles when OMNIHARNESS_CREDENTIAL_PROFILES=0", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: false, authMethod: "none" }));
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("claude", {
      env: {
        OMNIHARNESS_CREDENTIAL_PROFILES: "0",
        OMNIHARNESS_CREDENTIAL_COMMAND_CLAUDE: "/Users/tester/.local/bin/baton",
      },
      homeDir: "/Users/tester",
      fileExists: () => false,
      platform: "darwin",
    })).toMatchObject({
      status: "not_authenticated",
      method: "missing",
    });
  });

  it("refuses the removed Gemini CLI even when its binary is installed", async () => {
    const { isSpawnableWorkerType, getWorkerAuthenticationInfo } = await import("@/server/workers/availability");
    expect(isSpawnableWorkerType("gemini", { commandResolver: () => "/bin/gemini" })).toMatchObject({ ok: false });
    expect(getWorkerAuthenticationInfo("gemini", { env: { GEMINI_API_KEY: "key" } })).toMatchObject({ status: "not_applicable" });
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it("detects installed workers from the managed runtime PATH", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[], options: { env?: Record<string, string> } = {}) => {
      if (command === "which" && args[0] === "opencode" && options.env?.PATH?.includes("/Users/tester/.opencode/bin")) {
        return Buffer.from("/Users/tester/.opencode/bin/opencode\n");
      }
      throw new Error("not found");
    });

    const { getWorkerInstallationInfo, isSpawnableWorkerType } = await import("@/server/workers/availability");
    const env = { HOME: "/Users/tester", PATH: "/usr/bin:/bin" };

    expect(getWorkerInstallationInfo("opencode", { env })).toEqual({
      command: "opencode",
      path: "/Users/tester/.opencode/bin/opencode",
      dir: "/Users/tester/.opencode/bin",
    });
    expect(isSpawnableWorkerType("opencode", { env })).toEqual({
      ok: true,
      type: "opencode",
    });
  });

  it("throws an actionable error when nothing spawnable is available", async () => {
    mockExecFileSync.mockImplementation(() => {
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(() => selectSpawnableWorkerType("claude-code", {})).toThrow(/No spawnable worker is available/i);
  });

  it("reports codex as not authenticated when login status fails", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "codex-acp") {
        return Buffer.from("/usr/local/bin/codex-acp\n");
      }
      if (command === "codex" && args[0] === "login" && args[1] === "status") {
        throw new Error("not logged in");
      }
      throw new Error("not found");
    });

    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");

    expect(getWorkerAuthenticationInfo("codex", { fileExists: () => false })).toMatchObject({
      status: "not_authenticated",
      setupCommand: "codex login",
    });
  });



  it("checks the agy binary for Antigravity and accepts its documented API credentials", async () => {
    const { getWorkerAuthenticationInfo, isSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(isSpawnableWorkerType("agy", {
      env: {},
      commandResolver: (command) => command === "agy" ? "/Users/tester/.local/bin/agy" : null,
    })).toMatchObject({ ok: true, type: "antigravity" });
    expect(isSpawnableWorkerType("antigravity", { env: {}, commandResolver: () => null })).toMatchObject({ ok: false });

    expect(getWorkerAuthenticationInfo("antigravity", { env: { GEMINI_API_KEY: "key" }, fileExists: () => false }))
      .toMatchObject({ status: "authenticated", method: "api_key" });
    expect(getWorkerAuthenticationInfo("antigravity", { env: { AGY_ADC_AUTH: "true" }, fileExists: () => false }))
      .toMatchObject({ status: "authenticated", method: "api_key" });
    // agy ignores GOOGLE_API_KEY, and its OAuth token lives in the keyring.
    expect(getWorkerAuthenticationInfo("antigravity", { env: { GOOGLE_API_KEY: "key" }, fileExists: () => false }))
      .toMatchObject({ status: "unknown", setupCommand: "agy login" });
  });

  it("detects Antigravity's shared Keychain login even when CLI status probes are disabled", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (command === "security" && args.join(" ") === "find-generic-password -s gemini -a antigravity /Users/tester/Library/Keychains/login.keychain-db") {
        return Buffer.from('"acct"<blob>="antigravity"\n"svce"<blob>="gemini"\n');
      }
      throw new Error("not found");
    });
    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");
    const commandRunner = vi.fn(() => { throw new Error("CLI probes disabled"); });
    expect(getWorkerAuthenticationInfo("antigravity", {
      env: { HOME: "/Users/tester" }, platform: "darwin", fileExists: () => false, commandRunner,
    })).toMatchObject({ status: "authenticated", method: "keyring", setupCommand: "agy login" });
    expect(commandRunner).not.toHaveBeenCalled();
    expect(mockExecFileSync.mock.calls.every(([, args]) => !args.includes("-w") && !args.includes("-g"))).toBe(true);
  });

  it("does not turn an inaccessible Antigravity Keychain into a sign-out or trust a settings file as login", async () => {
    mockExecFileSync.mockImplementation(() => { throw new Error("Keychain unavailable"); });
    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");
    expect(getWorkerAuthenticationInfo("antigravity", {
      env: {}, platform: "darwin", homeDir: "/Users/tester",
      fileExists: (path) => path === "/Users/tester/.gemini/antigravity-cli/settings.json",
    })).toMatchObject({ status: "unknown", method: "keyring", setupCommand: "agy login" });
  });

  it("does not use macOS Keychain probes for Antigravity on other platforms", async () => {
    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");
    expect(getWorkerAuthenticationInfo("antigravity", {
      env: {}, platform: "linux", fileExists: () => false,
    })).toMatchObject({ status: "unknown", method: "keyring" });
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it("parses reported monthly token quota text when a CLI exposes it", async () => {
    const { parseWorkerTokenQuotaOutput } = await import("@/server/workers/availability");

    expect(parseWorkerTokenQuotaOutput("Monthly tokens remaining: 1,234,567 of 2,000,000", "test cli")).toMatchObject({
      status: "reported",
      remainingTokens: 1234567,
      monthlyLimitTokens: 2000000,
      source: "test cli",
    });
  });

  it("reports usage-only token stats when remaining quota is not exposed", async () => {
    const { parseWorkerTokenQuotaOutput } = await import("@/server/workers/availability");

    expect(parseWorkerTokenQuotaOutput("Input 100\nOutput 250\nCache Read 50\nCache Write 25", "opencode stats")).toMatchObject({
      status: "usage_only",
      usedTokens: 425,
      source: "opencode stats",
    });
  });

  it("treats quota-blocked types as not spawnable when passed in options", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "codex-acp" || args[0] === "claude-agent-acp") {
        return Buffer.from(`/usr/local/bin/${args[0]}\n`);
      }
      if (command === "codex" && args[0] === "login" && args[1] === "status") {
        return Buffer.from("Logged in using ChatGPT\n");
      }
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: true }));
      }
      throw new Error("not found");
    });

    const { isSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(isSpawnableWorkerType("codex", { quotaBlocked: new Set(["codex"]) })).toMatchObject({
      ok: false,
      type: "codex",
    });
    expect(isSpawnableWorkerType("codex", { quotaBlocked: new Set() })).toMatchObject({
      ok: true,
      type: "codex",
    });
  });

  it("selectSpawnableWorkerType honours the quotaBlocked set and walks the allowed list", async () => {
    mockExecFileSync.mockImplementation((command: string, args: string[]) => {
      if (args[0] === "codex-acp" || args[0] === "claude-agent-acp") {
        return Buffer.from(`/usr/local/bin/${args[0]}\n`);
      }
      if (command === "codex" && args[0] === "login" && args[1] === "status") {
        return Buffer.from("Logged in using ChatGPT\n");
      }
      if (command === "claude" && args[0] === "auth" && args[1] === "status") {
        return Buffer.from(JSON.stringify({ loggedIn: true }));
      }
      throw new Error("not found");
    });

    const { selectSpawnableWorkerType } = await import("@/server/workers/availability");

    expect(selectSpawnableWorkerType("codex", {}, ["codex", "claude"], {
      quotaBlocked: new Set(["codex"]),
    })).toMatchObject({
      type: "claude",
      requestedType: "codex",
    });
  });


  it("reports the subscription rather than a stray key, and the key when that is all there is", async () => {
    mockExecFileSync.mockImplementation(() => { throw new Error("not found"); });
    const { getWorkerAuthenticationInfo } = await import("@/server/workers/availability");
    const home = mkdtempSync(join(tmpdir(), "oh-auth-status-"));
    const options = { env: { HOME: home, OPENAI_API_KEY: "key", ANTHROPIC_API_KEY: "key", OMNIHARNESS_CREDENTIAL_PROFILES: "0" } };
    expect(getWorkerAuthenticationInfo("codex", options)).toMatchObject({ status: "authenticated", method: "api_key" });
    expect(getWorkerAuthenticationInfo("claude", options)).toMatchObject({ status: "authenticated", method: "api_key" });

    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { refresh_token: "r" } }));
    mkdirSync(join(home, ".claude"));
    writeFileSync(join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: "r" } }));
    expect(getWorkerAuthenticationInfo("codex", options)).toMatchObject({ status: "authenticated", method: "session_file" });
    expect(getWorkerAuthenticationInfo("claude", options)).toMatchObject({ status: "authenticated", method: "session_file" });
    rmSync(home, { recursive: true, force: true });
  });
});
