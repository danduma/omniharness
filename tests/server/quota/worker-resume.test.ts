import { randomUUID } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import {
  executionEvents,
  plans,
  recoveryIncidents,
  runs,
  supervisorInterventions,
  supervisorScheduledWakes,
  workers,
} from "@/server/db/schema";
import { readWorkerOutputEntries } from "@/server/workers/output-store";
import {
  abortWorkerTurn,
  advanceWorkerTurnGeneration,
  currentWorkerTurnSignal,
} from "@/server/conversations/worker-turn-gate";
import { runQuotaRecoveryMutation } from "@/server/quota/recovery-mutation";
import { syncConversationSessions } from "@/server/conversations/sync";
import { updateDirectRunStatusFromWorkerOutput } from "@/server/conversations/direct-run-status";

const now = new Date("2026-05-10T10:00:00.000Z");

const { mockAskAgent, mockGetAgent, mockSpawnAgent } = vi.hoisted(() => ({
  mockAskAgent: vi.fn(),
  mockGetAgent: vi.fn(),
  mockSpawnAgent: vi.fn(),
}));

vi.mock("@/server/bridge-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/bridge-client")>();
  return {
    ...actual,
    askAgent: mockAskAgent,
    getAgent: mockGetAgent,
    spawnAgent: mockSpawnAgent,
  };
});

import {
  resumeDirectRunAfterQuotaReset,
  resumeElapsedQuotaWaits,
  resumeQuotaExhaustedWorkers,
} from "@/server/quota/worker-resume";

function agentSnapshot(workerId: string, state: string) {
  return {
    name: workerId,
    type: "claude",
    cwd: "/tmp",
    state,
    sessionId: "session-1",
    sessionMode: "full-access",
    currentText: "",
    lastText: "",
    renderedOutput: "",
    outputEntries: [],
    pendingElicitations: [],
    pendingPermissions: [],
    stderrBuffer: [],
    stopReason: null,
  };
}

