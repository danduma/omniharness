import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import lockfile from "proper-lockfile";
import { canInstall, installCommand, updateCommand, type CliCommand } from "@/server/agent-clis/commands";
import { classifyFailure, lastLine } from "@/server/agent-clis/output";
import { detectCli, isNewerVersion, latestCli, type DetectedCli, type LatestCli } from "@/server/agent-clis/versions";
import { emitNamedEvent } from "@/server/events/named-events";
import {
  AGENT_CLI_IDS,
  type AgentCliFailure,
  type AgentCliId,
  type AgentCliInfo,
  type AgentCliResult,
  type AgentCliSnapshot,
} from "@/shared/agent-clis";
import type { SupportedWorkerType } from "@/shared/worker-types";

// Maintenance policy: check after listening, then every six hours.
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
// An update that found its CLI busy tries again once agents may be idle.
const BUSY_RETRY_MS = 10 * 60 * 1000;
// A CLI is a download of over 300 MB that starts again from nothing when cut
// short, so leave room for a slow connection.
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
const OUTPUT_TAIL_CHARS = 8_000;

const WORKER_TYPES: Record<AgentCliId, SupportedWorkerType> = {
  codex: "codex",
  claude: "claude",
  opencode: "opencode",
  antigravity: "antigravity",
  "codex-terminal": "codex",
  "claude-terminal": "claude",
};

type Operation = "install" | "update";

type CliState = {
  detected: DetectedCli;
  latest: LatestCli | null;
  activity: AgentCliInfo["activity"];
  waitingForIdle: boolean;
  lastResult: AgentCliResult | null;
  /** Newest version the CLI's own updater ran for and left alone; not offered again. */
  declinedVersion: string | null;
};

class CliOperationError extends Error {
  constructor(readonly failure: AgentCliFailure, message: string) {
    super(message);
  }
}

/** Whether a running program was started from one of these paths. Unknown counts as running. */
function isRunningFrom(paths: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("ps", ["-axww", "-o", "command="], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      resolve(error ? true : paths.some((candidate) => stdout.includes(candidate))));
  });
}

export type AgentUpdatesOptions = {
  repositoryRoot: string;
  /** The "update automatically" setting, read before each automatic update. */
  isAutoUpdateEnabled?: () => Promise<boolean>;
  /** Whether an agent of this type is in the middle of a turn. */
  isAgentBusy?: (workerType: SupportedWorkerType) => Promise<boolean>;
  /** A CLI OmniHarness runs changed version, so its models may have too. */
  onCliChanged?: (workerType: SupportedWorkerType) => void;
  stateRoot?: string;
  timeoutMs?: number;
  intervalMs?: number;
  busyRetryMs?: number;
  cliIds?: readonly AgentCliId[];
  detect?: (id: AgentCliId) => Promise<DetectedCli>;
  latest?: (id: AgentCliId) => Promise<LatestCli>;
  updateCommand?: (id: AgentCliId, detected: DetectedCli) => CliCommand | null;
  installCommand?: (id: AgentCliId) => Promise<CliCommand | null>;
};

/**
 * Keeps every agent CLI current. It looks up newer versions, installs them when
 * the setting allows, and runs the installs and updates people ask for. One
 * install runs at a time, across all runners of this OS user.
 */
export class AgentUpdatesManager {
  private readonly stateRoot: string;
  private readonly logPath: string;
  private readonly resultsPath: string;
  private readonly clis = new Map<AgentCliId, CliState>();
  private readonly unchecked = new Set<AgentCliId>();
  private interval: ReturnType<typeof setInterval> | null = null;
  private initial: ReturnType<typeof setImmediate> | null = null;
  private busyRetry: ReturnType<typeof setTimeout> | null = null;
  private activeCheck: Promise<void> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private child: ChildProcess | null = null;
  private killReason: "shutdown" | "timeout" | "lock_lost" | null = null;
  private checkedAt: string | null = null;
  private stopped = false;
  private started = false;

  constructor(private readonly options: AgentUpdatesOptions) {
    // All runners for this OS user share installed adapters and this lock.
    this.stateRoot = options.stateRoot ?? path.join(os.homedir(), ".omniharness", "agent-updates");
    this.logPath = path.join(this.stateRoot, "agent-updates.log");
    this.resultsPath = path.join(this.stateRoot, "results.json");
    const results = this.readResults();
    for (const id of options.cliIds ?? AGENT_CLI_IDS) {
      this.clis.set(id, {
        detected: { installed: false, version: null, path: null },
        latest: null,
        activity: "idle",
        waitingForIdle: false,
        lastResult: results[id] ?? null,
        declinedVersion: null,
      });
    }
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.initial = setImmediate(() => { this.initial = null; void this.check(); });
    this.interval = setInterval(() => void this.check(), this.options.intervalMs ?? CHECK_INTERVAL_MS);
    this.interval.unref();
  }

