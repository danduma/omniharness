import { join } from "path";
import { homedir } from "os";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { accounts } from "@/server/db/schema";
import {
  applyCredentialProfileEnv,
  resolveCredentialProfile,
  type CredentialProfileResolution,
} from "@/server/agent-runtime/external-credentials";
import { RuntimeHttpError } from "@/server/agent-runtime/types";
import { resolveAccountCliHome, resolveClaudeConfigDir } from "@/server/accounts/cli-home";
import { claudeCredentialRoutingKeys } from "@/server/accounts/claude-auth-contract";
import { findStrayApiKeys } from "@/server/accounts/stray-api-keys";
import { canBypassDisabledAccountAfterAuthTimeout } from "@/server/accounts/account-launch-policy";
import { emitNamedEvent } from "@/server/events/named-events";

type EnvLike = Record<string, string | undefined>;
type AccountRow = typeof accounts.$inferSelect;

export type ResolvedAccountCredentials = {
  account: AccountRow | null;
  env: Record<string, string>;
  unset: string[];
  credentialProfile: CredentialProfileResolution;
  allowGlobalCredentialBridge: boolean;
};

function accountHome(account: AccountRow) {
  const cliType = account.cliType?.trim() || "unknown";
  return resolveAccountCliHome(cliType, account.id);
}

function isolatedHomeEnv(account: AccountRow): Record<string, string> {
  const root = accountHome(account);
  switch (account.cliType) {
    case "codex":
      return {
        CODEX_HOME: join(root, "home"),
        CODEX_SQLITE_HOME: join(root, "sqlite"),
      };
    case "claude":
      return { CLAUDE_CONFIG_DIR: resolveClaudeConfigDir(account.id) };
    case "opencode":
      return {
        OPENCODE_CONFIG_DIR: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
      };
    default:
      return {};
  }
}

function profileNameFromAuthRef(authRef: string) {
  const trimmed = authRef.trim();
  if (trimmed.startsWith("profile:")) return trimmed.slice("profile:".length);
  return trimmed;
}

function envKeyFromAuthRef(authRef: string) {
  const trimmed = authRef.trim();
  if (trimmed.startsWith("setting:")) return trimmed.slice("setting:".length).trim();
  return trimmed;
}

function emptyCredentialProfile(): CredentialProfileResolution {
  return { env: {}, unset: [], status: null };
}

function localSessionUnsetKeys(workerType: string) {
  if (workerType === "codex") return ["OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL"];
  if (workerType !== "claude") return [];
  return ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"];
}

function localSessionEnv(workerType: string, env: EnvLike): Record<string, string> {
  if (workerType !== "claude") return {};
  const home = env.HOME?.trim() || homedir();
  return { CLAUDE_CONFIG_DIR: join(home, ".claude") };
}

/** Keys to drop because the agent is signed in with a subscription. See `findStrayApiKeys`. */
function strayApiKeyUnset(
  input: { workerType: string; env: EnvLike; chosenEnv?: EnvLike },
  accountId: string | null,
  codexHome?: string,
) {
  const stray = findStrayApiKeys(input.workerType, input.env, { chosenEnv: input.chosenEnv, codexHome });
  if (!stray) return [];
  emitNamedEvent({
    kind: "account.api_key_ignored",
    accountId,
    workerType: input.workerType,
    keys: stray.keys,
    signIn: stray.signIn,
  });
  return stray.keys;
}

