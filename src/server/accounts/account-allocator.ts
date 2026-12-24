import { randomUUID } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import {
  accountUsageSnapshots,
  accounts,
  recoveryIncidents,
  workerCredentialAllocations,
} from "@/server/db/schema";
import { emitNamedEvent } from "@/server/events/named-events";
import { RuntimeHttpError } from "@/server/agent-runtime/types";
import { importedApiKeyAccountId, runAccountInventoryMigration } from "@/server/accounts/migration";
import { findStrayApiKeys } from "@/server/accounts/stray-api-keys";
import { canAttemptAccountLaunch } from "@/server/accounts/account-launch-policy";

type AccountRow = typeof accounts.$inferSelect;
type AccountUsageSnapshotRow = typeof accountUsageSnapshots.$inferSelect;
type EnvLike = Record<string, string | undefined>;
const OPEN_QUOTA_INCIDENT_STATUSES = ["open", "waiting", "quota_waiting", "recovering", "needs_user"] as const;

export type AccountAllocationStrategy =
  | "manual"
  | "priority"
  | "round_robin"
  | "quota_balanced"
  | "subscription_then_api"
  | "wait_for_reset";

export type AccountAllocationInput = {
  workerType: string;
  runId?: string | null;
  workerId?: string | null;
  explicitAccountId?: string | null;
  strategy?: AccountAllocationStrategy | null;
  env?: EnvLike;
  now?: Date;
};

export type AccountAllocation = {
  account: AccountRow | null;
  strategy: AccountAllocationStrategy;
  explicit: boolean;
  reason: string;
  /** An API key account was passed over because the agent has a subscription. */
  apiKeyIgnored?: boolean;
};

function normalizeWorkerType(value: string) {
  return value.trim().toLowerCase();
}

export function normalizeAccountAllocationStrategy(value: string | null | undefined): AccountAllocationStrategy {
  switch (value) {
    case "manual":
    case "priority":
    case "round_robin":
    case "quota_balanced":
    case "subscription_then_api":
    case "wait_for_reset":
      return value;
    default:
      return "priority";
  }
}

function isUsable(account: AccountRow) {
  if (!canAttemptAccountLaunch(account)) return false;
  if (!account.enabled) return true;
  const status = account.status?.trim().toLowerCase();
  return !new Set([
    "quota_exhausted",
    "login_required",
    "disabled",
    "authenticating",
    "verifying",
    "auth_failed",
    "logging_out",
    "removing",
    "purging",
  ]).has(status ?? "");
}

function envKeyFromAuthRef(authRef: string) {
  const trimmed = authRef.trim();
  if (trimmed.startsWith("setting:")) return trimmed.slice("setting:".length).trim();
  return trimmed;
}

function hasAvailableAutomaticCredential(account: AccountRow, env: EnvLike | undefined) {
  if (account.authMode === "api_key" || account.authMode === "credential_command") {
    const envKey = envKeyFromAuthRef(account.authRef);
    return Boolean(envKey && env?.[envKey]?.trim());
  }
  // Pre-inventory API rows carry an env/setting key in `authRef` without
  // declaring `api_key` auth. They used to be treated as always usable, so an
  // API account whose key was never configured (or since removed) could still
  // win automatic allocation and hand the worker an empty credential — the
  // launch then dies upstream as a 502 instead of falling through to the next
  // account.
  if (account.authMode === "legacy_ref" && account.type === "api") {
    const envKey = envKeyFromAuthRef(account.authRef);
    return Boolean(envKey && env?.[envKey]?.trim());
  }
  return true;
}

/**
 * A key saved in Settings becomes an account by itself, and would win over the
 * subscription. Only pass it over while a subscription can take the work: once
 * that is out of quota, falling back to the key is the point of having it.
 */
