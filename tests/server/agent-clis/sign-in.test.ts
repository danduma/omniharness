import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentSignInManager, type AgentSignInOptions } from "@/server/agent-clis/sign-in";
import { __getRingForTests } from "@/server/events/named-events";

const managers: AgentSignInManager[] = [];

/** A shell script standing in for the CLI. */
function fixture(script: string, options: Partial<AgentSignInOptions> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "oh-sign-in-"));
  const program = path.join(root, "cli");
  fs.writeFileSync(program, `#!/bin/sh\ncd ${JSON.stringify(root)}\n${script}\n`, { mode: 0o755 });
  const manager = new AgentSignInManager({
    isInstalled: async () => true,
    install: async () => null,
    env: () => ({ PATH: process.env.PATH, HOME: root, OPENAI_API_KEY: "sk-secret" }),
    resolveProgram: () => program,
    ...options,
  });
  managers.push(manager);
  return { root, manager, view: () => manager.snapshot()[0] };
}

const DEVICE_LOGIN = `
if [ "$2" = status ]; then if [ -f done ]; then echo "Logged in using ChatGPT"; exit 0; else echo "Not logged in"; exit 1; fi; fi
env > env.txt
printf 'Open \\033[94mhttps://auth.openai.com/codex/device\\033[0m\\n'
printf 'Enter code \\033[94mJJA3-JPB3F\\033[0m\\n'
while [ ! -f go ]; do sleep 0.05; done
`;
const GOOGLE_LOGIN = `
echo "Visit https://accounts.google.com/o/oauth2/auth?x=1"
read code
echo "$code" > code.txt
[ "$code" = good ] || { echo "Error: invalid code $code"; exit 1; }
`;

afterEach(async () => { for (const manager of managers.splice(0)) await manager.stop(); });

describe("agent sign-in", () => {
  it("shows Codex's page and one-time code, and confirms the login", async () => {
    const { root, manager, view } = fixture(DEVICE_LOGIN);
    manager.start("codex", "code");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "waiting", url: "https://auth.openai.com/codex/device", userCode: "JJA3-JPB3F" }));
    expect(fs.readFileSync(path.join(root, "env.txt"), "utf8")).not.toContain("sk-secret");
    fs.writeFileSync(path.join(root, "done"), "");
    fs.writeFileSync(path.join(root, "go"), "");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "completed", url: null, userCode: null }));
  });

  it("does not call it signed in when Codex says otherwise", async () => {
    const { root, manager, view } = fixture(DEVICE_LOGIN);
    manager.start("codex", "code");
    fs.writeFileSync(path.join(root, "go"), "");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "failed", failure: "not_confirmed" }));
  });

  it("passes the pasted code to Antigravity", async () => {
    const { root, manager, view } = fixture(GOOGLE_LOGIN);
    manager.start("antigravity", "browser");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "waiting", method: "code", acceptsCode: true }));
    expect(() => manager.submitCode("antigravity", "good\nrm -rf")).toThrow();
    manager.submitCode("antigravity", " good ");
    await vi.waitFor(() => expect(view().phase).toBe("completed"));
    expect(fs.readFileSync(path.join(root, "code.txt"), "utf8")).toBe("good\n");
  });

  it("never records a code or link", async () => {
    const { manager, view } = fixture(GOOGLE_LOGIN);
    const code = "4/0AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    manager.start("antigravity", "code");
    await vi.waitFor(() => expect(view().phase).toBe("waiting"));
    manager.submitCode("antigravity", code);
    await vi.waitFor(() => expect(view().phase).toBe("failed"));
    expect(JSON.stringify(view())).not.toContain(code);
    expect(JSON.stringify(__getRingForTests())).not.toContain(code);
    expect(JSON.stringify(__getRingForTests())).not.toContain("accounts.google.com");
  });

  it("installs a missing CLI first, and says why when it can't", async () => {
    const install = vi.fn(async () => ({ outcome: "failed" as const, failure: "network" as const, detail: "offline", previousVersion: null, version: null, automatic: false, at: "" }));
    const { manager, view } = fixture("exit 0", { isInstalled: async () => false, install });
    manager.start("codex", "browser");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "failed", failure: "network", detail: "offline" }));
    expect(install).toHaveBeenCalledWith("codex");
  });

  it("ends the CLI on cancel, on timeout and when a new sign-in starts", async () => {
    const { manager, view } = fixture("echo $$ >> pids; exec sleep 30", { timeoutMs: 1_000 });
    manager.start("codex", "browser");
    manager.start("codex", "browser");
    manager.cancel("codex");
    expect(view().phase).toBe("cancelled");
    manager.start("codex", "browser");
    await vi.waitFor(() => expect(view()).toMatchObject({ phase: "failed", failure: "timeout" }), { timeout: 3_000 });
  });
});