  async snapshot(): Promise<Omit<AgentCliSnapshot, "signIns">> {
    return {
      autoUpdate: await this.autoUpdateEnabled(),
      checking: this.activeCheck !== null,
      checkedAt: this.checkedAt,
      uncheckedIds: [...this.unchecked],
      clis: [...this.clis].map(([id, state]) => ({
        id,
        workerType: WORKER_TYPES[id],
        terminalCopy: id.endsWith("-terminal"),
        installed: state.detected.installed,
        version: state.detected.version,
        availableVersion: this.availableVersion(id, state),
        canInstall: canInstall(id),
        activity: state.activity,
        waitingForIdle: state.waitingForIdle,
        lastResult: state.lastResult,
      })),
    };
  }

  /** Look for newer versions, then install them if that is allowed. Callers share a check already under way. */
  check(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.activeCheck ??= this.runCheck().finally(() => { this.activeCheck = null; });
    return this.activeCheck;
  }

  /** Update these CLIs because someone asked. Ones with nothing to do or already queued are left alone. */
  async update(ids: AgentCliId[]): Promise<void> {
    await Promise.all(ids.map((id) => this.enqueue(id, "update", false)));
  }

  async install(id: AgentCliId): Promise<AgentCliResult | null> {
    await this.enqueue(id, "install", false);
    return this.clis.get(id)?.lastResult ?? null;
  }