function findIgnoredApiKeyAccounts(
  workerType: string,
  candidates: AccountRow[],
  blockedAccountIds: Set<string>,
  env: EnvLike | undefined,
) {
  const imported = candidates.filter((account) => account.authMode === "api_key"
    && account.priority <= 0
    && account.id === importedApiKeyAccountId(workerType, envKeyFromAuthRef(account.authRef))
    && isUsable(account)
    && hasAvailableAutomaticCredential(account, env));
  if (imported.length === 0) return [];

  const others = candidates.filter((account) => !imported.includes(account));
  if (others.some((account) => blockedAccountIds.has(account.id) || account.status?.trim().toLowerCase() === "quota_exhausted")) return [];
  const stray = findStrayApiKeys(workerType, { ...process.env, ...env }, {
    hasManagedSignIn: others.some((account) => account.authMode === "isolated_cli_home" && account.type === "subscription" && isUsable(account)),
  });
  if (!stray) return [];
  return imported
    .filter((account) => stray.keys.includes(envKeyFromAuthRef(account.authRef)))
    .map((account) => ({ account, signIn: stray.signIn }));
}

function parseIncidentDetails(details: string | null): Record<string, unknown> {
  if (!details) return {};
  try {
    const parsed: unknown = JSON.parse(details);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function incidentResumeAt(details: Record<string, unknown>) {
  const value = details.resumeAt;
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

async function quotaBlockedAccountIds(now: Date) {
  const rows = await db.select()
    .from(recoveryIncidents)
    .where(and(
      eq(recoveryIncidents.kind, "quota_exhausted"),
      inArray(recoveryIncidents.status, [...OPEN_QUOTA_INCIDENT_STATUSES]),
    ));
  const result = new Set<string>();
  for (const row of rows) {
    const details = parseIncidentDetails(row.details);
    const accountId = typeof details.accountId === "string" ? details.accountId.trim() : "";
    const resumeAt = incidentResumeAt(details);
    if (accountId && (!resumeAt || resumeAt.getTime() > now.getTime())) {
      result.add(accountId);
    }
  }
  return result;
}

function accountMatchesWorkerType(account: AccountRow, workerType: string) {
  return !account.cliType || normalizeWorkerType(account.cliType) === normalizeWorkerType(workerType);
}

function latestUsableCapacity(snapshot: AccountUsageSnapshotRow | undefined) {
  if (!snapshot) return Number.NEGATIVE_INFINITY;
  return snapshot.remainingTokens ?? Math.max(0, snapshot.usedTokens * -1);
}

function credentialSpecificity(account: AccountRow, env: EnvLike | undefined) {
  if (account.authMode === "api_key" || account.authMode === "credential_command") {
    return hasAvailableAutomaticCredential(account, env) ? 50 : 0;
  }
  if (account.authMode === "credential_profile") return 40;
  if (account.authMode === "isolated_cli_home") return 35;
  const envKey = envKeyFromAuthRef(account.authRef);
  if (envKey && env?.[envKey]?.trim()) return 30;
  if (account.authMode === "local_session") return 20;
  return 10;
}

function sortByAutomaticPriority(env: EnvLike | undefined) {
  return (a: AccountRow, b: AccountRow) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const byCredential = credentialSpecificity(b, env) - credentialSpecificity(a, env);
    if (byCredential !== 0) return byCredential;
    return a.createdAt.getTime() - b.createdAt.getTime();
  };
}

async function listCandidateAccounts(workerType: string) {
  const rows = await db.select().from(accounts);
  return rows.filter((account) => accountMatchesWorkerType(account, workerType));
}

async function countAllocationsByAccount(workerType: string) {
  const rows = await db
    .select()
    .from(workerCredentialAllocations)
    .where(eq(workerCredentialAllocations.workerType, workerType));
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.accountId, (counts.get(row.accountId) ?? 0) + 1);
  }
  return counts;
}

