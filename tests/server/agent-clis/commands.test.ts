import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canInstall, installCommand, installerEnv, updateCommand } from "@/server/agent-clis/commands";

const env = { PATH: "/usr/bin:/bin", HOME: "/home/test", OPENAI_API_KEY: "sk-secret", NPM_TOKEN: "npm-secret", GITHUB_TOKEN: "gh-secret", HTTPS_PROXY: "http://proxy" };
const at = (file: string) => ({ installed: true, version: "1.0.0", path: file });
const realTmp = fs.realpathSync(os.tmpdir());

function program(...parts: string[]) {
  const root = fs.mkdtempSync(path.join(realTmp, "oh-cli-cmd-"));
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
  return { root, file };
}

afterEach(() => vi.unstubAllGlobals());

describe("CLI commands", () => {
  it("keeps keys and tokens away from installers", () => {
    expect(installerEnv(env)).toMatchObject({ HOME: "/home/test", HTTPS_PROXY: "http://proxy" });
    expect(JSON.stringify(installerEnv(env))).not.toContain("secret");
  });

  it("updates OmniHarness's own copies one agent at a time on Unix and Windows", () => {
    expect(updateCommand("codex", at("/x"), { repositoryRoot: "/repo", env, platform: "darwin" })).toMatchObject({
      command: "/bin/bash", args: ["/repo/scripts/install-agent-acp.sh", "--ensure-only", "--only=codex"],
    });
    expect(updateCommand("claude", at("/x"), { repositoryRoot: "C:\\repo", env, platform: "win32" })?.args)
      .toEqual(expect.arrayContaining(["C:\\repo\\scripts\\install-agent-acp.ps1", "-Only", "claude"]));
  });

  it("updates an npm Codex in the Node install it came from, and only while it isn't running", () => {
    const { root, file } = program("lib", "node_modules", "@openai", "codex", "bin", "codex.js");
    const npm = path.join(root, "bin", "npm");
    fs.mkdirSync(path.dirname(npm));
    fs.writeFileSync(npm, "", { mode: 0o755 });
    const link = path.join(root, "bin", "codex");
    fs.symlinkSync(file, link);
    const command = updateCommand("codex-terminal", at(link), { repositoryRoot: "/repo", env });
    expect(command).toMatchObject({ command: npm, args: expect.arrayContaining(["--global", "@openai/codex@latest"]), env: { npm_config_prefix: root } });
    expect(command?.replaces).toContain(link);
  });

  it("uses Codex's own updater only for its standalone install, and nothing for an unknown one", () => {
    const standalone = program("packages", "standalone", "releases", "1", "codex");
    expect(updateCommand("codex-terminal", at(standalone.file), { repositoryRoot: "/repo", env })).toMatchObject({ command: standalone.file, args: ["update"] });
    expect(updateCommand("codex-terminal", at(program("somewhere", "codex").file), { repositoryRoot: "/repo", env })).toBeNull();
  });

  it("refuses a vendor installer the server did not deliver", async () => {
    const writeFile = vi.fn();
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 503, url: "https://opencode.ai/install", text: async () => "" }));
    await expect(installCommand("opencode", { repositoryRoot: "/repo", downloadDirectory: "/tmp", writeFile, env, platform: "linux" })).rejects.toThrow("503");
    expect(writeFile).not.toHaveBeenCalled();
    expect(canInstall("opencode", "win32")).toBe(false);
    expect(canInstall("codex-terminal", "darwin")).toBe(false);
  });
});