export async function resolveAccountCredentials(input: {
  workerType: string;
  cwd: string;
  env: EnvLike;
  /** The part of `env` that was set for this agent on purpose, in its own config. */
  chosenEnv?: EnvLike;
  accountId?: string | null;
  account?: AccountRow | null;
  configuredCredentialProfile?: string | null;
  requestedCredentialProfile?: string | null;
}): Promise<ResolvedAccountCredentials> {
  const account = input.account ?? (
    input.accountId
      ? await db.select().from(accounts).where(eq(accounts.id, input.accountId)).get()
      : null
  );

  if (!account) {
    const credentialProfile = await resolveCredentialProfile({
      type: input.workerType,
      cwd: input.cwd,
      env: input.env,
      requestedProfile: input.requestedCredentialProfile,
      configuredProfile: input.configuredCredentialProfile,
    });
    return {
      account: null,
      env: credentialProfile.env,
      // A credential profile decides the credentials itself, and may build on a key from the environment.
      unset: credentialProfile.status ? credentialProfile.unset : strayApiKeyUnset(input, null),
      credentialProfile,
      allowGlobalCredentialBridge: true,
    };
  }

  if (account.cliType && account.cliType !== input.workerType) {
    throw new RuntimeHttpError(400, `Account "${account.id}" cannot be used for ${input.workerType} workers.`);
  }

  const bypassAuthTimeout = canBypassDisabledAccountAfterAuthTimeout(account);
  if (!account.enabled && !bypassAuthTimeout) {
    throw new RuntimeHttpError(400, `Account "${account.id}" is disabled.`);
  }
  if (bypassAuthTimeout) {
    emitNamedEvent({
      kind: "account.auth_timeout_bypassed",
      accountId: account.id,
      workerType: input.workerType,
      reason: "status_probe_timeout",
    });
  }

  if (account.authMode === "isolated_cli_home") {
    const env = isolatedHomeEnv(account);
    return {
      account,
      env,
      unset: input.workerType === "claude"
        ? claudeCredentialRoutingKeys(input.env)
        : strayApiKeyUnset(input, account.id, env.CODEX_HOME),
      credentialProfile: emptyCredentialProfile(),
      allowGlobalCredentialBridge: false,
    };
  }

  if (account.authMode === "credential_profile") {
    const credentialProfile = await resolveCredentialProfile({
      type: input.workerType,
      cwd: input.cwd,
      env: input.env,
      requestedProfile: profileNameFromAuthRef(account.authRef),
      configuredProfile: null,
    });
    return {
      account,
      env: credentialProfile.env,
      unset: credentialProfile.unset,
      credentialProfile,
      allowGlobalCredentialBridge: false,
    };
  }

  if (account.authMode === "credential_command") {
    const commandKey = envKeyFromAuthRef(account.authRef);
    if (!commandKey || !input.env[commandKey]?.trim()) {
      throw new RuntimeHttpError(400, `Account "${account.id}" credential command is not configured.`);
    }
    const credentialProfile = await resolveCredentialProfile({
      type: input.workerType,
      cwd: input.cwd,
      env: input.env,
      requestedProfile: null,
      configuredProfile: null,
    });
    if (credentialProfile.status?.source !== "command") {
      throw new RuntimeHttpError(400, `Account "${account.id}" credential command did not return credentials.`);
    }
    return {
      account,
      env: credentialProfile.env,
      unset: credentialProfile.unset,
      credentialProfile,
      allowGlobalCredentialBridge: false,
    };
  }

  if (account.authMode === "api_key") {
    const envKey = envKeyFromAuthRef(account.authRef);
    const value = envKey ? input.env[envKey]?.trim() : "";
    if (!envKey || !value) {
      throw new RuntimeHttpError(400, `Account "${account.id}" API key setting is not configured.`);
    }
    return {
      account,
      env: { [envKey]: value },
      unset: [],
      credentialProfile: emptyCredentialProfile(),
      allowGlobalCredentialBridge: false,
    };
  }

  if (account.authMode === "local_session" || account.authMode === "legacy_ref") {
    const credentialProfile = emptyCredentialProfile();
    const legacyUnset = account.type === "subscription" ? strayApiKeyUnset(input, account.id) : [];
    return {
      account,
      env: account.authMode === "local_session" ? localSessionEnv(input.workerType, input.env) : credentialProfile.env,
      unset: account.authMode === "local_session" ? localSessionUnsetKeys(input.workerType) : legacyUnset,
      credentialProfile,
      allowGlobalCredentialBridge: account.authMode !== "local_session" || input.workerType === "codex",
    };
  }

  throw new RuntimeHttpError(400, `Account auth mode "${account.authMode}" is not supported yet.`);
}

export function applyAccountCredentialEnv<T extends EnvLike>(env: T, resolved: ResolvedAccountCredentials): T {
  for (const key of resolved.unset) {
    delete env[key];
  }
  Object.assign(env, resolved.env);
  applyCredentialProfileEnv(env, resolved.credentialProfile);
  return env;
}
