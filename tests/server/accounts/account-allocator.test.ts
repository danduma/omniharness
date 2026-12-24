import { randomUUID } from "crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import {
  accountUsageSnapshots,
  accounts,
  plans,
  recoveryIncidents,
  runs,
  workerCredentialAllocations,
  workers,
} from "@/server/db/schema";
import { allocateWorkerAccount } from "@/server/accounts/account-allocator";
import { importedApiKeyAccountId } from "@/server/accounts/migration";
import { refreshWorkerAllocatedAccountId } from "@/server/workers/allocated-account";

async function insertAccount(input: Partial<typeof accounts.$inferInsert> & { id?: string; cliType: string; priority?: number }) {
  const now = new Date("2026-06-29T13:00:00.000Z");
  const id = input.id ?? `account-${randomUUID()}`;
  await db.insert(accounts).values({
    id,
    cliType: input.cliType,
    provider: input.provider ?? "openai",
    type: input.type ?? "subscription",
    label: input.label ?? id,
    authMode: input.authMode ?? "local_session",
    authRef: input.authRef ?? "local-default",
    enabled: input.enabled ?? true,
    priority: input.priority ?? 0,
    status: input.status ?? "healthy",
    lifecycleOperationErrorCode: input.lifecycleOperationErrorCode ?? null,
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  });
  return id;
}

