import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "child_process";

function writeExecutable(filePath: string, contents: string) {
  fs.writeFileSync(filePath, contents, "utf8");
  fs.chmodSync(filePath, 0o755);
}

function createFakeBin(name: string, binDir: string, body = "#!/bin/sh\nexit 0\n") {
  writeExecutable(path.join(binDir, name), body);
}

const CLAUDE_ACP = "@agentclientprotocol/claude-agent-acp";
const CLAUDE_SDK = "@anthropic-ai/claude-agent-sdk";

/** An `npm` that serves Claude's adapter and SDK and installs what package.json asks for. */
function createFakeClaudeNpm(binDir: string, logPath: string, options: { adapter?: string; sdk?: string; installedSdk?: string; extra?: string } = {}) {
  const { adapter = "0.119.0", sdk = "0.3.355" } = options;
  createFakeBin("npm", binDir, `#!/bin/sh
echo "$@" >> "${logPath}"
${options.extra ?? ""}
case "$1 $2 $3" in
  "view ${CLAUDE_ACP} version") echo "${adapter}" ;;
  "view ${CLAUDE_ACP}@${adapter} dependencies.${CLAUDE_SDK}") echo "0.3.353" ;;
  "view ${CLAUDE_SDK}@^0.3.353 version") echo '["0.3.353","0.3.354","${sdk}"]' ;;
  "install --prefix "*)
    grep -q '"overrides":{"${CLAUDE_SDK}":"$${CLAUDE_SDK}"}' "$3/package.json" || exit 9
    mkdir -p "$3/node_modules/${CLAUDE_ACP}/dist" "$3/node_modules/${CLAUDE_SDK}" "$3/node_modules/.bin"
    echo 'console.log("adapter");' > "$3/node_modules/${CLAUDE_ACP}/dist/index.js"
    echo '{"version":"${adapter}"}' > "$3/node_modules/${CLAUDE_ACP}/package.json"
    echo '{"version":"${options.installedSdk ?? sdk}"}' > "$3/node_modules/${CLAUDE_SDK}/package.json"
    printf '#!/bin/sh\\nexit 0\\n' > "$3/node_modules/.bin/claude-agent-acp"
    chmod +x "$3/node_modules/.bin/claude-agent-acp" ;;
esac
exit 0
`);
}

function writeManagedClaude(home: string, name: string, versions: { adapter: string; sdk: string }) {
  const managed = path.join(home, ".local", "share", "omniharness", "claude-acp");
  const root = path.join(managed, "installs", name);
  for (const [pkg, version] of [[CLAUDE_ACP, versions.adapter], [CLAUDE_SDK, versions.sdk]]) {
    fs.mkdirSync(path.join(root, "node_modules", pkg), { recursive: true });
    fs.writeFileSync(path.join(root, "node_modules", pkg, "package.json"), JSON.stringify({ version }));
  }
  fs.writeFileSync(path.join(managed, "active-install"), `${root}\n`);
  return { managed, root };
}

const activeClaude = (home: string) =>
  fs.readFileSync(path.join(home, ".local", "share", "omniharness", "claude-acp", "active-install"), "utf8").trim();

