import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { buildClaudeAuthChildEnv } from "@/server/accounts/claude-auth-contract";
import { stripAmbientCodexSessionEnv, withManagedPath } from "@/server/agent-runtime/tool-env";
import { VoiceError } from "./failure";

const REQUEST_TIMEOUT_MS = 20_000;

export type CodexNotification = { method: string; params: Record<string, unknown> };

/** The few parts of `codex app-server` that voice needs. */
export interface CodexClient {
  request(method: string, params: unknown): Promise<Record<string, unknown>>;
  onNotification(listener: (notification: CodexNotification) => void): void;
  /** Runs once, when Codex goes away for any reason other than `close()`. */
  onExit(listener: () => void): void;
  close(): void;
}

/** The computer's own Codex sign-in, without provider keys or a worker's overrides. */
function codexEnv() {
  const source = withManagedPath(stripAmbientCodexSessionEnv(process.env), undefined, { loginShellPathMode: "cached" });
  const env = buildClaudeAuthChildEnv(source, join(source.HOME || homedir(), ".claude"));
  delete env.CLAUDE_CONFIG_DIR;
  if (source.CODEX_HOME) env.CODEX_HOME = source.CODEX_HOME;
  return env;
}

export async function openCodexClient(): Promise<CodexClient> {
  const child = spawn("codex", ["app-server", "-c", "features.apps=false", "--listen", "stdio://"], {
    env: codexEnv(),
    stdio: ["pipe", "pipe", "ignore"],
  });
  const reader = createInterface({ input: child.stdout });
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const listeners = new Set<(notification: CodexNotification) => void>();
  const exitListeners = new Set<() => void>();
  let lastId = 0;
  let ended: VoiceError | null = null;
  let closing = false;

  const end = (error: VoiceError) => {
    if (ended) return;
    ended = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    reader.close();
    if (!closing) for (const listener of exitListeners) listener();
  };
  child.once("error", (error: NodeJS.ErrnoException) => end(new VoiceError(error.code === "ENOENT" ? "codex_missing" : "failed", error.message)));
  child.once("close", () => end(new VoiceError("failed", "Codex stopped.")));
  child.stdin.on("error", (error) => end(new VoiceError("failed", error.message)));
  const write = (message: unknown) => { if (!ended) child.stdin.write(`${JSON.stringify(message)}\n`); };

  reader.on("line", (line) => {
    let message: { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
    try {
      message = JSON.parse(line);
    } catch {
      // Codex prints the odd plain-text notice between messages.
      return;
    }
    if (message.method) {
      // Nothing here can approve or answer anything on the person's behalf.
      if (message.id !== undefined) write({ id: message.id, error: { code: -32601, message: "Not supported by voice." } });
      else for (const listener of listeners) listener({ method: message.method, params: message.params ?? {} });
      return;
    }
    const request = pending.get(message.id ?? -1);
    pending.delete(message.id ?? -1);
    if (message.error) request?.reject(new VoiceError("failed", message.error.message ?? "Codex refused the request."));
    else request?.resolve(message.result ?? {});
  });

  const client: CodexClient = {
    request(method, params) {
      if (ended) return Promise.reject(ended);
      const id = ++lastId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new VoiceError("failed", `Codex didn't answer ${method}.`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        write({ id, method, params });
      });
    },
    onNotification: (listener) => void listeners.add(listener),
    onExit: (listener) => void exitListeners.add(listener),
    close() {
      closing = true;
      child.kill();
    },
  };
  try {
    await client.request("initialize", { clientInfo: { name: "omniharness", version: "1" }, capabilities: { experimentalApi: true } });
    write({ method: "initialized" });
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

export type OpenCodexClient = typeof openCodexClient;