async function latestSnapshotsByAccount(workerType: string) {
  const rows = await db
    .select()
    .from(accountUsageSnapshots)
    .where(eq(accountUsageSnapshots.workerType, workerType));
  const latest = new Map<string, AccountUsageSnapshotRow>();
  for (const row of rows) {
    const current = latest.get(row.accountId);
    if (!current || row.updatedAt.getTime() > current.updatedAt.getTime()) {
      latest.set(row.accountId, row);
    }
  }
  return latest;
}

async function persistAllocation(input: AccountAllocationInput, allocation: AccountAllocation) {
  if (!allocation.account || !input.runId || !input.workerId) return;
  const now = input.now ?? new Date();
  const existing = await db.select()
    .from(workerCredentialAllocations)
    .where(eq(workerCredentialAllocations.workerId, input.workerId));
  if (existing.length > 0) {
    await db.update(workerCredentialAllocations).set({
      runId: input.runId,
      workerType: normalizeWorkerType(input.workerType),
      accountId: allocation.account.id,
      strategy: allocation.strategy,
      selectionReason: allocation.reason,
      explicit: allocation.explicit,
      updatedAt: now,
    }).where(eq(workerCredentialAllocations.workerId, input.workerId));
    const previousAccountId = existing[0]?.accountId;
    if (previousAccountId && previousAccountId !== allocation.account.id) {
      emitNamedEvent({
        kind: "account.switch_decision",
        runId: input.runId,
        workerId: input.workerId,
        workerType: normalizeWorkerType(input.workerType),
        fromAccountId: previousAccountId,
        toAccountId: allocation.account.id,
        strategy: allocation.strategy,
        reason: allocation.reason,
      });
    }
    return;
  }
  await db.insert(workerCredentialAllocations).values({
    id: randomUUID(),
    runId: input.runId,
    workerId: input.workerId,
    workerType: normalizeWorkerType(input.workerType),
    accountId: allocation.account.id,
    strategy: allocation.strategy,
    selectionReason: allocation.reason,
    explicit: allocation.explicit,
    createdAt: now,
    updatedAt: now,
  });
}

function emitSelection(input: AccountAllocationInput, allocation: AccountAllocation) {
  if (!allocation.account) return;
  emitNamedEvent({
    kind: "account.credential_selected",
    accountId: allocation.account.id,
    runId: input.runId ?? undefined,
    workerId: input.workerId ?? undefined,
    workerType: normalizeWorkerType(input.workerType),
    strategy: allocation.strategy,
    explicit: allocation.explicit,
    reason: allocation.reason,
  });
}

async function chooseAutomaticAccount(
  workerType: string,
  strategy: AccountAllocationStrategy,
  candidates: AccountRow[],
  env: EnvLike | undefined,
): Promise<{ account: AccountRow | null; reason: string }> {
  const usable = candidates.filter((account) => isUsable(account) && hasAvailableAutomaticCredential(account, env));
  if (usable.length === 0) return { account: null, reason: "no usable automatic account inventory row" };

  if (strategy === "subscription_then_api") {
    const subscription = usable.filter((account) => account.type === "subscription").sort(sortByAutomaticPriority(env))[0];
    if (subscription) return { account: subscription, reason: "selected highest-priority subscription account" };
    const api = usable.filter((account) => account.type === "api").sort(sortByAutomaticPriority(env))[0];
    return { account: api ?? null, reason: api ? "selected API account after subscription options were unavailable" : "no subscription or API account was usable" };
  }

  if (strategy === "round_robin") {
    const counts = await countAllocationsByAccount(normalizeWorkerType(workerType));
    const account = [...usable].sort((a, b) => {
      const byCount = (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0);
      return byCount || sortByAutomaticPriority(env)(a, b);
    })[0];
    return { account, reason: "selected least-used enabled account" };
  }

  if (strategy === "quota_balanced") {
    const snapshots = await latestSnapshotsByAccount(normalizeWorkerType(workerType));
    const account = [...usable].sort((a, b) => {
      const byRemaining = latestUsableCapacity(snapshots.get(b.id)) - latestUsableCapacity(snapshots.get(a.id));
      return byRemaining || sortByAutomaticPriority(env)(a, b);
    })[0];
    return { account, reason: "selected account with most remaining quota" };
  }

  const account = [...usable].sort(sortByAutomaticPriority(env))[0];
  return { account, reason: strategy === "wait_for_reset" ? "selected priority account for wait policy" : "selected highest-priority enabled account" };
}