async function insertRunWithQuotaIncident() {
  const planId = randomUUID();
  const runId = randomUUID();
  const workerId = `${runId}-worker-1`;
  await db.insert(plans).values({
    id: planId,
    path: "vibes/ad-hoc/quota-resume.md",
    status: "running",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(runs).values({
    id: runId,
    planId,
    mode: "direct",
    status: "quota_waiting",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(workers).values({
    id: workerId,
    runId,
    type: "claude",
    status: "quota_waiting",
    cwd: "/tmp",
    workerNumber: 1,
    outputLog: "",
    outputEntriesJson: "[]",
    currentText: "",
    lastText: "",
    bridgeSessionId: "session-1",
    bridgeSessionMode: "full-access",
    createdAt: now,
    updatedAt: now,
  });
  const incidentId = randomUUID();
  await db.insert(recoveryIncidents).values({
    id: incidentId,
    runId,
    workerId,
    kind: "quota_exhausted",
    status: "open",
    autoAttemptCount: 0,
    details: JSON.stringify({ recoveryState: "quota_waiting" }),
    detectedAt: now,
    updatedAt: now,
  });
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  return { runId, workerId, incidentId, run: run! };
}

describe("resumeQuotaExhaustedWorkers", () => {
  beforeEach(async () => {
    mockAskAgent.mockReset();
    mockAskAgent.mockResolvedValue({ response: "Resumed.", state: "idle" });
    mockGetAgent.mockReset();
    mockSpawnAgent.mockReset();
    await db.delete(executionEvents);
    await db.delete(supervisorInterventions);
    await db.delete(supervisorScheduledWakes);
    await db.delete(recoveryIncidents);
    await db.delete(workers);
    await db.delete(runs);
    await db.delete(plans);
  });

  it("resolves the quota incident as soon as the session resumes, without waiting for the resume turn", async () => {
    // Regression: the resolve was sequenced after `promptResumedQuotaWorker`,
    // which awaits a full agent turn. The incident stayed `open` — and the
    // "Waiting for quota reset" banner stayed up — for the entire turn, while
    // the worker was already visibly working.
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    // A resume turn that is still in flight, standing in for real work.
    let releaseAsk: (value: { response: string; state: string }) => void = () => {};
    mockAskAgent.mockImplementationOnce(() => new Promise((resolve) => {
      releaseAsk = resolve;
    }));

    const resume = resumeQuotaExhaustedWorkers({ run });

    await vi.waitFor(() => {
      expect(mockAskAgent).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(async () => {
      const incident = await db
        .select()
        .from(recoveryIncidents)
        .where(eq(recoveryIncidents.id, incidentId))
        .get();
      expect(incident?.status).toBe("resolved");
    });
    // The banner is already gone while the resume turn is still running.

    releaseAsk({ response: "Resumed.", state: "idle" });
    await expect(resume).resolves.toMatchObject({ state: "resumed", resumedCount: 1 });

    const incident = await db
      .select()
      .from(recoveryIncidents)
      .where(eq(recoveryIncidents.id, incidentId))
      .get();
    expect(incident?.resolvedAt).not.toBeNull();
    expect(await db.select().from(workers).where(eq(workers.runId, runId)).get()).toBeDefined();
  });

  it("holds the worker busy for the whole resume turn so reconciliation cannot end the run", async () => {
    // Exact regression: the resume reattached the session and then left the
    // worker `idle` for the entire `askAgent` await. Once the incident resolves
    // nothing pins `runs.status`, and `resolveDirectRunStatusFromWorkerOutput`
    // reads an idle worker as a finished conversation — so the reconciliation
    // sweep flipped the run to `done` mid-turn. Fifteen minutes later the agent
    // returned a completed turn and `refuseLateQuotaRecovery` discarded all of
    // it as a late callback with `reason: run_terminal`.
    const { runId, workerId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    let releaseAsk: (value: { response: string; state: string }) => void = () => {};
    mockAskAgent.mockImplementationOnce(() => new Promise((resolve) => {
      releaseAsk = resolve;
    }));

    const resume = resumeQuotaExhaustedWorkers({ run });
    await vi.waitFor(() => expect(mockAskAgent).toHaveBeenCalledTimes(1));

    const busyWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(busyWorker?.status).toBe("working");

    // The sweep that used to end the conversation, run while the turn is live.
    await expect(updateDirectRunStatusFromWorkerOutput({
      runId,
      workerId,
      workerStatus: busyWorker?.status ?? "",
      outputEntriesJson: busyWorker?.outputEntriesJson ?? "[]",
    })).resolves.toBe("running");

    releaseAsk({ response: "Finished the interrupted work.", state: "idle" });
    await expect(resume).resolves.toMatchObject({ state: "resumed", resumedCount: 1 });

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const persistedWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));

    expect(persistedRun?.status).not.toBe("done");
    expect(persistedWorker?.outputLog).toContain("Finished the interrupted work.");
    expect(events.some((event) => event.eventType === "worker_prompted")).toBe(true);
    expect(events.some((event) => event.eventType === "quota_recovery_refused")).toBe(false);
  });

  it("does not let sync finish the run while a manual resume is still starting the agent (session 8a95a4a0aee3)", async () => {
    // An earlier failed resume left the worker `idle` and the incident at
    // `needs_user`. Spawning the saved session takes seconds, and a sync pass in
    // that window read the idle worker as a finished conversation, so the resume
    // was then discarded as a late callback with `reason: run_terminal`.
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    await db.update(runs).set({ status: "needs_recovery" }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "idle", outputLog: "Earlier work." }).where(eq(workers.id, workerId));
    await db.update(recoveryIncidents).set({ status: "needs_user" }).where(eq(recoveryIncidents.id, incidentId));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    let releaseSpawn: (value: ReturnType<typeof agentSnapshot>) => void = () => {};
    mockSpawnAgent.mockImplementationOnce(() => new Promise((resolve) => {
      releaseSpawn = resolve;
    }));

    const resume = resumeDirectRunAfterQuotaReset({ run, source: "manual_resume", includeNeedsUser: true });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));
    await syncConversationSessions([], { selectedRunId: runId });
    await updateDirectRunStatusFromWorkerOutput({ runId, workerId, workerStatus: "idle" });
    expect((await db.select().from(runs).where(eq(runs.id, runId)).get())?.status).not.toBe("done");

    releaseSpawn(agentSnapshot(workerId, "idle"));
    await expect(resume).resolves.toMatchObject({ state: "resumed", resumedCount: 1 });
    expect(mockAskAgent).toHaveBeenCalledTimes(1);
  });

  it("parks the worker back on the quota block when the resume turn never lands", async () => {
    // The busy status above must not strand the run as `running` when the ask
    // fails: a resume that produced no turn belongs back in `quota_waiting`.
    const { runId, workerId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockAskAgent.mockRejectedValueOnce(
      new Error("Ask failed: Internal error: You've hit your session limit · resets 10pm (Europe/Madrid)"),
    );

    await resumeQuotaExhaustedWorkers({ run });

    const persistedWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(persistedWorker?.status).toBe("cred-exhausted");
    await expect(updateDirectRunStatusFromWorkerOutput({
      runId,
      workerId,
      workerStatus: persistedWorker?.status ?? "",
    })).resolves.toBe("quota_waiting");
  });

  it("appends the quota resume prompt only after delivery succeeds", async () => {
    const { runId, workerId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    let entriesAtAskStart: Awaited<ReturnType<typeof readWorkerOutputEntries>> = [];
    mockAskAgent.mockImplementationOnce(async () => {
      entriesAtAskStart = await readWorkerOutputEntries(runId, workerId);
      return { response: "Resumed.", state: "idle" };
    });

    await expect(resumeQuotaExhaustedWorkers({ run })).resolves.toMatchObject({
      state: "resumed",
      resumedCount: 1,
    });

    expect(entriesAtAskStart.map((entry) => entry.type)).not.toContain("supervisor_input");
    const deliveredEntries = await readWorkerOutputEntries(runId, workerId);
    expect(deliveredEntries.find((entry) => entry.type === "supervisor_input")?.text).toBe(
      "The quota wait has ended. Please continue where you left off.",
    );
  });

  it("does not append or persist a quota-resume prompt when Stop wins during delivery", async () => {
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockAskAgent.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      const signal = currentWorkerTurnSignal();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));

    const resume = resumeQuotaExhaustedWorkers({ run });
    await vi.waitFor(() => expect(mockAskAgent).toHaveBeenCalledTimes(1));

    await runQuotaRecoveryMutation(runId, async () => {
      await db.update(runs).set({ status: "cancelled", updatedAt: new Date() }).where(eq(runs.id, runId));
      abortWorkerTurn(workerId, "user stop");
      await advanceWorkerTurnGeneration(workerId, {
        status: "cancelled",
        clearCurrentText: true,
        updatedAt: new Date(),
      });
    });

    await expect(resume).resolves.toMatchObject({ state: "ignored", reason: "run_terminal" });
    const entries = await readWorkerOutputEntries(runId, workerId);
    const interventions = await db.select().from(supervisorInterventions)
      .where(eq(supervisorInterventions.runId, runId));
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();

    expect(entries.some((entry) => entry.type === "supervisor_input")).toBe(false);
    expect(interventions).toHaveLength(0);
    expect(events.some((event) => event.eventType === "worker_prompted")).toBe(false);
    expect(incident?.status).toBe("resolved");
  });

  it("reopens a quota incident when the resume prompt proves quota is still exhausted", async () => {
    // Resolving early is only safe because a still-closed quota window is
    // reported by the ask and reopens a fresh incident.
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockAskAgent.mockRejectedValueOnce(
      new Error("Ask failed: Internal error: You've hit your session limit · resets 10pm (Europe/Madrid)"),
    );

    await resumeQuotaExhaustedWorkers({ run });

    const incidents = await db
      .select()
      .from(recoveryIncidents)
      .where(eq(recoveryIncidents.runId, runId));
    const original = incidents.find((incident) => incident.id === incidentId);
    const reopened = incidents.filter((incident) => (
      incident.id !== incidentId && incident.kind === "quota_exhausted"
    ));

    expect(original?.status).toBe("resolved");
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.status).toBe("open");
    expect(reopened[0]?.workerId).toBe(workerId);
  });

  it("claims a quota incident before resuming so concurrent wakes only reattach once", async () => {
    const { runId, workerId, run } = await insertRunWithQuotaIncident();
    const spawnResolvers: Array<(value: ReturnType<typeof agentSnapshot>) => void> = [];
    mockSpawnAgent.mockImplementation(() => new Promise((resolve) => {
      spawnResolvers.push(resolve);
    }));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    const first = resumeQuotaExhaustedWorkers({ run });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));

    const second = resumeQuotaExhaustedWorkers({ run });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));

    for (const resolve of spawnResolvers) {
      resolve(agentSnapshot(workerId, "idle"));
    }
    await expect(Promise.all([first, second])).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ state: "resumed", resumedCount: 1 }),
      expect.objectContaining({ state: "none", resumedCount: 0 }),
    ]));
    expect(await db.select().from(workers).where(eq(workers.runId, runId))).toHaveLength(1);
  });

  it("parks a non-quota resume failure for the user instead of failing the run", async () => {
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockAskAgent.mockRejectedValueOnce(
      new Error("Ask failed: Internal error: [ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"),
    );

    await expect(resumeQuotaExhaustedWorkers({ run })).resolves.toMatchObject({
      state: "needs_recovery",
      runId,
      incidentId,
    });

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const persistedWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));

    expect(persistedRun?.status).toBe("needs_recovery");
    expect(persistedRun?.lastError).toContain("ede_diagnostic");
    expect(persistedWorker?.status).toBe("error");
    expect(incident?.status).toBe("needs_user");
    expect(events.some((event) => event.eventType === "quota_resume_failed")).toBe(true);
  });
});