  async isInstalled(id: AgentCliId): Promise<boolean> {
    return (await this.detect(id)).installed;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.initial) clearImmediate(this.initial);
    if (this.interval) clearInterval(this.interval);
    if (this.busyRetry) clearTimeout(this.busyRetry);
    this.initial = this.interval = this.busyRetry = null;
    this.killChild("shutdown");
    await this.activeCheck;
    await this.queue;
  }

  private async autoUpdateEnabled() {
    return this.options.isAutoUpdateEnabled ? this.options.isAutoUpdateEnabled() : true;
  }

  private async detect(id: AgentCliId): Promise<DetectedCli> {
    const detected = await (this.options.detect ?? detectCli)(id);
    const state = this.clis.get(id);
    if (state) state.detected = detected;
    return detected;
  }

  private buildUpdate(id: AgentCliId, detected: DetectedCli) {
    return this.options.updateCommand
      ? this.options.updateCommand(id, detected)
      : updateCommand(id, detected, { repositoryRoot: this.options.repositoryRoot });
  }

  private availableVersion(id: AgentCliId, state: CliState): string | null {
    const latest = state.latest?.version ?? null;
    if (!state.detected.installed || !isNewerVersion(latest, state.detected.version) || state.declinedVersion === latest) return null;
    return this.buildUpdate(id, state.detected) ? latest : null;
  }

  /** Whether OmniHarness's own copy needs work that has no new CLI version to show. */
  private needsUpkeep(id: AgentCliId, { detected, latest }: CliState): boolean {
    if ((id !== "codex" && id !== "claude") || !detected.installed || !latest) return false;
    return !detected.managed || Boolean(latest.adapterVersion && latest.adapterVersion !== detected.adapterVersion);
  }

  private async runCheck(): Promise<void> {
    try {
      const reached = await Promise.all([...this.clis].map(async ([id, state]) => {
        const detected = await this.detect(id);
        // Nothing to compare with, so don't ask a server about it.
        if (!detected.installed) return this.unchecked.delete(id) && false;
        try {
          state.latest = await (this.options.latest ?? latestCli)(id);
          this.unchecked.delete(id);
          return true;
        } catch (error) {
          this.unchecked.add(id);
          emitNamedEvent({ kind: "agent.update_check_failed", cli: id, reason: error instanceof Error ? error.message : String(error) });
          return false;
        }
      }));
      if (reached.some(Boolean)) this.checkedAt = new Date().toISOString();
      const available = [...this.clis].filter(([id, state]) => this.availableVersion(id, state)).map(([id]) => id);
      emitNamedEvent({ kind: "agent.update_checked", available, unchecked: [...this.unchecked] });
      if (!this.stopped && await this.autoUpdateEnabled()) this.installAutomatically();
    } catch (error) {
      // Reading the setting or a CLI failed. The next check starts afresh.
      const reason = error instanceof Error ? error.message : String(error);
      emitNamedEvent({ kind: "agent.update_state_failed", path: this.logPath, reason });
      emitNamedEvent({ kind: "error.surfaced", code: "agent.update_failed", surface: "log", path: this.logPath, message: reason });
    }
  }

  private installAutomatically() {
    for (const [id, state] of this.clis) {
      if (this.availableVersion(id, state) || this.needsUpkeep(id, state)) void this.enqueue(id, "update", true);
    }
  }

  private enqueue(id: AgentCliId, operation: Operation, automatic: boolean): Promise<void> {
    const state = this.clis.get(id);
    if (!state || this.stopped || state.activity !== "idle") return this.queue;
    state.activity = "queued";
    this.queue = this.queue.then(() => this.run(id, state, operation, automatic)).finally(() => { state.activity = "idle"; });
    return this.queue;
  }

  private async run(id: AgentCliId, state: CliState, operation: Operation, automatic: boolean): Promise<void> {
    if (this.stopped) {
      emitNamedEvent({ kind: "agent.update_cancelled", cli: id, path: this.logPath, reason: "shutdown" });
      return;
    }
    // The setting may have been turned off while this waited its turn.
    if (automatic && !await this.autoUpdateEnabled()) {
      state.waitingForIdle = false;
      return;
    }
    state.activity = operation === "install" ? "installing" : "updating";
    let previousVersion = state.detected.version;
    try {
      const before = await this.detect(id);
      previousVersion = before.version;
      if (operation === "install" && before.installed) {
        this.record(id, state, { outcome: "current", previousVersion, version: before.version, automatic });
        return;
      }
      await this.withLock(async () => {
        const command = operation === "install"
          ? await this.buildInstall(id)
          : this.buildUpdate(id, before);
        if (!command) throw new CliOperationError("unsupported", `${id} can't be ${operation === "install" ? "installed" : "updated"} by OmniHarness on this computer`);
        if (operation === "update" && await this.isInUse(id, command)) throw new CliOperationError("in_use", `${id} is being used`);
        state.waitingForIdle = false;
        await this.execute(id, command, operation, automatic);
      });
      const after = await this.detect(id);
      if (!after.installed) throw new CliOperationError("failed", `The installer finished but ${id} still isn't there`);
      const changed = operation === "install" || after.version !== previousVersion;
      state.declinedVersion = !changed && isNewerVersion(state.latest?.version, after.version) ? state.latest!.version : null;
      emitNamedEvent({ kind: "agent.update_completed", cli: id, operation, automatic, path: this.logPath, previousVersion, version: after.version });
      if (changed) {
        this.record(id, state, { outcome: operation === "install" ? "installed" : "updated", previousVersion, version: after.version, automatic });
        if (!id.endsWith("-terminal")) this.options.onCliChanged?.(WORKER_TYPES[id]);
      } else if (!automatic) {
        this.record(id, state, { outcome: "current", previousVersion, version: after.version, automatic });
      }
    } catch (error) {
      this.handleFailure(id, state, operation, automatic, previousVersion, error);
    }
  }

  private handleFailure(id: AgentCliId, state: CliState, operation: Operation, automatic: boolean, previousVersion: string | null, error: unknown) {
    if (this.killReason === "shutdown") {
      emitNamedEvent({ kind: "agent.update_cancelled", cli: id, path: this.logPath, reason: "shutdown" });
      return;
    }
    const reason = error instanceof Error ? error.message : String(error);
    const failure = error instanceof CliOperationError ? error.failure : classifyFailure(reason);
    if (automatic && (failure === "in_use" || failure === "locked")) {
      emitNamedEvent({ kind: "agent.update_skipped", cli: id, path: this.logPath, reason: failure === "in_use" ? "in_use" : "another_updater_running" });
      if (failure === "in_use") {
        state.waitingForIdle = true;
        this.retryWhenIdle();
      }
      return;
    }
    emitNamedEvent({ kind: "agent.update_failed", cli: id, operation, automatic, path: this.logPath, failure, reason });
    emitNamedEvent({ kind: "error.surfaced", code: "agent.update_failed", surface: automatic ? "log" : "banner", path: this.logPath, message: reason });
    this.record(id, state, { outcome: "failed", previousVersion, version: previousVersion, automatic, failure, detail: reason.slice(0, 400) });
  }

  private retryWhenIdle() {
    if (this.busyRetry || this.stopped) return;
    this.busyRetry = setTimeout(() => {
      this.busyRetry = null;
      for (const [id, state] of this.clis) {
        if (state.waitingForIdle) void this.enqueue(id, "update", true);
      }
    }, this.options.busyRetryMs ?? BUSY_RETRY_MS);
    this.busyRetry.unref();
  }

  private async buildInstall(id: AgentCliId): Promise<CliCommand | null> {
    if (this.options.installCommand) return this.options.installCommand(id);
    return installCommand(id, {
      repositoryRoot: this.options.repositoryRoot,
      downloadDirectory: this.stateRoot,
      writeFile: (file, contents) => fs.writeFileSync(file, contents, { mode: 0o600 }),
    });
  }

  private async isInUse(id: AgentCliId, command: CliCommand): Promise<boolean> {
    // OmniHarness's own Codex and Claude are versioned folders: running agents
    // keep theirs. Windows still replaces them in place.
    if ((id === "codex" || id === "claude") && process.platform !== "win32") return false;
    if (command.replaces) return isRunningFrom(command.replaces);
    // The user's own copies aren't what OmniHarness's agents run.
    if (id.endsWith("-terminal")) return false;
    return await this.options.isAgentBusy?.(WORKER_TYPES[id]) ?? false;
  }

  private async withLock(work: () => Promise<void>): Promise<void> {
    fs.mkdirSync(this.stateRoot, { recursive: true });
    let release: () => Promise<void>;
    try {
      release = await lockfile.lock(this.stateRoot, {
        realpath: false,
        lockfilePath: path.join(this.stateRoot, "agent-updates.lock"),
        retries: 0,
        onCompromised: () => this.killChild("lock_lost"),
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ELOCKED") {
        throw new CliOperationError("locked", "Another OmniHarness on this computer is updating agents");
      }
      throw error;
    }
    try {
      await work();
    } finally {
      // A compromised lock is already gone.
      if (this.killReason !== "lock_lost") await release();
    }
  }

  private async execute(id: AgentCliId, command: CliCommand, operation: Operation, automatic: boolean): Promise<void> {
    if (this.stopped) {
      this.killReason = "shutdown";
      throw new CliOperationError("failed", "OmniHarness is stopping");
    }
    this.killReason = null;
    let output = "";
    const log = fs.createWriteStream(this.logPath, { flags: "a", mode: 0o600 });
    // Losing the log must not lose the update; the failure is still reported.
    log.on("error", (error) => emitNamedEvent({ kind: "agent.update_state_failed", path: this.logPath, reason: error.message }));
    log.write(`\n[${new Date().toISOString()}] ${operation} ${id}${automatic ? " (automatic)" : ""}\n`);
    const child = spawn(command.command, command.args, {
      cwd: this.stateRoot,
      env: command.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    const collect = (chunk: Buffer) => {
      log.write(chunk);
      output = (output + chunk.toString("utf8")).slice(-OUTPUT_TAIL_CHARS);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timeout = setTimeout(() => this.killChild("timeout"), this.options.timeoutMs ?? INSTALL_TIMEOUT_MS);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("spawn", () => emitNamedEvent({ kind: "agent.update_started", cli: id, operation, automatic, path: this.logPath, pid: child.pid! }));
        child.once("close", (code, signal) => {
          if (this.killReason === "timeout") reject(new CliOperationError("timeout", "The installer timed out"));
          else if (this.killReason) reject(new CliOperationError("locked", "The installer was stopped"));
          else if (code === 0) resolve();
          else reject(new CliOperationError(classifyFailure(output), lastLine(output) || `The installer exited with ${signal ?? code}`));
        });
      });
    } finally {
      clearTimeout(timeout);
      this.child = null;
      log.end();
    }
  }

  private killChild(reason: NonNullable<AgentUpdatesManager["killReason"]>): void {
    const pid = this.child?.pid;
    this.killReason = reason;
    if (!pid) return;
    // The detached process group belongs exclusively to this installer; never
    // signal the runner, bridge, or agent worker process groups.
    if (process.platform === "win32") {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], (error) => {
        if (error && this.child) emitNamedEvent({ kind: "agent.update_state_failed", path: this.logPath, reason: error.message });
      });
      return;
    }
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        emitNamedEvent({ kind: "agent.update_state_failed", path: this.logPath, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private record(id: AgentCliId, state: CliState, result: Omit<AgentCliResult, "at">) {
    const previous = state.lastResult;
    // The same automatic failure every six hours is one piece of news, not four a day.
    const repeated = result.automatic && result.outcome === "failed" && previous?.outcome === "failed"
      && previous.failure === result.failure && previous.previousVersion === result.previousVersion;
    state.lastResult = { ...result, at: repeated ? previous.at : new Date().toISOString() };
    try {
      fs.mkdirSync(this.stateRoot, { recursive: true });
      const results = { ...this.readResults(), [id]: state.lastResult };
      const temporary = `${this.resultsPath}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(results), { mode: 0o600 });
      fs.renameSync(temporary, this.resultsPath);
    } catch (error) {
      emitNamedEvent({ kind: "agent.update_state_failed", path: this.resultsPath, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  private readResults(): Partial<Record<AgentCliId, AgentCliResult>> {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.resultsPath, "utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        emitNamedEvent({ kind: "agent.update_state_failed", path: this.resultsPath, reason: error instanceof Error ? error.message : String(error) });
      }
      return {};
    }
  }
}