async function requireExplicitAccount(args: {
  workerType: string;
  accountId: string;
  now: Date;
}) {
  const account = await db
    .select()
    .from(accounts)
    .where(eq(accounts.id, args.accountId))
    .get();
  if (!account) {
    throw new RuntimeHttpError(400, `Account "${args.accountId}" was not found.`);
  }
  if (!accountMatchesWorkerType(account, args.workerType)) {
    throw new RuntimeHttpError(400, `Account "${account.id}" cannot be used for ${args.workerType} workers.`);
  }
  if (!isUsable(account)) {
    throw new RuntimeHttpError(400, `Account "${account.id}" is not currently usable.`);
  }
  const blockedAccountIds = await quotaBlockedAccountIds(args.now);
  if (blockedAccountIds.has(account.id)) {
    throw new RuntimeHttpError(400, `Account "${account.id}" is quota blocked.`);
  }
  return account;
}

export async function validateExplicitWorkerAccount(input: {
  workerType: string;
  accountId: string;
  now?: Date;
}) {
  const workerType = normalizeWorkerType(input.workerType);
  const accountId = input.accountId.trim();
  await runAccountInventoryMigration();
  return requireExplicitAccount({
    workerType,
    accountId,
    now: input.now ?? new Date(),
  });
}

export async function allocateWorkerAccount(input: AccountAllocationInput): Promise<AccountAllocation> {
  const workerType = normalizeWorkerType(input.workerType);
  const strategy = normalizeAccountAllocationStrategy(input.strategy);
  await runAccountInventoryMigration();
  const candidates = await listCandidateAccounts(workerType);

  if (input.explicitAccountId?.trim()) {
    const account = await requireExplicitAccount({
      workerType,
      accountId: input.explicitAccountId.trim(),
      now: input.now ?? new Date(),
    });
    const allocation = {
      account,
      strategy: "manual" as const,
      explicit: true,
      reason: "explicit run account preference",
    };
    await persistAllocation(input, allocation);
    emitSelection(input, allocation);
    return allocation;
  }

  if (candidates.length === 0) {
    return {
      account: null,
      strategy,
      explicit: false,
      reason: "no account inventory exists for worker type",
    };
  }

  const blockedAccountIds = await quotaBlockedAccountIds(input.now ?? new Date());
  const ignored = findIgnoredApiKeyAccounts(workerType, candidates, blockedAccountIds, input.env);
  for (const { account: ignoredAccount, signIn } of ignored) {
    emitNamedEvent({
      kind: "account.api_key_ignored",
      accountId: ignoredAccount.id,
      workerType,
      keys: [envKeyFromAuthRef(ignoredAccount.authRef)],
      signIn,
    });
  }
  const ignoredIds = new Set(ignored.map((entry) => entry.account.id));
  const { account, reason } = await chooseAutomaticAccount(
    workerType,
    strategy,
    candidates.filter((candidate) => !blockedAccountIds.has(candidate.id) && !ignoredIds.has(candidate.id)),
    input.env,
  );
  if (!account) {
    return {
      account: null,
      strategy,
      explicit: false,
      reason,
      apiKeyIgnored: ignoredIds.size > 0,
    };
  }

  const allocation = {
    account,
    strategy,
    explicit: false,
    reason,
  };
  await persistAllocation(input, allocation);
  emitSelection(input, allocation);
  return allocation;
}
