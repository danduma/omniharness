import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { promisify, stripVTControlCharacters } from "node:util";
import { join } from "node:path";
import { buildClaudeAuthChildEnv, CLAUDE_STATUS_ARGS } from "@/server/accounts/claude-auth-contract";
import { resolveAccountCliHome, resolveClaudeConfigDir } from "@/server/accounts/cli-home";
import { stripAmbientCodexSessionEnv, withManagedPath } from "@/server/agent-runtime/tool-env";
import { emitNamedEvent } from "@/server/events/named-events";
import type { QuotaWindow, SubscriptionProvider } from "@/shared/subscription-usage";
import { antigravityKeychainCredentialsExist } from "@/server/workers/availability";
import { desktopQuota } from "./antigravity-desktop";
import { antigravityWindows, claudeWindows, codexWindows, record, stringField } from "./windows";

const run = promisify(execFile);
const timeout = 12_000;
export class SubscriptionSignInRequired extends Error {}
export class AntigravityDesktopRequired extends Error {}
export type SubscriptionAccount = {
  id: string;
  provider: SubscriptionProvider;
  isolated: boolean;
  label: string | null;
};

function identity(email: unknown, scope: unknown) {
  const name = stringField(email)?.toLowerCase();
  const id = stringField(scope);
  return name && id ? createHash("sha256").update(JSON.stringify([name, id])).digest("hex") : null;
}

