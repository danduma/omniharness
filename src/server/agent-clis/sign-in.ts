import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { homedir } from "node:os";
import { resolveCodexCommand, resolveCommand, type EnvLike } from "@/server/agent-runtime/tool-env";
import { emitNamedEvent } from "@/server/events/named-events";
import type { AgentCliFailure, AgentCliId, AgentCliResult, AgentSignIn, AgentSignInType } from "@/shared/agent-clis";
import { classifyFailure, lastLine } from "./output";
import { installerEnv } from "./commands";

// Codex's one-time code lasts 15 minutes; give up when it does.
const SIGN_IN_TIMEOUT_MS = 15 * 60 * 1000;
const STATUS_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL_CHARS = 8_000;

// Followed by whitespace, so a URL cut in half by a chunk is never used.
const SIGN_IN_URL = /https:\/\/(?:auth\.openai\.com|accounts\.google\.com)\/\S+(?=\s)/;
const ONE_TIME_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b(?=\s)/;

export class AgentSignInError extends Error {}

type Flow = {
  view: AgentSignIn;
  child: ChildProcessWithoutNullStreams | null;
  closed: Promise<void> | null;
  finished: boolean;
};

export type AgentSignInOptions = {
  isInstalled: (id: AgentCliId) => Promise<boolean>;
  install: (id: AgentCliId) => Promise<AgentCliResult | null>;
  env?: () => EnvLike;
  resolveProgram?: (workerType: AgentSignInType, env: EnvLike) => string | null;
  timeoutMs?: number;
};

/**
 * What a sign-in may see. API keys are left out on purpose: with one set, the
 * CLIs report "signed in" without having a subscription login at all.
 */
function signInEnv(source: EnvLike): NodeJS.ProcessEnv {
  const env = installerEnv(source);
  for (const name of ["CODEX_HOME", "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "BROWSER"]) {
    if (source[name]) env[name] = source[name];
  }
  return env;
}

function resolveProgram(workerType: AgentSignInType, env: EnvLike) {
  return workerType === "codex" ? resolveCodexCommand({ env }) : resolveCommand("agy", { env });
}

/** `codex login` can end well without a login, so ask. Antigravity's status misses Keychain logins; its exit code is all there is. */
function confirmSignIn(workerType: AgentSignInType, program: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (workerType !== "codex") return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(program, ["login", "status"], { env, encoding: "utf8", timeout: STATUS_TIMEOUT_MS, windowsHide: true }, (error, stdout, stderr) => {
      const status = `${stdout}\n${stderr}`;
      resolve(!error && /\blogged\s*in\b/i.test(status) && !/\bnot\s+logged\s*in\b/i.test(status));
    });
  });
}

/**
 * Signs in to Codex and Antigravity from the interface: installs the CLI when
 * it is missing, runs its own login, and passes on the page to open and any
 * code. The CLI stores the login itself; codes and links are never logged.
 * Claude has its own service, because it supports several accounts.
 */
export class AgentSignInManager {
  private readonly flows = new Map<AgentSignInType, Flow>();
  private stopped = false;

  constructor(private readonly options: AgentSignInOptions) {}

  snapshot(): AgentSignIn[] {
    return [...this.flows.values()].map((flow) => ({ ...flow.view }));
  }