describe("resumeElapsedQuotaWaits", () => {
  beforeEach(async () => {
    mockAskAgent.mockReset();
    mockAskAgent.mockResolvedValue({ response: "Resumed.", state: "idle" });
    mockGetAgent.mockReset();
    mockSpawnAgent.mockReset();
    await db.delete(executionEvents);
    await db.delete(supervisorInterventions);
    await db.delete(supervisorScheduledWakes);
    await db.delete(recoveryIncidents);
    await db.delete(workers);
    await db.delete(runs);
    await db.delete(plans);
  });

  async function setElapsedIncident(incidentId: string, resumeAt: Date) {
    await db.update(recoveryIncidents).set({
      details: JSON.stringify({ recoveryState: "quota_waiting", resumeAt: resumeAt.toISOString() }),
    }).where(eq(recoveryIncidents.id, incidentId));
  }

  it("keeps an elapsed quota wait authoritative during reload reconciliation", async () => {
    // Exact regression: after the user slept through the reset, reload sync
    // saw the stale live worker as working and rewrote the parked run to
    // running before the durable recovery path could resume it. The recovery
    // notice disappeared and the conversation showed Working forever.
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    await db.update(runs).set({
      status: "quota_waiting",
      lastError: null,
      failedAt: null,
    }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));

    await syncConversationSessions([agentSnapshot(workerId, "working")], { selectedRunId: runId });

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const persistedWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();

    expect(persistedRun?.status).toBe("quota_waiting");
    expect(persistedWorker?.status).toBe("cred-exhausted");
    expect(incident?.status).toBe("open");
  });

  it("reasserts quota waiting when another direct-status writer sees stale live work", async () => {
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    await db.update(runs).set({
      status: "failed",
      lastError: "stale provider error",
      failedAt: now,
    }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));

    await expect(updateDirectRunStatusFromWorkerOutput({
      runId,
      workerId,
      workerStatus: "working",
      currentText: "stale live work",
    })).resolves.toBe("quota_waiting");

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    expect(persistedRun?.status).toBe("quota_waiting");
    expect(persistedRun?.lastError).toBeNull();
    expect(persistedRun?.failedAt).toBeNull();
  });

  it("resumes an open quota incident even when stale failure status survived until reset", async () => {
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    await db.update(runs).set({
      status: "failed",
      lastError: "stale provider error",
      failedAt: now,
    }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({
      sweptCount: 1,
      clearedCount: 0,
    });

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    expect(persistedRun?.status).toBe("running");
    expect(incident?.status).toBe("resolved");
  });

  it("resumes a direct run whose quota wake was consumed without resuming it", async () => {
    // Regression: the durable wake row is deleted by `claimDueQuotaWake`
    // *before* the handler checks whether it can act. When conversation sync had
    // already rewritten `runs.status` from `quota_waiting` to `running`, the wake
    // handler bailed with `run_not_runnable` — the wake row was gone, nothing
    // rescheduled it, and the conversation hung with a cred-exhausted worker.
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 1, clearedCount: 0 });

    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      name: workerId,
      resumeSessionId: "session-1",
    }));
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));
    expect(incident?.status).toBe("resolved");
    expect(events.some((event) => event.eventType === "quota_wait_swept")).toBe(true);
    expect(events.some((event) => event.eventType === "worker_session_resumed")).toBe(true);
  });

  it("recovers the exact sleep-through-reset and reload sequence after the wake is lost", async () => {
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    const resetElapsedAt = new Date(now.getTime() + 60_000);
    await setElapsedIncident(incidentId, new Date(resetElapsedAt.getTime() - 60_000));
    await db.insert(supervisorScheduledWakes).values({
      runId,
      wakeAt: resetElapsedAt,
      reason: "quota_wait",
      source: "time-of-day",
      incidentId,
      details: null,
      createdAt: now,
      updatedAt: now,
    });
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));

    // The user was away while the reset passed. Reload reconciliation sees a
    // stale bridge snapshot but must preserve the quota ownership first.
    await syncConversationSessions([agentSnapshot(workerId, "working")], { selectedRunId: runId });
    expect((await db.select().from(runs).where(eq(runs.id, runId)).get())?.status).toBe("quota_waiting");

    // The due wake was consumed during the outage, so the watchdog sweep is
    // the only remaining delivery path.
    await db.delete(supervisorScheduledWakes).where(eq(supervisorScheduledWakes.runId, runId));
    await expect(resumeElapsedQuotaWaits({ now: resetElapsedAt })).resolves.toEqual({
      sweptCount: 1,
      clearedCount: 0,
    });

    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const persistedWorker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));

    expect(persistedRun?.status).toBe("running");
    expect(persistedWorker?.status).not.toBe("cred-exhausted");
    expect(incident?.status).toBe("resolved");
    expect(events.some((event) => event.eventType === "quota_wait_swept")).toBe(true);
    expect(events.some((event) => event.eventType === "worker_session_resumed")).toBe(true);
  });

  it("clears a stale incident without waking a conversation whose worker already recovered", async () => {
    // Two of these were found in the wild: the worker came back on a later
    // turn but the incident was never resolved, so the conversation read
    // `done` with a "waiting for quota reset" banner stuck on it. Resuming
    // those would start unrequested work in a conversation the user finished.
    const { runId, workerId, incidentId } = await insertRunWithQuotaIncident();
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, runId));
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 0, clearedCount: 1 });

    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();
    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    const persistedRun = await db.select().from(runs).where(eq(runs.id, runId)).get();
    expect(incident?.status).toBe("resolved");
    // The finished conversation is left exactly as the user left it.
    expect(persistedRun?.status).toBe("done");
  });

  it("retries after the bridge drops during a resume instead of losing the reset time", async () => {
    // Claiming the incident replaced its details, so a resume that hit a dropped
    // connection reopened it without `resumeAt`. The sweep skips those, and the
    // account behind it then counted as quota-blocked with no end.
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    const resumeAt = new Date(now.getTime() - 60_000);
    await db.update(recoveryIncidents).set({
      status: "needs_user",
      details: JSON.stringify({ recoveryState: "quota_waiting", resumeAt: resumeAt.toISOString(), accountId: "account-1" }),
    }).where(eq(recoveryIncidents.id, incidentId));
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
    mockSpawnAgent.mockRejectedValueOnce(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }));

    await expect(resumeDirectRunAfterQuotaReset({ run, source: "manual_resume", includeNeedsUser: true }))
      .rejects.toThrow("fetch failed");

    const reopened = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    expect(reopened?.status).toBe("open");
    expect(JSON.parse(reopened?.details ?? "{}")).toMatchObject({
      resumeAt: resumeAt.toISOString(),
      accountId: "account-1",
    });

    mockSpawnAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 1, clearedCount: 0 });
    expect(mockAskAgent).toHaveBeenCalledTimes(1);
    expect((await db.select().from(runs).where(eq(runs.id, runId)).get())?.status).toBe("running");
  });

  it("keeps the reset time and account when a failed resume is handed to the user", async () => {
    const { workerId, incidentId, run } = await insertRunWithQuotaIncident();
    const resumeAt = new Date(now.getTime() - 60_000).toISOString();
    await db.update(recoveryIncidents).set({
      details: JSON.stringify({ recoveryState: "quota_waiting", resumeAt, accountId: "account-1" }),
    }).where(eq(recoveryIncidents.id, incidentId));
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    mockSpawnAgent.mockRejectedValue(new Error("Agent not found"));

    // The failure is not a resume, so the sweep must not report it as one.
    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 0, clearedCount: 0 });

    const incident = await db.select().from(recoveryIncidents).where(eq(recoveryIncidents.id, incidentId)).get();
    expect(incident?.status).toBe("needs_user");
    const details = JSON.parse(incident?.details ?? "{}");
    expect(details).toMatchObject({ resumeFailed: true, resumeAt, accountId: "account-1" });
    expect(details.recoveryState).toBeUndefined();
    const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, run.id));
    expect(events.map((event) => event.eventType)).not.toContain("quota_wait_swept");
  });

  it("does not report a missing session while another resume of the same run is in flight", async () => {
    const { runId, workerId, incidentId, run } = await insertRunWithQuotaIncident();
    await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));
    mockGetAgent.mockResolvedValue(agentSnapshot(workerId, "idle"));
    let releaseSpawn: (value: ReturnType<typeof agentSnapshot>) => void = () => {};
    mockSpawnAgent.mockImplementationOnce(() => new Promise((resolve) => {
      releaseSpawn = resolve;
    }));

    const wake = resumeDirectRunAfterQuotaReset({ run, source: "durable_wake" });
    await vi.waitFor(() => expect(mockSpawnAgent).toHaveBeenCalledTimes(1));
    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 0, clearedCount: 0 });

    const during = await db.select().from(runs).where(eq(runs.id, runId)).get();
    expect(during?.status).not.toBe("needs_recovery");
    expect(during?.lastError).toBeNull();
    releaseSpawn(agentSnapshot(workerId, "idle"));
    await expect(wake).resolves.toMatchObject({ state: "resumed", resumedCount: 1 });
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
  });

  it("still resumes the other parked runs when one of them cannot be reached", async () => {
    const parked = [await insertRunWithQuotaIncident(), await insertRunWithQuotaIncident()];
    for (const { workerId, incidentId } of parked) {
      await db.update(workers).set({ status: "cred-exhausted" }).where(eq(workers.id, workerId));
      await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));
    }
    mockSpawnAgent.mockRejectedValueOnce(Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }));
    mockSpawnAgent.mockImplementation(async ({ name }: { name: string }) => agentSnapshot(name, "idle"));
    mockGetAgent.mockImplementation(async (name: string) => agentSnapshot(name, "idle"));

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 1, clearedCount: 0 });
    // The unreachable one is still owed a resume, and the next sweep gives it.
    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 1, clearedCount: 0 });
  });

  it("leaves a run alone while its quota reset is still in the future", async () => {
    const { incidentId } = await insertRunWithQuotaIncident();
    await setElapsedIncident(incidentId, new Date(now.getTime() + 60_000));

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 0, clearedCount: 0 });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it("defers to a scheduled wake that has not fired yet", async () => {
    const { runId, incidentId } = await insertRunWithQuotaIncident();
    await setElapsedIncident(incidentId, new Date(now.getTime() - 60_000));
    await db.insert(supervisorScheduledWakes).values({
      runId,
      wakeAt: new Date(now.getTime() + 60_000),
      reason: "quota_wait",
      source: "time-of-day",
      incidentId,
      details: null,
      createdAt: now,
      updatedAt: now,
    });

    await expect(resumeElapsedQuotaWaits({ now })).resolves.toEqual({ sweptCount: 0, clearedCount: 0 });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });
});