async function codex(env: NodeJS.ProcessEnv) {
  const child = spawn("codex", ["app-server", "--listen", "stdio://"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const reader = createInterface({ input: child.stdout });
  const send = (method: string, id?: number, params?: unknown) =>
    child.stdin.write(JSON.stringify({ method, id, params }) + "\n");
  let account: Record<string, unknown> = {};
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const limits = await new Promise<Record<string, unknown>>((resolve, reject) => {
      deadline = setTimeout(() => reject(new Error("Codex usage timeout")), timeout);
      child.once("error", reject);
      child.stdin.on("error", reject);
      child.once("close", () => reject(new Error("Codex usage closed")));
      reader.on("line", (line) => {
        try {
          const { id, result, error } = JSON.parse(line);
          if (error) return reject(new Error("Codex usage unavailable"));
          if (id === 1) {
            send("initialized");
            send("account/read", 2, { refreshToken: false });
          } else if (id === 2) {
            account = record(result.account);
            if (account.type !== "chatgpt") return reject(new SubscriptionSignInRequired());
            send("account/rateLimits/read", 3, {});
          } else if (id === 3) resolve(record(result));
        } catch (error) {
          reject(error);
        }
      });
      send("initialize", 1, { clientInfo: { name: "omniharness", version: "1" } });
    });
    return {
      identity: identity(account.email, limits.accountId),
      plan: stringField(account.planType),
      windows: codexWindows(limits),
    };
  } finally {
    clearTimeout(deadline);
    reader.close();
    child.stdin.end();
    child.kill();
  }
}

// Only submit after the CLI has offered the built-in /usage command. Never
// acknowledge trust, onboarding, permission or sign-in dialogs in a probe.
async function claudePanel(env: NodeJS.ProcessEnv) {
  const { spawn: openTerminal } = await import("node-pty");
  const terminal = openTerminal("claude", [
    "--safe-mode", "--strict-mcp-config", "--setting-sources", "user", "--tools", "",
  ], { env: { ...env, TZ: "UTC", DISABLE_AUTOUPDATER: "1" }, cols: 180, rows: 55 });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let settled: ReturnType<typeof setTimeout> | undefined;
  let input: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<QuotaWindow[]>((resolve, reject) => {
      let state: "prompt" | "menu" | "panel" = "prompt";
      let output = "";
      deadline = setTimeout(() => reject(new Error("Claude usage timeout")), timeout);
      terminal.onExit(() => reject(new Error("Claude usage closed")));
      terminal.onData((chunk) => {
        output = (output + chunk).slice(-100_000);
        const text = stripVTControlCharacters(output.replace(/\x1b\[\d*C/g, " ")).replace(/\s+/g, " ");
        if (state === "prompt" && text.includes("❯") && /\/effort|shift\s*\+\s*tab|for\s*shortcuts/i.test(text)) {
          state = "menu";
          output = "";
          input = setTimeout(() => terminal.write("/usage"), 250);
        } else if (state === "menu" && /\/usage\s*show\s*session\s*cost/i.test(text)) {
          state = "panel";
          output = "";
          terminal.write("\r");
        } else if (state === "panel" && /current\s*(session|week)/i.test(text)) {
          clearTimeout(settled);
          settled = setTimeout(() => {
            const windows = claudeWindows(text);
            if (windows.length) resolve(windows);
          }, 350);
        }
      });
    });
  } finally {
    clearTimeout(input);
    clearTimeout(deadline);
    clearTimeout(settled);
    terminal.kill();
  }
}

async function report(command: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  try {
    const { stdout } = await run(command, args, { env, timeout, maxBuffer: 512 * 1024, encoding: "utf8" });
    return record(JSON.parse(stdout));
  } catch (error) {
    const { stdout, stderr } = record(error);
    if (/please sign in|not logged in|"loggedIn"\s*:\s*false/i.test(String(stderr) + String(stdout))) {
      throw new SubscriptionSignInRequired();
    }
    throw error;
  }
}

export async function collectSubscription(account: SubscriptionAccount) {
  const source = withManagedPath(stripAmbientCodexSessionEnv(process.env), undefined, { loginShellPathMode: "cached" });
  // Allowlist environment variables. Never inherit provider API keys, custom
  // credential commands or a worker's authentication overrides.
  const localClaudeDir = join(source.HOME || homedir(), ".claude");
  const env = buildClaudeAuthChildEnv(source, localClaudeDir);
  delete env.CLAUDE_CONFIG_DIR;
  if (account.provider === "codex") {
    if (account.isolated) {
      const root = resolveAccountCliHome("codex", account.id);
      env.CODEX_HOME = join(root, "home");
      env.CODEX_SQLITE_HOME = join(root, "sqlite");
    } else if (source.CODEX_HOME) env.CODEX_HOME = source.CODEX_HOME;
    return codex(env);
  }
  if (account.provider === "claude") {
    const scoped = { ...env, CLAUDE_CONFIG_DIR: account.isolated ? resolveClaudeConfigDir(account.id) : localClaudeDir };
    const auth = await report("claude", CLAUDE_STATUS_ARGS, scoped);
    if (!auth.loggedIn || auth.authMethod !== "claude.ai") throw new SubscriptionSignInRequired();
    const key = identity(auth.email, auth.orgId);
    // An explicit ~/.claude config directory can open first-run onboarding
    // even on an already configured terminal. Use the default UI only if its
    // signed-in account matches the runner's local session.
    let panelEnv: NodeJS.ProcessEnv = scoped;
    if (!account.isolated && key) {
      const current = await report("claude", CLAUDE_STATUS_ARGS, env).catch((error: unknown) => {
        // The default CLI may be signed out independently of the verified session.
        emitNamedEvent({
          kind: "subscription.claude_default_check_failed", accountId: account.id,
          reason: error instanceof SubscriptionSignInRequired ? "signIn" : "unavailable",
        });
        return null;
      });
      if (current?.loggedIn && current.authMethod === "claude.ai" && identity(current.email, current.orgId) === key) {
        panelEnv = env;
      }
    }
    return {
      identity: key,
      plan: stringField(auth.subscriptionType),
      windows: await claudePanel(panelEnv),
    };
  }
  try {
    const data = await report("agy", ["usage", "--json"], { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    const usage = record(record(data.command).data ?? data.data ?? data);
    const windows = antigravityWindows(data);
    if (!windows.length) throw new Error("No Antigravity CLI quota windows");
    return { identity: identity(usage.email, usage.project_id), plan: stringField(usage.plan), windows };
  } catch (cliError) {
    // Background macOS runners can see only the system Keychain even when
    // the desktop user is signed in. Do not copy credentials or relabel the
    // desktop's anonymous quota summary with a CLI account identity.
    if (process.platform !== "darwin" || account.isolated) throw cliError;
    try {
      return { identity: null, plan: null, windows: await desktopQuota(env.HOME) };
    } catch (desktopError) {
      if (!(cliError instanceof SubscriptionSignInRequired)) throw desktopError;
      if (antigravityKeychainCredentialsExist(env.HOME)) throw new AntigravityDesktopRequired();
      throw cliError;
    }
  }
}
