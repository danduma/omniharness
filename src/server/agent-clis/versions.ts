import { execFile } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import {
  CLI_SELF_UPDATE_OFF,
  activeManagedInstall,
  isManagedInstallPath,
  resolveCommand,
  withManagedPath,
  type EnvLike,
} from "@/server/agent-runtime/tool-env";
import type { AgentCliId } from "@/shared/agent-clis";

const VERSION_TIMEOUT_MS = 15_000;
const REGISTRY_TIMEOUT_MS = 15_000;
const NPM_REGISTRY = "https://registry.npmjs.org";
// Where each vendor's own installer reads the newest release.
const ANTIGRAVITY_MANIFESTS = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const OPENCODE_LATEST = "https://opencode.ai/update/api/latest/cli/npm";

export type DetectedCli = {
  installed: boolean;
  version: string | null;
  /** The program an update applies to; null when it isn't installed. */
  path: string | null;
  /** OmniHarness's own adapter package, which can be behind while the CLI is current. */
  adapterVersion?: string | null;
  /** OmniHarness runs its own versioned copy, so it can replace it freely. */
  managed?: boolean;
};

export type LatestCli = { version: string; adapterVersion?: string | null };

export function parseVersion(output: string): string | null {
  return output.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0] ?? null;
}

/** Whether `latest` is a newer release than `installed`. Prereleases and unreadable versions are never offered. */
export function isNewerVersion(latest: string | null | undefined, installed: string | null | undefined): boolean {
  const read = (value: string | null | undefined) => value?.match(/^(\d+)\.(\d+)\.(\d+)(-.+)?$/);
  const next = read(latest);
  const current = read(installed);
  if (!next || !current || next[4]) return false;
  for (const part of [1, 2, 3]) {
    const difference = Number(next[part]) - Number(current[part]);
    if (difference !== 0) return difference > 0;
  }
  return Boolean(current[4]);
}

function readPackage(directory: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
  } catch {
    // Not installed there. The caller reports the CLI as missing.
    return null;
  }
}

function text(value: unknown) {
  return typeof value === "string" && value ? value : null;
}

async function programVersion(program: string, env: EnvLike): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(program, ["--version"], {
      env: { ...env, ...CLI_SELF_UPDATE_OFF } as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: VERSION_TIMEOUT_MS,
      windowsHide: true,
    }, (error, stdout, stderr) => resolve(error ? null : parseVersion(`${stdout}\n${stderr}`)));
  });
}

async function onPath(command: string, env: EnvLike): Promise<DetectedCli> {
  const program = resolveCommand(command, { env });
  return program
    ? { installed: true, version: await programVersion(program, env), path: program }
    : { installed: false, version: null, path: null };
}

async function terminalCopy(command: string, env: EnvLike): Promise<DetectedCli> {
  const program = resolveCommand(command, { env });
  // OmniHarness's own copies are last on this PATH, so finding one means the
  // user has no copy of their own.
  return program && !isManagedInstallPath(program, env)
    ? { installed: true, version: await programVersion(program, env), path: program }
    : { installed: false, version: null, path: null };
}

function managedCodex(env: EnvLike): DetectedCli {
  const adapter = resolveCommand("codex-acp", { env });
  const root = activeManagedInstall("codex", env);
  const codex = root && readPackage(path.join(root, "node_modules", "@openai", "codex"));
  if (!codex) return { installed: Boolean(adapter), version: null, path: adapter };
  return {
    installed: true,
    managed: true,
    version: text(codex.version),
    path: root,
    adapterVersion: text(readPackage(path.join(root, "node_modules", "@agentclientprotocol", "codex-acp"))?.version),
  };
}

function managedClaude(env: EnvLike): DetectedCli {
  const read = (modules: string, adapterDirectory: string) => {
    const adapter = readPackage(adapterDirectory);
    const sdk = readPackage(path.join(adapterDirectory, "node_modules", "@anthropic-ai", "claude-agent-sdk"))
      ?? readPackage(path.join(modules, "@anthropic-ai", "claude-agent-sdk"));
    return { version: text(sdk?.claudeCodeVersion), adapterVersion: text(adapter?.version) };
  };
  const root = activeManagedInstall("claude", env);
  if (root) {
    const modules = path.join(root, "node_modules");
    return { installed: true, managed: true, path: root, ...read(modules, path.join(modules, "@agentclientprotocol", "claude-agent-acp")) };
  }
  const adapter = resolveCommand("claude-agent-acp", { env });
  if (!adapter) return { installed: false, version: null, path: null };
  try {
    // node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js
    const directory = path.dirname(path.dirname(realpathSync(adapter)));
    const npmCopy = directory.endsWith(path.join("node_modules", "@agentclientprotocol", "claude-agent-acp"));
    return npmCopy
      ? { installed: true, path: adapter, ...read(path.dirname(path.dirname(directory)), directory) }
      : { installed: true, version: null, path: adapter };
  } catch {
    // The link was replaced while we looked; it is still an install.
    return { installed: true, version: null, path: adapter };
  }
}

export async function detectCli(id: AgentCliId, baseEnv: EnvLike = process.env): Promise<DetectedCli> {
  const env = withManagedPath(baseEnv, undefined, { loginShellPathMode: "cached" });
  switch (id) {
    case "codex": return managedCodex(env);
    case "claude": return managedClaude(env);
    case "opencode": return onPath("opencode", env);
    case "antigravity": return onPath("agy", env);
    case "codex-terminal": return terminalCopy("codex", env);
    case "claude-terminal": return terminalCopy("claude", env);
  }
}

function antigravityPlatform() {
  const os = process.platform === "win32" ? "windows" : process.platform;
  return `${os}_${process.arch === "x64" ? "amd64" : process.arch}`;
}

async function fetchRelease(url: string): Promise<Record<string, unknown>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object") throw new Error(`${new URL(url).host} sent no release`);
  return body as Record<string, unknown>;
}

const npmLatest = (name: string) => fetchRelease(`${NPM_REGISTRY}/${name}/latest`);

/** The newest published version. Throws when the release server can't say. */
export async function latestCli(id: AgentCliId): Promise<LatestCli> {
  const release = async (): Promise<{ version: unknown; adapterVersion?: unknown }> => {
    switch (id) {
      case "codex": {
        const [cli, adapter] = await Promise.all([npmLatest("@openai/codex"), npmLatest("@agentclientprotocol/codex-acp")]);
        return { version: cli.version, adapterVersion: adapter.version };
      }
      case "claude": {
        const [sdk, adapter] = await Promise.all([npmLatest("@anthropic-ai/claude-agent-sdk"), npmLatest("@agentclientprotocol/claude-agent-acp")]);
        return { version: sdk.claudeCodeVersion, adapterVersion: adapter.version };
      }
      case "codex-terminal": return { version: (await npmLatest("@openai/codex")).version };
      case "claude-terminal": return { version: (await npmLatest("@anthropic-ai/claude-code")).version };
      case "antigravity": return { version: (await fetchRelease(`${ANTIGRAVITY_MANIFESTS}/${antigravityPlatform()}.json`)).version };
      case "opencode": return { version: (await fetchRelease(OPENCODE_LATEST)).version };
    }
  };
  const { version, adapterVersion } = await release();
  const parsed = typeof version === "string" ? parseVersion(version) : null;
  if (!parsed) throw new Error("The release server sent no version");
  return { version: parsed, adapterVersion: text(adapterVersion) };
}
