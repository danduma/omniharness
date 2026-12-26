import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalServerStatus } from "../../../src/runtime-api/electron";

/** Source folders the app owns inside its installed server. The rest of that folder is the user's data. */
const SOURCE_DIRECTORIES = ["apps", "public", "scripts", "shared", "src"];
const VERSION_FILE = ".app-source-version";
const PASSWORD_FILE = ".setup-password";
const ENVIRONMENT_MARKER = "__omniharness_environment__";
const LAUNCHER_PREFIX = "[omniharness] ";
const STOP_TIMEOUT_MS = 20_000;

type ServerRecord = { root: string; origin: string };
type Launch = { pid: number; logOffset: number };

export type LocalServerOptions = {
  /** The server source shipped with the app. */
  archivePath: string;
  /** Where OmniHarness keeps its per-user files, normally `~/.omniharness`. */
  stateDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isHealthy?: (origin: string) => Promise<boolean>;
  loadEnvironment?: () => Promise<NodeJS.ProcessEnv>;
};

function readJson(filePath: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return value && typeof value === "object" ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function readText(filePath: string) {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeout?: number } = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(command, args, {
      ...options,
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Process ids are reused, so check what the process is before trusting or stopping it. */
async function isRunning(pid: number, command: RegExp) {
  if (!isAlive(pid)) return false;
  try {
    return command.test(await run("ps", ["-ww", "-o", "command=", "-p", String(pid)]));
  } catch {
    return false;
  }
}

async function answersHealthCheck(origin: string) {
  try {
    const response = await fetch(`${origin}/api/healthz`, { signal: AbortSignal.timeout(2_000) });
    return response.ok && (await response.json() as { ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

/** An AppImage points library and program paths into itself, which breaks other programs. */
export function withoutAppImagePaths(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const mount = env.APPDIR;
  if (!mount) return env;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (["APPDIR", "APPIMAGE", "ARGV0", "OWD"].includes(name) || value === undefined) continue;
    if (!value.includes(mount)) {
      cleaned[name] = value;
      continue;
    }
    const kept = value.split(":").filter((part) => part && !part.startsWith(mount)).join(":");
    if (kept) cleaned[name] = kept;
  }
  return cleaned;
}

/**
 * Apps opened from the desktop miss what the user's shell sets up: the PATH that
 * finds Node and the agent CLIs, and any API keys. Ask the login shell for them.
 */
export async function loadShellEnvironment(base: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const env = withoutAppImagePaths(base);
  try {
    const output = await run(
      env.SHELL || "/bin/sh",
      ["-ilc", `printf '%s\\0' ${ENVIRONMENT_MARKER}; env -0; printf '%s\\0' ${ENVIRONMENT_MARKER}`],
      { env, timeout: 15_000 },
    );
    const body = output.split(`${ENVIRONMENT_MARKER}\0`)[1];
    const entries = (body ?? "").split("\0").flatMap((entry) => {
      const separator = entry.indexOf("=");
      return separator > 0 ? [[entry.slice(0, separator), entry.slice(separator + 1)]] : [];
    });
    if (entries.length > 0) return Object.fromEntries(entries) as NodeJS.ProcessEnv;
    console.error("[local-server] The login shell reported no environment.");
  } catch (error) {
    console.error("[local-server] Could not read the login shell environment:", error);
  }
  return {
    ...env,
    PATH: [
      env.PATH,
      path.join(os.homedir(), ".local/bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ].filter(Boolean).join(":"),
  };
}

/**
 * Installs and runs the ordinary OmniHarness server on this computer.
 *
 * The app ships the server's source and runs its `omniharness` launcher, the same
 * one people run from a terminal. The server is a separate process that keeps
 * running after the app closes, because agents and phones depend on it.
 */
export class LocalServer {
  private readonly archivePath: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly isHealthy: (origin: string) => Promise<boolean>;
  private readonly loadEnvironment: () => Promise<NodeJS.ProcessEnv>;
  private readonly recordPath: string;
  private readonly launchPath: string;
  private readonly logPath: string;
  private readonly managedRoot: string;
  private starting: Promise<void> | null = null;
  private error: string | null = null;

  constructor(options: LocalServerOptions) {
    const stateDir = options.stateDir ?? path.join(os.homedir(), ".omniharness");
    this.archivePath = options.archivePath;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.isHealthy = options.isHealthy ?? answersHealthCheck;
    this.loadEnvironment = options.loadEnvironment ?? (() => loadShellEnvironment(this.env));
    this.recordPath = path.join(stateDir, "server.json");
    this.launchPath = path.join(stateDir, "server-launch.json");
    this.logPath = path.join(stateDir, "server.log");
    this.managedRoot = path.join(stateDir, "server");
  }

  async status(): Promise<LocalServerStatus> {
    const { root, origin } = this.target();
    const status = {
      origin,
      needsPassword: this.needsPassword(root),
      canStop: false,
      detail: null,
    };
    if (await this.isHealthy(origin)) {
      // From here on a stopped server is not a launch that failed.
      fs.rmSync(this.launchPath, { force: true });
      return { ...status, state: "running", canStop: await this.serverPid(root) !== null };
    }
    if (this.platform !== "darwin" && this.platform !== "linux") {
      return { ...status, state: "unsupported" };
    }
    if (this.starting) {
      return { ...status, state: "starting" };
    }
    const launch = this.readLaunch();
    if (launch && await this.isLaunchRunning(launch.pid)) {
      return { ...status, state: "starting", canStop: true, detail: this.progressLine(launch) };
    }
    if (await this.serverPid(root) !== null) {
      return { ...status, state: "starting", canStop: true };
    }
    if (launch && !this.starting && this.readLaunch()?.pid === launch.pid) {
      // Whatever ended the launch, its plain-text password must not stay behind.
      fs.rmSync(path.join(root, PASSWORD_FILE), { force: true });
    }
    return {
      ...status,
      state: status.needsPassword ? "not-installed" : "stopped",
      // A finished launch that never became a healthy server is a failed one.
      // `stop` removes the launch, so stopping on purpose is not an error.
      detail: this.error ?? (launch ? this.failureLine(launch) : null),
    };
  }

  /** Returns once the launcher is running. Setting up can take minutes; `status` follows it. */
  async start(password?: string): Promise<LocalServerStatus> {
    const current = await this.status();
    if (["running", "starting", "unsupported"].includes(current.state)) return current;
    // A second request can arrive while the status above is being read.
    this.starting ??= this.launch(password)
      .then(() => {
        this.error = null;
      })
      .catch((error: unknown) => {
        console.error("[local-server] Could not start the server:", error);
        this.error = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        this.starting = null;
      });
    await this.starting;
    return this.status();
  }

  async stop(): Promise<LocalServerStatus> {
    await this.starting;
    const { root } = this.target();
    const server = await this.serverPid(root);
    const launch = this.readLaunch();
    const launcher = launch && await this.isLaunchRunning(launch.pid) ? launch.pid : null;
    if (server !== null) {
      process.kill(server, "SIGTERM");
    } else if (launcher !== null) {
      // Still installing: the launcher leads its own process group.
      process.kill(-launcher, "SIGTERM");
    }
    const waitingFor = [server, launcher].filter((pid): pid is number => pid !== null);
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (waitingFor.some(isAlive)) {
      if (Date.now() > deadline) throw new Error("The server did not stop.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    this.error = null;
    fs.rmSync(this.launchPath, { force: true });
    fs.rmSync(path.join(root, PASSWORD_FILE), { force: true });
    return this.status();
  }

  /** The server this computer last ran, or the one the app would install. */
  private target(): ServerRecord {
    const record = readJson(this.recordPath);
    if (
      typeof record?.root === "string"
      && typeof record.origin === "string"
      && fs.existsSync(path.join(record.root, "omniharness"))
    ) {
      // The server records its real path, which differs when the home folder is a link.
      const managed = fs.existsSync(this.managedRoot)
        && fs.realpathSync(record.root) === fs.realpathSync(this.managedRoot);
      return { root: managed ? this.managedRoot : record.root, origin: record.origin };
    }
    return {
      root: this.managedRoot,
      origin: `http://127.0.0.1:${this.env.OMNIHARNESS_RUNNER_PORT || "3050"}`,
    };
  }

  private needsPassword(root: string) {
    return root === this.managedRoot
      && !/^OMNIHARNESS_AUTH_PASSWORD(_HASH)?=\S/m.test(readText(path.join(root, ".env")));
  }

  private async launch(password?: string) {
    const { root } = this.target();
    const needsPassword = this.needsPassword(root);
    if (needsPassword && !password) throw new Error("A password is required.");
    if (root === this.managedRoot) await this.installSource();

    const passwordPath = path.join(root, PASSWORD_FILE);
    fs.rmSync(passwordPath, { force: true });
    if (needsPassword) fs.writeFileSync(passwordPath, password!, { mode: 0o600 });

    const env: NodeJS.ProcessEnv = {
      ...await this.loadEnvironment(),
      OMNIHARNESS_OPEN_BROWSER: "0",
      // Installing ripgrep can ask for an administrator password in a terminal nobody sees.
      OMNIHARNESS_SKIP_RECOMMENDED_TOOLS: "1",
      // Keeps nvm's installer from editing the user's shell profile.
      PROFILE: "/dev/null",
      pnpm_config_confirm_modules_purge: "false",
      ...(needsPassword ? { OMNIHARNESS_SETUP_PASSWORD_FILE: passwordPath } : {}),
    };
    const log = fs.openSync(this.logPath, "a", 0o600);
    try {
      const logOffset = fs.fstatSync(log).size;
      const child = spawn("/bin/bash", [path.join(root, "omniharness")], {
        cwd: root,
        env,
        detached: true,
        stdio: ["ignore", log, log],
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
      fs.writeFileSync(this.launchPath, JSON.stringify({ pid: child.pid!, logOffset } satisfies Launch));
    } finally {
      fs.closeSync(log);
    }
  }

  /** Unpacks the app's server source unless this exact version is already there. */
  private async installSource() {
    const version = createHash("sha256").update(fs.readFileSync(this.archivePath)).digest("hex");
    const versionPath = path.join(this.managedRoot, VERSION_FILE);
    if (readText(versionPath) === version) return;
    fs.mkdirSync(this.managedRoot, { recursive: true, mode: 0o700 });
    fs.rmSync(versionPath, { force: true });
    for (const directory of SOURCE_DIRECTORIES) {
      fs.rmSync(path.join(this.managedRoot, directory), { recursive: true, force: true });
    }
    await run("tar", ["-xzf", this.archivePath, "-C", this.managedRoot]);
    const envPath = path.join(this.managedRoot, ".env");
    if (!fs.existsSync(envPath)) {
      fs.writeFileSync(
        envPath,
        "# Only this computer can reach the server. Tailscale can share it with your phone.\nOMNIHARNESS_RUNNER_HOST=127.0.0.1\n",
        { mode: 0o600 },
      );
    }
    fs.writeFileSync(versionPath, version);
  }

  private readLaunch(): Launch | null {
    const launch = readJson(this.launchPath);
    return typeof launch?.pid === "number" && typeof launch.logOffset === "number"
      ? { pid: launch.pid, logOffset: launch.logOffset }
      : null;
  }

  /** The launcher replaces itself with `pnpm start` once everything is installed. */
  private isLaunchRunning(pid: number) {
    return isRunning(pid, /omniharness|pnpm|corepack/);
  }

  private async serverPid(root: string) {
    const pid = readJson(path.join(root, "runner.lock.json"))?.pid;
    return typeof pid === "number" && await isRunning(pid, /scripts\/runner\.ts/) ? pid : null;
  }

  /** What the launcher says it is doing, without the output of the tools it runs. */
  private progressLine(launch: Launch) {
    return this.logLines(launch)
      .findLast((line) => line.startsWith(LAUNCHER_PREFIX))
      ?.slice(LAUNCHER_PREFIX.length) ?? null;
  }

  /** The line that says what went wrong, which is rarely the last one. */
  private failureLine(launch: Launch) {
    const lines = this.logLines(launch).filter((line) => !/^at |ELIFECYCLE|^Node\.js v/.test(line));
    const line = lines.findLast((line) => /error|failed|requires|needs|could not|cannot/i.test(line))
      ?? lines.at(-1);
    return line?.replace(LAUNCHER_PREFIX, "") ?? null;
  }

  private logLines(launch: Launch) {
    const size = fs.statSync(this.logPath, { throwIfNoEntry: false })?.size ?? 0;
    const start = Math.max(launch.logOffset, size - 8_192);
    if (size <= start) return [];
    const buffer = Buffer.alloc(size - start);
    const log = fs.openSync(this.logPath, "r");
    try {
      fs.readSync(log, buffer, 0, buffer.length, start);
    } finally {
      fs.closeSync(log);
    }
    return buffer.toString("utf8")
      .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
      .split(/[\r\n]+/)
      .map((line) => line.trim().slice(0, 300))
      .filter(Boolean);
  }
}