describe("install-agent-acp.sh", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function claudeFixture() {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    tempDirs.push(tempDir);
    const binDir = path.join(tempDir, "bin");
    fs.mkdirSync(binDir);
    createFakeBin("codex-acp", binDir);
    // Only node itself: its real folder can also hold a global claude-agent-acp.
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
    const npmLogPath = path.join(tempDir, "npm.log");
    const run = (...flags: string[]) => spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", ...flags], {
      env: { ...process.env, HOME: tempDir, CARGO_HOME: path.join(tempDir, ".cargo"), OMNIHARNESS_AGENT_UPDATE_STRICT: "1",
        PATH: `${binDir}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    const installs = () => fs.existsSync(npmLogPath)
      ? fs.readFileSync(npmLogPath, "utf8").split("\n").filter((line) => line.startsWith("install "))
      : [];
    return { tempDir, binDir, npmLogPath, run, installs };
  }

  it.each([{ flags: [] }, { flags: ["--install-missing"] }])("installs Claude ACP without a preinstalled Claude CLI ($flags)", ({ flags }) => {
    const { tempDir, binDir, npmLogPath, run } = claudeFixture();
    createFakeClaudeNpm(binDir, npmLogPath);
    const result = run(...flags);
    expect(result.status, result.stderr).toBe(0);
    expect(fs.existsSync(path.join(activeClaude(tempDir), "node_modules", ".bin", "claude-agent-acp"))).toBe(true);
    // Nothing the user's own npm installs depend on is touched.
    expect(fs.readFileSync(npmLogPath, "utf8")).not.toMatch(/install (-g|--global)/);
  });

  it("moves Claude to the newest compatible SDK without touching the copy running workers use", () => {
    const { tempDir, binDir, npmLogPath, run, installs } = claudeFixture();
    const { root } = writeManagedClaude(tempDir, "install.current0", { adapter: "0.119.0", sdk: "0.3.353" });
    createFakeClaudeNpm(binDir, npmLogPath);
    const result = run("--ensure-only", "--only=claude");
    expect(result.status, result.stderr).toBe(0);
    expect(activeClaude(tempDir)).not.toBe(root);
    expect(JSON.parse(fs.readFileSync(path.join(root, "node_modules", CLAUDE_SDK, "package.json"), "utf8"))).toEqual({ version: "0.3.353" });
    expect(run("--ensure-only", "--only=claude").stdout).toContain("its Claude Agent SDK are current");
    expect(installs()).toHaveLength(1);
  });

  it("keeps the active Claude when npm installs a different SDK than asked", () => {
    const { tempDir, binDir, npmLogPath, run } = claudeFixture();
    const { root } = writeManagedClaude(tempDir, "install.current0", { adapter: "0.119.0", sdk: "0.3.353" });
    createFakeClaudeNpm(binDir, npmLogPath, { installedSdk: "0.3.353" });
    const result = run("--ensure-only", "--only=claude");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expected Claude Agent SDK 0.3.355 but npm installed 0.3.353");
    expect(activeClaude(tempDir)).toBe(root);
  });

  it("removes superseded Claude releases but keeps the active and previous ones", () => {
    const { tempDir, binDir, npmLogPath, run } = claudeFixture();
    const { managed, root } = writeManagedClaude(tempDir, "install.current0", { adapter: "0.118.0", sdk: "0.3.353" });
    fs.mkdirSync(path.join(managed, "installs", "install.older000"));
    createFakeClaudeNpm(binDir, npmLogPath);
    expect(run("--ensure-only", "--only=claude").status).toBe(0);
    expect(fs.readdirSync(path.join(managed, "installs")).sort()).toEqual([path.basename(activeClaude(tempDir)), path.basename(root)].sort());
  });

  it("says when it could not check, instead of calling Claude current", () => {
    const { tempDir, binDir, run } = claudeFixture();
    writeManagedClaude(tempDir, "install.current0", { adapter: "0.119.0", sdk: "0.3.353" });
    createFakeBin("npm", binDir, "#!/bin/sh\nexit 1\n");
    const result = run("--ensure-only", "--only=claude");
    expect(result.stderr).toContain("could not check for Claude updates");
    expect(result.stdout).not.toContain("are current");
  });

  it("moves off a global npm Claude adapter but leaves any other adapter alone", () => {
    const { tempDir, binDir, npmLogPath, run, installs } = claudeFixture();
    createFakeClaudeNpm(binDir, npmLogPath);
    createFakeBin("claude-agent-acp", binDir);
    expect(run("--ensure-only", "--only=claude").stdout).toContain("leaving it as-is");
    expect(installs()).toEqual([]);

    const globalEntry = path.join(tempDir, "lib", "node_modules", CLAUDE_ACP, "dist", "index.js");
    fs.mkdirSync(path.dirname(globalEntry), { recursive: true });
    writeExecutable(globalEntry, "#!/bin/sh\nexit 0\n");
    fs.rmSync(path.join(binDir, "claude-agent-acp"));
    fs.symlinkSync(globalEntry, path.join(binDir, "claude-agent-acp"));
    expect(run("--ensure-only", "--only=claude").stdout).toContain("OmniHarness's own copy");
    expect(activeClaude(tempDir)).toContain("/installs/install.");
    expect(fs.existsSync(globalEntry)).toBe(true);
  });

  it("updates only the agent it was asked for", () => {
    const { binDir, npmLogPath, run } = claudeFixture();
    createFakeClaudeNpm(binDir, npmLogPath);
    const result = run("--ensure-only", "--only=codex");
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("claude");
    expect(result.stdout).not.toContain("Checking agent tool environment");
  });

  it("checks installed adapters without registry access in install-missing mode", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    tempDirs.push(tempDir);
    const binDir = path.join(tempDir, "bin");
    fs.mkdirSync(binDir);
    createFakeBin("codex-acp", binDir);
    createFakeBin("claude-agent-acp", binDir);
    const npmLogPath = path.join(tempDir, "npm.log");
    createFakeBin("npm", binDir, `#!/bin/sh
 echo "$@" >> "${npmLogPath}"
 exit 17
`);
    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--install-missing"], {
      env: { ...process.env, HOME: tempDir, CARGO_HOME: path.join(tempDir, ".cargo"), PATH: `${binDir}:/usr/bin:/bin` },
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(fs.existsSync(npmLogPath)).toBe(false);
  });

  it("fails installation when a missing Claude adapter cannot be installed", () => {
    const { binDir, run } = claudeFixture();
    createFakeBin("npm", binDir, "#!/bin/sh\nexit 17\n");
    const result = run("--install-missing");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("the npm registry did not answer");
    expect(result.stdout).not.toContain("Done.");
  });

  it("rejects a successful package command that leaves the Claude executable missing", () => {
    const { tempDir, binDir, npmLogPath, run } = claudeFixture();
    createFakeClaudeNpm(binDir, npmLogPath, { extra: '[ "$1" = install ] && exit 0' });
    const result = run("--install-missing");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("incomplete Claude ACP installation");
    expect(fs.existsSync(path.join(tempDir, ".local", "share", "omniharness", "claude-acp", "active-install"))).toBe(false);
    expect(result.stdout).not.toContain("Done.");
  });

  it.each([0, 17, 18])("keeps the active Codex install usable while preparing an update (exit %s)", (installExit) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    tempDirs.push(tempDir);
    const binDir = path.join(tempDir, "bin");
    const npmRoot = path.join(tempDir, "managed");
    const managedBinDir = path.join(tempDir, "launchers");
    const adapter = "node_modules/@agentclientprotocol/codex-acp/dist/index.js";
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(managedBinDir);
    fs.mkdirSync(path.dirname(path.join(npmRoot, adapter)), { recursive: true });
    fs.writeFileSync(path.join(npmRoot, adapter), 'console.log("old-adapter");');
    fs.copyFileSync("scripts/codex-acp-launcher.sh", path.join(managedBinDir, "codex-acp"));
    fs.chmodSync(path.join(managedBinDir, "codex-acp"), 0o755);
    createFakeBin("claude-agent-acp", binDir);
    const duringPath = path.join(tempDir, "during.txt");
    createFakeBin("npm", binDir, `#!/bin/sh
if [ "$1" != install ]; then exit 0; fi
mkdir -p "$3/node_modules/@agentclientprotocol/codex-acp/dist" "$3/node_modules/.bin"
printf 'console.log("new-adapter");' > "$3/${adapter}"
codex-acp > "${duringPath}"
if [ "${installExit}" != 18 ]; then
  printf '#!/bin/sh\\nexit 0\\n' > "$3/node_modules/.bin/codex"
  chmod +x "$3/node_modules/.bin/codex"
fi
exit ${installExit === 18 ? 0 : installExit}
`);
    const env = { ...process.env, HOME: tempDir, CARGO_HOME: path.join(tempDir, ".cargo"),
      PATH: `${managedBinDir}:${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      OMNIHARNESS_CODEX_ACP_NPM_ROOT: npmRoot, OMNIHARNESS_CODEX_ACP_INSTALL_DIR: managedBinDir,
      OMNIHARNESS_AGENT_UPDATE_STRICT: "1" };
    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only", "--codex-acp=npm"], { env, encoding: "utf8" });
    expect(fs.readFileSync(duringPath, "utf8").trim()).toBe("old-adapter");
    expect(result.status).toBe(installExit === 0 ? 0 : 1);
    const launched = spawnSync(path.join(managedBinDir, "codex-acp"), [], { env, encoding: "utf8" });
    expect(launched.status).toBe(0);
    expect(launched.stdout.trim()).toBe(installExit === 0 ? "new-adapter" : "old-adapter");
    expect(fs.readFileSync(path.join(npmRoot, adapter), "utf8")).toContain("old-adapter");
  });

  it("reports background installation failures instead of claiming success", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    tempDirs.push(tempDir);
    const binDir = path.join(tempDir, "bin");
    fs.mkdirSync(binDir);
    createFakeBin("npm", binDir, '#!/bin/sh\nexit 17\n');
    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only", "--codex-acp=npm"], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: tempDir, CARGO_HOME: path.join(tempDir, ".cargo"),
        PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`, OMNIHARNESS_AGENT_UPDATE_STRICT: "1" },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain("installed `@agentclientprotocol/codex-acp`");
  });

  it("reports Codex and Claude adapter installs in dry-run mode", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("claude", binDir);
    createFakeBin("gemini", binDir);
    createFakeBin("opencode", binDir);
    createFakeBin("agy", binDir);
    createFakeBin("npm", binDir);
    createFakeBin("cargo", binDir);
    createFakeBin("rustup", binDir, `#!/bin/sh
if [ "$1" = "toolchain" ] && [ "$2" = "list" ]; then
  echo "stable-aarch64-apple-darwin"
  exit 0
fi
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);
    createFakeBin("rg", binDir);
    createFakeBin("git", binDir);
    createFakeBin("node", binDir);
    createFakeBin("bash", binDir);
    createFakeBin("pnpm", binDir);
    createFakeBin("python3", binDir);
    createFakeBin("zsh", binDir);
    createFakeBin("jq", binDir);
    createFakeBin("gh", binDir);
    createFakeBin("uv", binDir);
    createFakeBin("fd", binDir);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--dry-run"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // Isolate HOME/CARGO_HOME so codex-acp detection cannot reach a real
        // ~/.cargo/bin or ~/.local/bin install on the host running the tests.
        HOME: tempDir,
        CARGO_HOME: path.join(tempDir, ".cargo"),
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("codex: detected");
    expect(result.stdout).toContain("would install the latest official `@agentclientprotocol/codex-acp` and `@openai/codex`");
    expect(result.stdout).toContain("claude: detected");
    expect(result.stdout).toContain("would install the latest `@agentclientprotocol/claude-agent-acp`");
    expect(result.stdout).not.toContain("gemini: detected");
    expect(result.stdout).not.toContain("gemini --experimental-acp");
    expect(result.stdout).toContain("opencode: detected");
    expect(result.stdout).toContain("native ACP support via `opencode acp`");
    expect(result.stdout).toContain("antigravity: detected");
    expect(result.stdout).toContain("native ACP support via `agy acp`");
    expect(result.stdout).toContain("Checking agent tool environment");
    expect(result.stdout).toContain("Structured ACP filesystem tools are provided by the runtime");
    expect(result.stdout).toContain("Codex workers also get native Codex argv0 shims");
    expect(result.stdout).toContain("Codex core tools are enabled through a runtime managed config");
    expect(result.stdout).toContain("rg: detected");
    expect(result.stdout).toContain("git: detected");
    expect(result.stdout).toContain("node: detected");
  });

  it("installs a prebuilt Codex ACP adapter and the Claude ACP adapter when their CLIs are present", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const npmLogPath = path.join(tempDir, "npm.log");
    const curlLogPath = path.join(tempDir, "curl.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("claude", binDir);
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
    // Only Codex's npm install fails, so it falls back to the prebuilt adapter.
    createFakeClaudeNpm(binDir, npmLogPath, { extra: 'case "$*" in *@openai/codex@latest*) exit 17 ;; esac' });
    createFakeBin("curl", binDir, `#!/bin/sh
echo "$@" >> "${curlLogPath}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    out="$1"
  fi
  shift
done
printf '#!/bin/sh\\nexit 0\\n' > "$out"
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(curlLogPath, "utf8")).toContain("codex-acp-darwin-arm64");
    expect(fs.existsSync(path.join(homeDir, ".local", "bin", "codex-acp"))).toBe(true);
    expect(result.stdout).toContain("installed prebuilt `codex-acp`");
    expect(result.stdout).toContain("installed `@agentclientprotocol/claude-agent-acp`");
    expect(result.stdout).toContain("codex: detected");
  });

  it("skips refreshing an existing Codex ACP adapter when --ensure-only is set", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const cargoLogPath = path.join(tempDir, "cargo.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("codex-acp", binDir);
    createFakeBin("claude", binDir);
    createFakeBin("claude-agent-acp", binDir);
    createFakeBin(
      "rustup",
      binDir,
      `#!/bin/sh
echo "$@" >> "${cargoLogPath}"
exit 0
`,
    );
    createFakeBin("cargo", binDir);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("`codex-acp` already installed");
    expect(result.stdout).not.toContain("refreshing from the OmniHarness fork");
    expect(result.stdout).toContain("`claude-agent-acp` already installed");
    expect(fs.existsSync(cargoLogPath)).toBe(false);
  });

  it("leaves an existing Codex ACP adapter untouched in auto mode", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const curlLogPath = path.join(tempDir, "curl.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("codex-acp", binDir);
    createFakeBin("curl", binDir, `#!/bin/sh
echo "$@" >> "${curlLogPath}"
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("`codex-acp` already installed");
    expect(result.stdout).toContain("leaving it as-is");
    expect(result.stdout).not.toContain("downloading prebuilt");
    expect(fs.existsSync(curlLogPath)).toBe(false);
  });

  it("migrates a managed legacy Codex ACP adapter to the rolling official install", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const managedBinDir = path.join(homeDir, ".local", "bin");
    const npmLogPath = path.join(tempDir, "npm.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(managedBinDir, { recursive: true });

    createFakeBin("codex", binDir);
    writeExecutable(path.join(managedBinDir, "codex-acp"), "#!/bin/sh\necho stale-codex-acp\n");
    createFakeBin("npm", binDir, `#!/bin/sh
echo "$@" >> "${npmLogPath}"
if [ "$1" = install ]; then
  mkdir -p "$3/node_modules/@agentclientprotocol/codex-acp/dist" "$3/node_modules/@openai/codex" "$3/node_modules/.bin"
  echo 'console.log("adapter");' > "$3/node_modules/@agentclientprotocol/codex-acp/dist/index.js"
  echo '{"version":"1.1.7"}' > "$3/node_modules/@agentclientprotocol/codex-acp/package.json"
  echo '{"version":"0.146.0"}' > "$3/node_modules/@openai/codex/package.json"
  printf '#!/bin/sh\\nexit 0\\n' > "$3/node_modules/.bin/codex"
  chmod +x "$3/node_modules/.bin/codex"
fi
exit 0
`);
    createFakeBin("node", binDir);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        OMNIHARNESS_AGENT_UPDATE_STRICT: "1",
        PATH: `${managedBinDir}:${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("migrating the managed legacy `codex-acp` to the maintained official adapter");
    expect(fs.readFileSync(path.join(managedBinDir, "codex-acp"), "utf8")).toContain("@agentclientprotocol/codex-acp/dist/index.js");
    expect(fs.readFileSync(npmLogPath, "utf8")).toContain("install --prefix");
    expect(fs.readFileSync(npmLogPath, "utf8")).toContain("@openai/codex@latest");
  });

  it("rolls both the official adapter and Codex CLI forward when either package changes", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const managedBinDir = path.join(homeDir, ".local", "bin");
    const npmRoot = path.join(homeDir, ".local", "share", "omniharness", "codex-acp");
    const npmLogPath = path.join(tempDir, "npm.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(managedBinDir, { recursive: true });
    fs.mkdirSync(path.join(npmRoot, "node_modules", "@agentclientprotocol", "codex-acp"), { recursive: true });
    fs.mkdirSync(path.join(npmRoot, "node_modules", "@openai", "codex"), { recursive: true });

    createFakeBin("codex", binDir);
    writeExecutable(path.join(managedBinDir, "codex-acp"), "#!/bin/sh\nexit 0\n");
    fs.writeFileSync(path.join(npmRoot, "node_modules", "@agentclientprotocol", "codex-acp", "package.json"), JSON.stringify({ version: "1.1.6" }));
    fs.writeFileSync(path.join(npmRoot, "node_modules", "@openai", "codex", "package.json"), JSON.stringify({ version: "0.145.0" }));
    createFakeBin("npm", binDir, `#!/bin/sh
echo "$@" >> "${npmLogPath}"
if [ "$1" = install ]; then
  mkdir -p "$3/node_modules/@agentclientprotocol/codex-acp/dist" "$3/node_modules/@openai/codex" "$3/node_modules/.bin"
  echo 'console.log("adapter");' > "$3/node_modules/@agentclientprotocol/codex-acp/dist/index.js"
  echo '{"version":"1.1.7"}' > "$3/node_modules/@agentclientprotocol/codex-acp/package.json"
  echo '{"version":"0.146.0"}' > "$3/node_modules/@openai/codex/package.json"
  printf '#!/bin/sh\\nexit 0\\n' > "$3/node_modules/.bin/codex"
  chmod +x "$3/node_modules/.bin/codex"
fi
if [ "$1" = "view" ]; then
  case "$2" in
    @agentclientprotocol/codex-acp) echo 1.1.7 ;;
    @openai/codex) echo 0.146.0 ;;
  esac
fi
exit 0
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        OMNIHARNESS_AGENT_UPDATE_STRICT: "1",
        PATH: `${managedBinDir}:${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(npmRoot, "active-install"))).toBe(true);
    const again = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      env: { ...process.env, HOME: homeDir, CARGO_HOME: path.join(homeDir, ".cargo"),
        PATH: `${managedBinDir}:${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin` }, encoding: "utf8",
    });
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("official `codex-acp` and Codex CLI are current");
    expect(result.stdout).toContain("managed `codex-acp` or Codex CLI is outdated; refreshing both");
    expect(fs.readFileSync(npmLogPath, "utf8")).toContain("@agentclientprotocol/codex-acp@latest @openai/codex@latest");
  });

  it("removes superseded Codex ACP releases but keeps the active and previous ones", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const managedBinDir = path.join(homeDir, ".local", "bin");
    const npmRoot = path.join(homeDir, ".local", "share", "omniharness", "codex-acp");
    const installsDir = path.join(npmRoot, "installs");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    createFakeBin("codex", binDir);
    fs.mkdirSync(managedBinDir, { recursive: true });
    writeExecutable(path.join(managedBinDir, "codex-acp"), "#!/bin/sh\nexit 0\n");
    for (const name of ["install.oldaaaa", "install.oldbbbb"]) {
      fs.mkdirSync(path.join(installsDir, name), { recursive: true });
    }
    const previousRoot = path.join(installsDir, "install.prevcccc");
    fs.mkdirSync(path.join(previousRoot, "node_modules", "@agentclientprotocol", "codex-acp"), { recursive: true });
    fs.mkdirSync(path.join(previousRoot, "node_modules", "@openai", "codex"), { recursive: true });
    fs.writeFileSync(path.join(previousRoot, "node_modules", "@agentclientprotocol", "codex-acp", "package.json"), JSON.stringify({ version: "1.1.6" }));
    fs.writeFileSync(path.join(previousRoot, "node_modules", "@openai", "codex", "package.json"), JSON.stringify({ version: "0.145.0" }));
    // Spelled with a trailing slash so pruning must not rely on exact path equality.
    fs.writeFileSync(path.join(npmRoot, "active-install"), `${previousRoot}/\n`);
    createFakeBin("npm", binDir, `#!/bin/sh
if [ "$1" = install ]; then
  mkdir -p "$3/node_modules/@agentclientprotocol/codex-acp/dist" "$3/node_modules/@openai/codex" "$3/node_modules/.bin"
  echo 'console.log("adapter");' > "$3/node_modules/@agentclientprotocol/codex-acp/dist/index.js"
  echo '{"version":"1.1.7"}' > "$3/node_modules/@agentclientprotocol/codex-acp/package.json"
  echo '{"version":"0.146.0"}' > "$3/node_modules/@openai/codex/package.json"
  printf '#!/bin/sh\\nexit 0\\n' > "$3/node_modules/.bin/codex"
  chmod +x "$3/node_modules/.bin/codex"
fi
if [ "$1" = "view" ]; then
  case "$2" in
    @agentclientprotocol/codex-acp) echo 1.1.7 ;;
    @openai/codex) echo 0.146.0 ;;
  esac
