import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolveCommand, withManagedPath, type EnvLike } from "@/server/agent-runtime/tool-env";
import type { AgentCliId } from "@/shared/agent-clis";
import type { DetectedCli } from "./versions";

export type CliCommand = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** Paths this replaces in place, so nothing may be running from them. */
  replaces?: string[];
};

// Everything an installer needs and nothing else the runner was started with:
// package scripts run arbitrary code, so no API key or token may reach them.
const INSTALLER_ENV = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TERM", "TMPDIR", "TEMP", "TMP", "NVM_DIR", "NVM_BIN",
  "USERPROFILE", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "OS", "APPDATA", "LOCALAPPDATA",
  "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMDATA",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
]);
const INSTALLER_ENV_PREFIXES = ["LC_", "XDG_", "HOMEBREW_", "OMNIHARNESS_CODEX_ACP_", "OMNIHARNESS_CLAUDE_ACP_"];
// A company registry or cache setting is needed; registry credentials are not in these.
const NPM_ENV = new Set(["NPM_CONFIG_REGISTRY", "NPM_CONFIG_CACHE", "NPM_CONFIG_USERCONFIG", "NPM_CONFIG_PREFIX"]);

export function installerEnv(source: EnvLike): NodeJS.ProcessEnv {
  const managed = withManagedPath(source, undefined, { loginShellPathMode: "cached" });
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(managed)) {
    const key = name.toUpperCase();
    if (typeof value === "string" && (INSTALLER_ENV.has(key) || NPM_ENV.has(key) || INSTALLER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix)))) {
      result[name] = value;
    }
  }
  return result as NodeJS.ProcessEnv;
}

function installerScript(root: string, agent: "codex" | "claude", mode: "update" | "install", platform: NodeJS.Platform): Pick<CliCommand, "command" | "args"> {
  if (platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File",
        path.win32.join(root, "scripts", "install-agent-acp.ps1"), "-EnsureOnly", "-Only", agent],
    };
  }
  return {
    command: "/bin/bash",
    args: [path.join(root, "scripts", "install-agent-acp.sh"), mode === "update" ? "--ensure-only" : "--install-missing", `--only=${agent}`],
  };
}

/**
 * How to update the user's own `codex`, following how it was installed so it
 * never leaves a second copy behind the first. `codex update` is only used for
 * the standalone install: elsewhere it can restart a background server that is
 * in the middle of work.
 */
function codexTerminalUpdate(program: string, env: NodeJS.ProcessEnv): CliCommand | null {
  let real: string;
  try {
    real = realpathSync(program);
  } catch {
    // It disappeared since it was detected; there is nothing to update.
    return null;
  }
  const parts = real.split(path.sep);
  if (parts.includes("Cellar") || parts.includes("Caskroom")) {
    const brew = resolveCommand("brew", { env });
    // Homebrew deletes the old version's folder after an upgrade.
    return brew ? { command: brew, args: ["upgrade", "codex"], env, replaces: [program, path.dirname(real)] } : null;
  }
  const marker = path.join("lib", "node_modules", "@openai", "codex") + path.sep;
  const index = real.indexOf(path.sep + marker);
  if (index > 0) {
    const prefix = real.slice(0, index);
    // Each Node version keeps its own global packages, so use the npm beside it.
    const own = path.join(prefix, "bin", "npm");
    const npm = existsSync(own) ? own : resolveCommand("npm", { env });
    return npm ? {
      command: npm,
      args: ["install", "--global", "--no-fund", "--no-audit", "@openai/codex@latest"],
      env: { ...env, npm_config_prefix: prefix },
      replaces: [program, path.join(prefix, marker)],
    } : null;
  }
  return real.includes(`${path.sep}packages${path.sep}standalone${path.sep}`)
    ? { command: program, args: ["update"], env }
    : null;
}

/** The command that updates an installed CLI, or null when only its own installer can. */
export function updateCommand(id: AgentCliId, detected: DetectedCli, options: {
  repositoryRoot: string;
  env?: EnvLike;
  platform?: NodeJS.Platform;
}): CliCommand | null {
  if (!detected.installed || !detected.path) return null;
  const env = installerEnv(options.env ?? process.env);
  switch (id) {
    case "codex":
    case "claude":
      return {
        ...installerScript(options.repositoryRoot, id, "update", options.platform ?? process.platform),
        env: { ...env, OMNIHARNESS_AGENT_UPDATE_STRICT: "1" },
      };
    case "opencode": return { command: detected.path, args: ["upgrade"], env };
    case "antigravity":
    case "claude-terminal": return { command: detected.path, args: ["update"], env };
    case "codex-terminal": return codexTerminalUpdate(detected.path, env);
  }
}

const VENDOR_INSTALLERS: Partial<Record<AgentCliId, { url: string; args: string[] }>> = {
  antigravity: { url: "https://antigravity.google/cli/install.sh", args: [] },
  opencode: { url: "https://opencode.ai/install", args: ["--no-modify-path"] },
};

export function canInstall(id: AgentCliId, platform: NodeJS.Platform = process.platform): boolean {
  return id === "codex" || id === "claude" || (platform !== "win32" && id in VENDOR_INSTALLERS);
}

/** The command that installs a missing CLI. Vendor installers verify the program they download. */
export async function installCommand(id: AgentCliId, options: {
  repositoryRoot: string;
  /** Private folder to keep a downloaded installer in while it runs. */
  downloadDirectory: string;
  writeFile: (file: string, contents: string) => void;
  env?: EnvLike;
  platform?: NodeJS.Platform;
}): Promise<CliCommand | null> {
  const platform = options.platform ?? process.platform;
  if (!canInstall(id, platform)) return null;
  const env = installerEnv(options.env ?? process.env);
  if (id === "codex" || id === "claude") {
    return { ...installerScript(options.repositoryRoot, id, "install", platform), env: { ...env, OMNIHARNESS_AGENT_UPDATE_STRICT: "1" } };
  }
  const installer = VENDOR_INSTALLERS[id]!;
  // Fetched whole before running, so a dropped connection can't run half a script.
  const response = await fetch(installer.url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok || !response.url.startsWith("https://")) throw new Error(`fetch failed: ${installer.url} answered ${response.status}`);
  const file = path.join(options.downloadDirectory, `install-${id}.sh`);
  options.writeFile(file, await response.text());
  return { command: "/bin/bash", args: [file, ...installer.args], env };
}