  /** Starts a sign-in, replacing one already under way for this agent. */
  start(workerType: AgentSignInType, method: "browser" | "code"): void {
    if (this.stopped) throw new AgentSignInError("OmniHarness is stopping");
    const previous = this.flows.get(workerType);
    if (previous) this.end(previous, { phase: "cancelled" });
    const flow: Flow = {
      view: { workerType, method: workerType === "codex" ? method : "code", phase: "starting", url: null, userCode: null, acceptsCode: false },
      child: null,
      closed: null,
      finished: false,
    };
    this.flows.set(workerType, flow);
    emitNamedEvent({ kind: "agent.sign_in_started", workerType, method: flow.view.method });
    void this.run(flow, previous?.closed ?? null).catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      this.fail(flow, classifyFailure(reason), reason);
    });
  }

  submitCode(workerType: AgentSignInType, code: string): void {
    const flow = this.flows.get(workerType);
    const value = code.trim();
    if (!flow?.child || flow.finished || !flow.view.acceptsCode) throw new AgentSignInError("There is no sign-in waiting for a code");
    // One line only: anything after a line break would answer the next prompt.
    if (!value || value.length > 4_096 || /[\u0000-\u001f]/.test(value)) throw new AgentSignInError("That is not a sign-in code");
    flow.view = { ...flow.view, acceptsCode: false };
    flow.child.stdin.write(`${value}\n`);
  }

  cancel(workerType: AgentSignInType): void {
    const flow = this.flows.get(workerType);
    if (flow) this.end(flow, { phase: "cancelled" });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const flows = [...this.flows.values()];
    for (const flow of flows) this.end(flow, { phase: "cancelled" });
    await Promise.all(flows.map((flow) => flow.closed));
  }

  private async run(flow: Flow, previousClosed: Promise<void> | null) {
    // Codex's browser login listens on a fixed port, so let the last one go first.
    await previousClosed;
    const { workerType, method } = flow.view;
    if (!await this.options.isInstalled(workerType)) {
      if (flow.finished) return;
      flow.view = { ...flow.view, phase: "installing" };
      const result = await this.options.install(workerType);
      if (!result || result.outcome === "failed") {
        this.fail(flow, result?.failure ?? "failed", result?.detail ?? "");
        return;
      }
    }
    if (flow.finished) return;
    flow.view = { ...flow.view, phase: "starting" };
    const env = signInEnv(this.options.env?.() ?? process.env);
    const program = (this.options.resolveProgram ?? resolveProgram)(workerType, env);
    if (!program) {
      this.fail(flow, "unsupported", `The ${workerType === "codex" ? "codex" : "agy"} program was not found`);
      return;
    }
    const args = workerType === "antigravity"
      ? ["login", "--no-browser"]
      : method === "code" ? ["login", "--device-auth"] : ["login"];
    const child = spawn(program, args, { cwd: homedir(), env, stdio: "pipe", windowsHide: true });
    flow.child = child;
    let output = "";
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").slice(-OUTPUT_TAIL_CHARS);
      if (!flow.finished) this.readOutput(flow, output);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    // The CLI can exit while a code is being sent; its exit is what matters.
    child.stdin.on("error", () => undefined);
    const timeout = setTimeout(() => this.fail(flow, "timeout", ""), this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    let markClosed = () => {};
    flow.closed = new Promise((resolve) => { markClosed = resolve; });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (flow.finished) return;
      if (code !== 0) {
        this.fail(flow, classifyFailure(output), withoutSecrets(lastLine(output)));
      } else if (await confirmSignIn(workerType, program, env)) {
        this.end(flow, { phase: "completed" });
      } else {
        this.fail(flow, "not_confirmed", "");
      }
    } finally {
      clearTimeout(timeout);
      markClosed();
    }
  }

  private readOutput(flow: Flow, output: string) {
    if (flow.view.phase === "waiting") return;
    const url = output.match(SIGN_IN_URL)?.[0] ?? null;
    if (!url) return;
    const needsUserCode = flow.view.workerType === "codex" && flow.view.method === "code";
    const userCode = needsUserCode ? output.match(ONE_TIME_CODE)?.[0] ?? null : null;
    if (needsUserCode && !userCode) return;
    flow.view = { ...flow.view, phase: "waiting", url, userCode, acceptsCode: flow.view.workerType === "antigravity" };
  }

  private fail(flow: Flow, failure: AgentCliFailure, detail: string) {
    this.end(flow, { phase: "failed", failure, ...(detail ? { detail: detail.slice(0, 400) } : {}) });
  }

  private end(flow: Flow, result: Pick<AgentSignIn, "phase" | "failure" | "detail">) {
    if (flow.finished) return;
    flow.finished = true;
    const { workerType } = flow.view;
    // The link and code are spent; don't keep them around.
    flow.view = { ...flow.view, url: null, userCode: null, acceptsCode: false, ...result };
    if (flow.child && flow.child.exitCode === null) flow.child.kill("SIGKILL");
    if (result.phase === "completed") emitNamedEvent({ kind: "agent.sign_in_completed", workerType });
    else if (result.phase === "cancelled") emitNamedEvent({ kind: "agent.sign_in_cancelled", workerType });
    else {
      const failure = result.failure ?? "failed";
      emitNamedEvent({ kind: "agent.sign_in_failed", workerType, failure });
      emitNamedEvent({
        kind: "error.surfaced", code: "agent.sign_in_failed", surface: "banner", workerType,
        message: `Signing in to ${workerType} failed: ${failure}`,
      });
    }
  }
}

function withoutSecrets(line: string) {
  return line.replace(/https?:\/\/\S+/g, "").replace(/\S{32,}/g, "…").trim();
}