fi
exit 0
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        OMNIHARNESS_AGENT_UPDATE_STRICT: "1",
        PATH: `${managedBinDir}:${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status, result.stderr).toBe(0);
    const activeRoot = fs.readFileSync(path.join(npmRoot, "active-install"), "utf8").trim();
    const remaining = fs.readdirSync(installsDir).sort();
    expect(remaining).toEqual([path.basename(activeRoot), "install.prevcccc"].sort());
    expect(result.stdout).toContain("removed superseded Codex ACP release");
  });

  it("reinstalls an existing Codex ACP adapter when binary mode is explicit", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const curlLogPath = path.join(tempDir, "curl.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("codex-acp", binDir);
    createFakeBin("curl", binDir, `#!/bin/sh
echo "$@" >> "${curlLogPath}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    out="$1"
  fi
  shift
done
printf '#!/bin/sh\\nexit 0\\n' > "$out"
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--codex-acp=binary"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("`codex-acp` already installed; reinstalling from the prebuilt release");
    expect(fs.readFileSync(curlLogPath, "utf8")).toContain("codex-acp-darwin-arm64");
  });

  it("detects a source-built codex-acp outside PATH and does not download", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const cargoBinDir = path.join(homeDir, ".cargo", "bin");
    const curlLogPath = path.join(tempDir, "curl.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(cargoBinDir, { recursive: true });

    createFakeBin("codex", binDir);
    // The source build lives only in ~/.cargo/bin, which is NOT on PATH — the
    // same situation as the restart controller's minimal PATH.
    createFakeBin("codex-acp", cargoBinDir);
    createFakeBin("curl", binDir, `#!/bin/sh
echo "$@" >> "${curlLogPath}"
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        CARGO_HOME: path.join(homeDir, ".cargo"),
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("`codex-acp` already installed");
    expect(result.stdout).toContain(path.join(cargoBinDir, "codex-acp"));
    expect(fs.existsSync(curlLogPath)).toBe(false);
  });

  it("can install Codex ACP from Cargo when Cargo mode is explicit", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const cargoLogPath = path.join(tempDir, "cargo.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);

    createFakeBin("codex", binDir);
    createFakeBin(
      "rustup",
      binDir,
      `#!/bin/sh
echo "$@" >> "${cargoLogPath}"
exit 0
`,
    );
    createFakeBin("cargo", binDir);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Darwin"
elif [ "$1" = "-m" ]; then
  echo "arm64"
else
  echo "Darwin"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--codex-acp=cargo"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(cargoLogPath, "utf8")).toContain("run stable-aarch64-apple-darwin cargo install --locked --git https://github.com/danduma/codex-acp.git --branch main codex-acp");
    expect(result.stdout).toContain("installed `codex-acp`");
  });

  it("installs a Docker-backed Codex ACP wrapper without requiring host Rust", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const dockerLogPath = path.join(tempDir, "docker.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("docker", binDir, `#!/bin/sh
echo "$@" >> "${dockerLogPath}"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  exit 1
fi
exit 0
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--codex-acp=docker"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    const wrapperPath = path.join(homeDir, ".local", "bin", "codex-acp");

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("installed Docker-backed `codex-acp` wrapper");
    const dockerLog = fs.readFileSync(dockerLogPath, "utf8");
    expect(dockerLog).toContain("build -t omniharness/codex-acp:local");
    expect(dockerLog).toContain("docker/codex-acp/Dockerfile");
    expect(fs.existsSync(wrapperPath)).toBe(true);
    const wrapper = fs.readFileSync(wrapperPath, "utf8");
    expect(wrapper).toContain("args=(run --rm -i)");
    expect(wrapper).toContain('exec "$DOCKER_BIN"');
    expect(wrapper).toContain("omniharness/codex-acp:local");
    expect(wrapper).toContain("CODEX_HOME");
  });

  it("uses the prebuilt Codex ACP installer in auto mode when Rust is missing", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("docker", binDir);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "Linux"
elif [ "$1" = "-m" ]; then
  echo "x86_64"
else
  echo "Linux"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--dry-run"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("would install prebuilt `codex-acp` from `https://github.com/danduma/omniharness/releases/download/codex-acp-latest/codex-acp-linux-x64`");
    expect(result.stdout).not.toContain("cargo install --locked");
  });

  it("installs the Windows prebuilt Codex ACP adapter as an exe under Git Bash", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const installDir = path.join(tempDir, "install");
    const curlLogPath = path.join(tempDir, "curl.log");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(installDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("curl", binDir, `#!/bin/sh
echo "$@" >> "${curlLogPath}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    shift
    out="$1"
  fi
  shift
done
printf 'fake windows exe\\n' > "$out"
exit 0
`);
    createFakeBin("uname", binDir, `#!/bin/sh
if [ "$1" = "-s" ]; then
  echo "MINGW64_NT-10.0"
elif [ "$1" = "-m" ]; then
  echo "x86_64"
else
  echo "MINGW64_NT-10.0"
fi
`);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--codex-acp=binary"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OMNIHARNESS_CODEX_ACP_INSTALL_DIR: installDir,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(fs.readFileSync(curlLogPath, "utf8")).toContain("codex-acp-windows-x64.exe");
    expect(fs.existsSync(path.join(installDir, "codex-acp.exe"))).toBe(true);
    expect(result.stdout).toContain("downloading prebuilt `codex-acp` for windows-x64");
    expect(result.stdout).toContain("installed prebuilt `codex-acp`");
  });

  it("refreshes the Docker-backed wrapper in ensure-only mode when Docker mode is explicit", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    fs.mkdirSync(homeDir, { recursive: true });

    createFakeBin("codex", binDir);
    createFakeBin("codex-acp", binDir);
    createFakeBin("docker", binDir);

    const result = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--ensure-only", "--dry-run", "--codex-acp=docker"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        HOME: homeDir,
        PATH: `${binDir}:/usr/bin:/bin`,
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("refreshing Docker-backed `codex-acp` wrapper");
    expect(result.stdout).toContain("would install Docker-backed `codex-acp` wrapper");
  });

  it("starts Colima when no Docker daemon is running, in the installer and the wrapper", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-acp-"));
    const binDir = path.join(tempDir, "bin");
    const homeDir = path.join(tempDir, "home");
    const daemon = path.join(tempDir, "daemon-running");
    tempDirs.push(tempDir);
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    createFakeBin("claude-agent-acp", binDir);
    createFakeBin("codex", binDir);
    createFakeBin("docker", binDir, `#!/bin/sh\n[ "$1" != info ] || [ -f "${daemon}" ]\n`);
    createFakeBin("colima", binDir, `#!/bin/sh\necho "colima $1"\ntouch "${daemon}"\n`);
    const env = { ...process.env, HOME: homeDir, PATH: `${binDir}:/usr/bin:/bin`, OMNIHARNESS_DOCKER_BIN: "" };

    const install = spawnSync("/bin/bash", ["scripts/install-agent-acp.sh", "--only=codex", "--codex-acp=docker"], {
      cwd: process.cwd(),
      env,
      encoding: "utf8",
    });
    expect(install.status, install.stderr).toBe(0);
    expect(install.stdout).toContain("starting Colima");

    fs.rmSync(daemon);
    const wrapper = spawnSync(path.join(homeDir, ".local/bin/codex-acp"), [], { cwd: tempDir, env, encoding: "utf8" });
    expect(wrapper.status, wrapper.stderr).toBe(0);
    // stdout belongs to the ACP protocol.
    expect(wrapper.stdout).toBe("");
    expect(wrapper.stderr).toContain("colima start");
  });
});