async function insertRunAndWorker(workerType = "codex") {
  const now = new Date("2026-06-29T13:05:00.000Z");
  const planId = randomUUID();
  const runId = randomUUID();
  const workerId = `worker-${randomUUID()}`;
  await db.insert(plans).values({
    id: planId,
    path: "vibes/test-account-allocator.md",
    status: "running",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(runs).values({
    id: runId,
    planId,
    preferredWorkerType: workerType,
    status: "running",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(workers).values({
    id: workerId,
    runId,
    type: workerType,
    status: "idle",
    cwd: process.cwd(),
    createdAt: now,
    updatedAt: now,
  });
  return { runId, workerId };
}

describe("account allocator", () => {
  it("selects a Claude system session when only its status probe timed out", async () => {
    const accountId = await insertAccount({
      cliType: "claude",
      provider: "anthropic",
      type: "subscription",
      authMode: "local_session",
      authRef: "local-session:claude",
      enabled: false,
      status: "login_required",
      lifecycleOperationErrorCode: "account.auth.timeout",
    });

    const allocation = await allocateWorkerAccount({
      workerType: "claude",
      strategy: "subscription_then_api",
    });

    expect(allocation.account?.id).toBe(accountId);
  });

  it.each(["authenticating", "verifying", "auth_failed", "logging_out", "removing", "purging"])(
    "never selects an enabled account in lifecycle status %s",
    async (status) => {
      await insertAccount({ id: `lifecycle-${status}`, cliType: "claude", enabled: true, status });

      const allocation = await allocateWorkerAccount({ workerType: "claude", strategy: "priority" });

      expect(allocation.account?.id).not.toBe(`lifecycle-${status}`);
    },
  );

  it("uses explicit account preferences and persists the worker allocation", async () => {
    const workerType = `codex-${randomUUID()}`;
    const accountId = await insertAccount({ cliType: workerType, priority: 1 });
    const { runId, workerId } = await insertRunAndWorker(workerType);

    const allocation = await allocateWorkerAccount({
      workerType,
      explicitAccountId: accountId,
      runId,
      workerId,
      strategy: "priority",
    });

    expect(allocation.account?.id).toBe(accountId);
    expect(allocation.explicit).toBe(true);
    expect(allocation.strategy).toBe("manual");

    const row = await db
      .select()
      .from(workerCredentialAllocations)
      .where(eq(workerCredentialAllocations.workerId, workerId))
      .get();
    expect(row).toMatchObject({
      accountId,
      workerType,
      explicit: true,
      strategy: "manual",
    });
  });

  it("replaces a worker's stale automatic allocation instead of appending a duplicate", async () => {
    const workerType = `claude-${randomUUID()}`;
    const staleAccountId = await insertAccount({
      cliType: workerType,
      priority: 10,
      enabled: true,
      status: "available",
    });
    const replacementAccountId = await insertAccount({
      cliType: workerType,
      priority: 1,
      enabled: true,
      status: "available",
    });
    const { runId, workerId } = await insertRunAndWorker(workerType);

    await allocateWorkerAccount({ workerType, runId, workerId, strategy: "subscription_then_api" });
    await db.update(accounts).set({ enabled: false, status: "login_required" })
      .where(eq(accounts.id, staleAccountId));

    const replacement = await refreshWorkerAllocatedAccountId({
      workerType,
      runId,
      workerId,
    });

    expect(replacement).toBe(replacementAccountId);
    const rows = await db.select().from(workerCredentialAllocations)
      .where(eq(workerCredentialAllocations.workerId, workerId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      accountId: replacementAccountId,
      explicit: false,
      strategy: "subscription_then_api",
    });
  });

  it("does not replace a stale allocation that was explicitly pinned", async () => {
    const workerType = `claude-${randomUUID()}`;
    const pinnedAccountId = await insertAccount({
      cliType: workerType,
      priority: 1,
      enabled: true,
      status: "available",
    });
    await insertAccount({
      cliType: workerType,
      priority: 10,
      enabled: true,
      status: "available",
    });
    const { runId, workerId } = await insertRunAndWorker(workerType);
    await allocateWorkerAccount({
      workerType,
      runId,
      workerId,
      explicitAccountId: pinnedAccountId,
    });
    await db.update(accounts).set({ enabled: false, status: "login_required" })
      .where(eq(accounts.id, pinnedAccountId));

    const allocation = await refreshWorkerAllocatedAccountId({ workerType, runId, workerId });

    expect(allocation).toBe(pinnedAccountId);
  });

  it("chooses the highest-priority usable account by default", async () => {
    const workerType = `codex-${randomUUID()}`;
    await insertAccount({ cliType: workerType, priority: 1, label: "low-priority" });
    const highPriority = await insertAccount({ cliType: workerType, priority: 10, label: "high-priority" });

    const allocation = await allocateWorkerAccount({ workerType });

    expect(allocation.account?.id).toBe(highPriority);
    expect(allocation.reason).toContain("highest-priority");
  });

  it("prefers configured credentials over stale legacy rows with equal priority", async () => {
    const workerType = `claude-${randomUUID()}`;
    await insertAccount({
      id: `test-account-${randomUUID()}`,
      cliType: workerType,
      provider: "anthropic",
      type: "subscription",
      label: "",
      authMode: "legacy_ref",
      authRef: "TOKEN",
      createdAt: new Date("2026-06-29T12:00:00.000Z"),
    });
    const apiAccountId = await insertAccount({
      id: `api-key-${randomUUID()}`,
      cliType: workerType,
      provider: "anthropic",
      type: "api",
      label: "claude API key",
      authMode: "api_key",
      authRef: "setting:ANTHROPIC_API_KEY",
      createdAt: new Date("2026-06-29T13:00:00.000Z"),
    });

    const allocation = await allocateWorkerAccount({
      workerType,
      env: { ANTHROPIC_API_KEY: "runtime-key" },
      strategy: "priority",
    });

    expect(allocation.account?.id).toBe(apiAccountId);
  });

  it("balances by the latest remaining quota snapshot", async () => {
    const workerType = `codex-${randomUUID()}`;
    const small = await insertAccount({ cliType: workerType, priority: 10, label: "small-quota" });
    const large = await insertAccount({ cliType: workerType, priority: 1, label: "large-quota" });
    const now = new Date("2026-06-29T13:10:00.000Z");

    await db.insert(accountUsageSnapshots).values([
      {
        id: randomUUID(),
        accountId: small,
        workerType,
        windowKey: "2026-06",
        usedTokens: 90,
        remainingTokens: 10,
        source: "test",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        accountId: large,
        workerType,
        windowKey: "2026-06",
        usedTokens: 10,
        remainingTokens: 90,
        source: "test",
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const allocation = await allocateWorkerAccount({ workerType, strategy: "quota_balanced" });

    expect(allocation.account?.id).toBe(large);
  });

  it("skips accounts with active quota incidents during automatic allocation", async () => {
    const workerType = `codex-${randomUUID()}`;
    const blocked = await insertAccount({ cliType: workerType, priority: 10, label: "blocked" });
    const fallback = await insertAccount({ cliType: workerType, priority: 1, label: "fallback" });
    const { runId } = await insertRunAndWorker(workerType);
    await db.insert(recoveryIncidents).values({
      id: randomUUID(),
      runId,
      workerId: null,
      queuedMessageId: null,
      kind: "quota_exhausted",
      status: "open",
      autoAttemptCount: 0,
      lastError: null,
      details: JSON.stringify({
        accountId: blocked,
        resumeAt: new Date("2026-06-29T14:00:00.000Z").toISOString(),
      }),
      detectedAt: new Date("2026-06-29T13:45:00.000Z"),
      updatedAt: new Date("2026-06-29T13:45:00.000Z"),
      resolvedAt: null,
    });

    const allocation = await allocateWorkerAccount({
      workerType,
      strategy: "priority",
      now: new Date("2026-06-29T13:50:00.000Z"),
    });

    expect(allocation.account?.id).toBe(fallback);
  });

  it("prefers a subscription over a higher-priority API account under subscription_then_api", async () => {
    const workerType = `claude-${randomUUID()}`;
    const subscriptionId = await insertAccount({
      cliType: workerType,
      provider: "anthropic",
      type: "subscription",
      authMode: "local_session",
      authRef: "local-session:claude",
      priority: 0,
    });
    await insertAccount({
      cliType: workerType,
      provider: "anthropic",
      type: "api",
      authMode: "api_key",
      authRef: "setting:ANTHROPIC_API_KEY",
      priority: 10,
    });

    const allocation = await allocateWorkerAccount({
      workerType,
      env: { ANTHROPIC_API_KEY: "runtime-key" },
      strategy: "subscription_then_api",
    });

    expect(allocation.account?.id).toBe(subscriptionId);
    expect(allocation.reason).toContain("subscription");
  });

  it("skips legacy API accounts whose configured key is missing", async () => {
    const workerType = `claude-${randomUUID()}`;
    const subscriptionId = await insertAccount({
      cliType: workerType,
      provider: "anthropic",
      type: "subscription",
      authMode: "local_session",
      authRef: "local-session:claude",
      priority: 0,
    });
    await insertAccount({
      cliType: workerType,
      provider: "anthropic",
      type: "api",
      authMode: "legacy_ref",
      authRef: "ANTHROPIC_API_KEY",
      priority: 10,
    });

    const allocation = await allocateWorkerAccount({
      workerType,
      env: {},
      strategy: "priority",
    });

    expect(allocation.account?.id).toBe(subscriptionId);
  });

  it("falls back to legacy runtime behavior when no account inventory exists", async () => {
    const allocation = await allocateWorkerAccount({ workerType: `missing-${randomUUID()}` });

    expect(allocation.account).toBeNull();
    expect(allocation.reason).toContain("no account inventory");
  });

  it("falls back to legacy runtime behavior when automatic API-key accounts have no configured key", async () => {
    const workerType = `gemini-${randomUUID()}`;
    await insertAccount({
      cliType: workerType,
      provider: "google",
      type: "api",
      authMode: "api_key",
      authRef: "setting:GEMINI_API_KEY",
    });

    const allocation = await allocateWorkerAccount({
      workerType,
      env: {},
      strategy: "priority",
    });

    expect(allocation.account).toBeNull();
    expect(allocation.reason).toContain("no usable automatic account");
  });

  describe("with an API key account made from a saved key", () => {
    const keyAccountId = importedApiKeyAccountId("codex", "OPENAI_API_KEY");

    async function setup(options: { signedIn: boolean; priority?: number }) {
      const home = mkdtempSync(join(tmpdir(), "omni-allocator-home-"));
      if (options.signedIn) {
        mkdirSync(join(home, ".codex"));
        writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { refresh_token: "r" } }));
      }
      await db.delete(workerCredentialAllocations);
      await db.delete(recoveryIncidents);
      await db.delete(accountUsageSnapshots);
      await db.delete(accounts);
      await insertAccount({ id: keyAccountId, cliType: "codex", type: "api", authMode: "api_key", authRef: "setting:OPENAI_API_KEY", priority: options.priority });
      return { HOME: home, OPENAI_API_KEY: "saved-key" };
    }

    it("does not pick it over the subscription, with or without an account for that subscription", async () => {
      const env = await setup({ signedIn: true });
      for (const strategy of ["priority", "subscription_then_api"] as const) {
        expect(await allocateWorkerAccount({ workerType: "codex", strategy, env })).toMatchObject({ account: null, apiKeyIgnored: true });
      }
      const loginId = await insertAccount({ cliType: "codex", type: "external" });
      expect((await allocateWorkerAccount({ workerType: "codex", strategy: "priority", env })).account?.id).toBe(loginId);
    });

    it("still picks it without a subscription, when asked for, and when ranked first", async () => {
      const signedOut = await setup({ signedIn: false });
      expect((await allocateWorkerAccount({ workerType: "codex", env: signedOut })).account?.id).toBe(keyAccountId);
      const env = await setup({ signedIn: true });
      expect((await allocateWorkerAccount({ workerType: "codex", explicitAccountId: keyAccountId, env })).account?.id).toBe(keyAccountId);
      const ranked = await setup({ signedIn: true, priority: 5 });
      expect((await allocateWorkerAccount({ workerType: "codex", env: ranked })).account?.id).toBe(keyAccountId);
    });

    it("still falls back to it once the subscription is out of quota", async () => {
      const env = await setup({ signedIn: true });
      await insertAccount({ cliType: "codex", type: "external", status: "quota_exhausted" });
      expect((await allocateWorkerAccount({ workerType: "codex", env })).account?.id).toBe(keyAccountId);
    });

    it("moves a respawned worker off it", async () => {
      const env = await setup({ signedIn: true });
      const { runId, workerId } = await insertRunAndWorker("codex");
      const now = new Date();
      await db.insert(workerCredentialAllocations).values({
        id: randomUUID(), runId, workerId, workerType: "codex", accountId: keyAccountId,
        strategy: "priority", selectionReason: "", explicit: false, createdAt: now, updatedAt: now,
      });
      expect(await refreshWorkerAllocatedAccountId({ workerId, runId, workerType: "codex", env })).toBeNull();
    });
  });
});
