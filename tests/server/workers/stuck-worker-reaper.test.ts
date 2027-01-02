import { randomUUID } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import {
  messages,
  plans,
  recoveryIncidents,
  runs,
  supervisorScheduledWakes,
  workers,
} from "@/server/db/schema";
import {
  __resetNamedEventsForTests,
  getNamedEventsSince,
} from "@/server/events/named-events";
import {
  __resetOutputStoreCachesForTests,
  readWorkerOutputEntries,
  writeWorkerOutputEntries,
} from "@/server/workers/output-store";

const {
  mockAskAgent,
  mockCancelAgent,
  mockSpawnAgent,
  mockGetAgent,
} = vi.hoisted(() => ({
  mockAskAgent: vi.fn(),
  mockCancelAgent: vi.fn(),
  mockSpawnAgent: vi.fn(),
  mockGetAgent: vi.fn(),
}));

vi.mock("@/server/bridge-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/bridge-client")>();
  return {
    ...actual,
    askAgent: mockAskAgent,
    cancelAgent: mockCancelAgent,
    spawnAgent: mockSpawnAgent,
    getAgent: mockGetAgent,
  };
});

// resumeMissingDirectWorker pulls in skill-link cleanup, env reads, etc. that
// touch the filesystem and settings. For unit tests we just want to verify the
// reaper's orchestration: did it cancel, did it call respawn, did it redeliver?
// Stub resumeMissingDirectWorker to a controllable vi.fn.
const { mockResumeMissingDirectWorker } = vi.hoisted(() => ({
  mockResumeMissingDirectWorker: vi.fn(),
}));
vi.mock("@/server/conversations/send-message", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/conversations/send-message")>();
  return {
    ...actual,
    resumeMissingDirectWorker: mockResumeMissingDirectWorker,
  };
});

import { reapStuckDirectWorkers } from "@/server/workers/stuck-worker-reaper";

const FIVE_MIN_MS = 5 * 60_000;

async function setupRun(opts: {
  mode?: "direct" | "implementation";
  workerStatus?: string;
  workerBridgeSessionId?: string | null;
  workerUpdatedAt?: Date;
  workingSince?: Date;
} = {}) {
  const planId = randomUUID();
  const runId = randomUUID();
  const workerId = `${runId}-worker-1`;
  await db.insert(plans).values({
    id: planId,
    path: "docs/example.md",
    status: "running",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(runs).values({
    id: runId,
    planId,
    mode: opts.mode ?? "direct",
    status: "running",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  await db.insert(workers).values({
    id: workerId,
    runId,
    type: "codex",
    cwd: "/tmp",
    status: opts.workerStatus ?? "working",
    workerNumber: 1,
    bridgeSessionId: opts.workerBridgeSessionId ?? "saved-session-1",
    // The work timer starts at insert for a worker seeded as `working`.
    activeWorkStartedAt: opts.workingSince ?? opts.workerUpdatedAt ?? null,
    createdAt: new Date(),
    updatedAt: opts.workerUpdatedAt ?? new Date(),
  });
  return { runId, workerId };
}

async function writeUserInputEntry(runId: string, workerId: string, opts: {
  id: string;
  text: string;
  timestamp: Date;
}) {
  await writeWorkerOutputEntries(runId, workerId, [
    {
      id: opts.id,
      type: "user_input",
      text: opts.text,
      timestamp: opts.timestamp.toISOString(),
      authorRole: "user",
      channel: "stdin",
      seq: 1,
    },
  ]);
}

beforeEach(() => {
  __resetOutputStoreCachesForTests();
  __resetNamedEventsForTests();
  mockAskAgent.mockReset();
  mockCancelAgent.mockReset();
  mockSpawnAgent.mockReset();
  mockGetAgent.mockReset();
  mockResumeMissingDirectWorker.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reapStuckDirectWorkers", () => {
  it("recovers a direct-mode worker that has been silent past the stuck timeout", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });
    mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(1);
    }
    expect(mockCancelAgent).toHaveBeenCalledWith(workerId);
    expect(mockResumeMissingDirectWorker).toHaveBeenCalledTimes(1);
    expect(mockAskAgent).toHaveBeenCalledWith(
      workerId,
      "continue",
      undefined,
      { expectedTurnGeneration: 0 },
    );
  });

  it("leaves a worker alone while the bridge shows it streaming output the stream has not caught up on", async () => {
    // Shape of 2026-10-20: syncs stopped persisting output, so the durable
    // stream went quiet while the agent kept working for an hour. Reaping on
    // the stale stream cancels the productive turn.
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });
    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    // `updatedAt` is as stale as the stream; only the streamed entry is fresh.
    mockGetAgent.mockResolvedValue({
      name: workerId,
      state: "working",
      updatedAt: TEN_MIN_AGO.toISOString(),
      outputEntries: [
        { id: "thought-live", type: "thought", text: "still going", timestamp: new Date(Date.now() - 5_000).toISOString() },
      ],
      pendingPermissions: [],
      pendingElicitations: [],
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(0);
    }
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();
    const skips = getNamedEventsSince(0).events
      .map((entry) => entry.event)
      .filter((event) => event.kind === "worker.stuck_reap_skipped");
    expect(skips).toEqual([
      expect.objectContaining({ runId, workerId, reason: "bridge_streaming" }),
    ]);
    const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(worker?.status).toBe("working");
    // Later sweeps in this file scan every direct worker; settle this one.
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
  });

  it("leaves a mid-turn agent alone through a long silent generation (session 2a9e6b370488)", async () => {
    // A codex worker drafting a large plan file streams nothing until the
    // write lands. Reaping it at the 5-minute stream timeout restarted the
    // draft on every attempt, so it never finished.
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: randomUUID(),
      text: "write the plan",
      timestamp: TEN_MIN_AGO,
    });
    mockGetAgent.mockResolvedValue({
      name: workerId,
      state: "working",
      updatedAt: TEN_MIN_AGO.toISOString(),
      outputEntries: [],
      pendingPermissions: [],
      pendingElicitations: [],
    });

    await reapStuckDirectWorkers();

    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(worker?.status).toBe("working");
    // Later sweeps in this file scan every direct worker; settle this one.
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
  });

  it("persists the recovered turn as active before awaiting the re-delivered prompt", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockImplementation(async () => {
      // Reproduce the real resume result from 054dc5ddea78: the recovered
      // bridge agent is idle, so reconciliation temporarily settles both rows
      // before the reaper re-delivers the interrupted prompt.
      await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
      await db.update(runs).set({ status: "done" }).where(eq(runs.id, runId));
      return { name: workerId, state: "idle" };
    });

    let resolveAsk!: (value: { response: string; state: string }) => void;
    let markAskStarted!: () => void;
    const askStarted = new Promise<void>((resolve) => {
      markAskStarted = resolve;
    });
    const askResult = new Promise<{ response: string; state: string }>((resolve) => {
      resolveAsk = resolve;
    });
    mockAskAgent.mockImplementation(async () => {
      markAskStarted();
      return askResult;
    });

    const sweep = reapStuckDirectWorkers();
    await askStarted;
    const workerWhileAsking = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const runWhileAsking = await db.select().from(runs).where(eq(runs.id, runId)).get();
    const eventKindsWhileAsking = getNamedEventsSince(null, { runId })
      .events
      .map((entry) => entry.event.kind);

    resolveAsk({ response: "finished", state: "idle" });
    await sweep;

    expect(workerWhileAsking?.status).toBe("working");
    expect(runWhileAsking?.status).toBe("running");
    expect(eventKindsWhileAsking).toContain("worker.recovery_continuation_started");
  });

  it("fails the run visibly when a recovered prompt cannot be re-delivered", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockImplementation(async () => {
      await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
      await db.update(runs).set({ status: "done" }).where(eq(runs.id, runId));
      return { name: workerId, state: "idle" };
    });
    mockAskAgent.mockRejectedValue(new Error("bridge disconnected during recovered turn"));

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const runAfter = await db.select().from(runs).where(eq(runs.id, runId)).get();
    expect(workerAfter?.status).toBe("error");
    expect(runAfter?.status).toBe("failed");
    expect(runAfter?.lastError).toContain("bridge disconnected during recovered turn");
    const surfaced = getNamedEventsSince(null, { runId }).events
      .find((entry) => entry.event.kind === "error.surfaced");
    expect(surfaced?.event).toMatchObject({
      kind: "error.surfaced",
      code: "worker.resume.failed",
      surface: "banner",
      runId,
      workerId,
    });
  });

  it("parks the run for quota recovery instead of failing it when redelivery hits a provider limit", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockImplementation(async () => {
      await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
      return { name: workerId, state: "idle" };
    });
    mockAskAgent.mockRejectedValue(
      new Error("Ask failed: Internal error: You've hit your session limit · resets 5:40pm (Europe/Madrid)"),
    );

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    const runAfter = await db.select().from(runs).where(eq(runs.id, runId)).get();
    // The reset time is knowable, so this is a wait, not a failure. A failed
    // run is what left the conversation dead until a human opened it.
    expect(workerAfter?.status).toBe("cred-exhausted");
    expect(runAfter?.status).toBe("quota_waiting");
    expect(runAfter?.lastError).toBeFalsy();

    const incident = await db.select().from(recoveryIncidents)
      .where(eq(recoveryIncidents.runId, runId)).get();
    expect(incident?.kind).toBe("quota_exhausted");

    // Without a durable wake there is nothing to resume the conversation on
    // its own once the window reopens.
    const wake = await db.select().from(supervisorScheduledWakes)
      .where(eq(supervisorScheduledWakes.runId, runId)).get();
    expect(wake).toBeTruthy();
    expect(new Date(wake!.wakeAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("leaves a worker alone when it only just started working after a quota wait (session 8a95a4a0aee3)", async () => {
    // The stream is silent for the whole quota wait, so its last entry is hours
    // old when the reset arrives. The resume marked the worker `working`, and
    // one second later the reaper read that wait as a 5476s hang and cancelled
    // the agent before the resume prompt reached it.
    const NINETY_MIN_AGO = new Date(Date.now() - 90 * 60_000);
    const { runId, workerId } = await setupRun({
      workerStatus: "cred-exhausted",
      workerUpdatedAt: NINETY_MIN_AGO,
    });
    const userMessageId = randomUUID();
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "build the editors",
      timestamp: NINETY_MIN_AGO,
    });
    await writeWorkerOutputEntries(runId, workerId, [{
      id: randomUUID(),
      type: "message",
      text: "You've hit your 5-hour limit · resets 3:50am (Asia/Shanghai)",
      timestamp: NINETY_MIN_AGO.toISOString(),
      seq: 2,
    }]);
    await db.update(workers).set({ status: "working", updatedAt: new Date() }).where(eq(workers.id, workerId));
    // The runtime keeps a quota-blocked agent at `error` until its next prompt.
    mockGetAgent.mockResolvedValue({
      name: workerId,
      type: "claude",
      cwd: "/tmp",
      state: "error",
      stopReason: null,
      currentText: "",
      lastText: "",
      stderrBuffer: [],
      outputEntries: [],
      pendingPermissions: [],
      pendingElicitations: [],
      updatedAt: NINETY_MIN_AGO.toISOString(),
    });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });

    await reapStuckDirectWorkers();

    expect(mockCancelAgent).not.toHaveBeenCalledWith(workerId);
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(workerAfter?.status).toBe("working");

    // A resumed worker that then stays silent past the timeout is still reaped.
    await reapStuckDirectWorkers(new Date(Date.now() + FIVE_MIN_MS + 60_000));
    expect(mockCancelAgent).toHaveBeenCalledWith(workerId);
  });

  it("does not touch workers whose stream activity is recent", async () => {
    const ONE_MIN_AGO = new Date(Date.now() - 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: ONE_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: ONE_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: ONE_MIN_AGO,
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(0);
    }
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();
  });

  it("leaves a worker blocked on a question alone, however long the user takes", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });
    // The worker asked the user a question and went quiet waiting for it —
    // indistinguishable from a hung worker by idle time alone.
    await writeWorkerOutputEntries(runId, workerId, [
      {
        id: randomUUID(),
        type: "elicitation",
        text: "Question for user: which approach? (2 fields)",
        status: "pending",
        timestamp: TEN_MIN_AGO.toISOString(),
        raw: { requestId: 2, message: "which approach?" },
        seq: 2,
      },
    ]);

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    // Reaping cancels the pending elicitation and respawns the session, so the
    // answer the user is about to submit would fail with no_pending_elicitations.
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();

    const after = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(after?.status).toBe("working");

    // Park it: later tests in this file mock a single shared bridge snapshot
    // for every worker the DB has accumulated, which would not report this
    // worker's pending question.
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
  });

  it("closes an orphaned question row the bridge no longer holds, then reaps", async () => {
    // Past the active-turn ceiling, so the bridge's 'working' is a hang.
    const FORTY_MIN_AGO = new Date(Date.now() - 40 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: FORTY_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: FORTY_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: FORTY_MIN_AGO,
    });
    // A `pending` row whose turn was torn down without ever writing a terminal
    // row. Left alone it exempts this worker from the watchdog forever while
    // telling the UI a dead question is still answerable.
    await writeWorkerOutputEntries(runId, workerId, [
      {
        id: randomUUID(),
        type: "elicitation",
        text: "Question for user: orphaned",
        status: "pending",
        timestamp: FORTY_MIN_AGO.toISOString(),
        raw: { requestId: 11 },
        seq: 2,
      },
    ]);

    // The bridge is reachable and holds no pending request — it is
    // authoritative, so the row is an orphan.
    mockGetAgent.mockResolvedValue({
      name: workerId,
      type: "codex",
      cwd: "/tmp",
      state: "working",
      stopReason: null,
      currentText: "",
      lastText: "",
      stderrBuffer: [],
      outputEntries: [],
      pendingElicitations: [],
      updatedAt: FORTY_MIN_AGO.toISOString(),
    });
    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });
    mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

    await reapStuckDirectWorkers();

    const rows = (await readWorkerOutputEntries(runId, workerId))
      .filter((entry) => entry.type === "elicitation");
    expect(rows.at(-1)?.status).toBe("cancelled");
    // And the worker was not left exempt.
    expect(mockCancelAgent).toHaveBeenCalledWith(workerId);
  });

  it("reaps again once the question has been answered", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });
    // A terminal row for the same requestId closes the question: the worker is
    // quiet for its own reasons again, so the watchdog is back in charge.
    await writeWorkerOutputEntries(runId, workerId, [
      {
        id: randomUUID(),
        type: "elicitation",
        text: "Question for user: which approach? (2 fields)",
        status: "pending",
        timestamp: TEN_MIN_AGO.toISOString(),
        raw: { requestId: 2 },
        seq: 2,
      },
      {
        id: randomUUID(),
        type: "elicitation",
        text: "Question answered for request 2",
        status: "answered",
        timestamp: TEN_MIN_AGO.toISOString(),
        raw: { requestId: 2, action: "accept" },
        seq: 3,
      },
    ]);

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });
    mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    expect(mockCancelAgent).toHaveBeenCalledWith(workerId);
    // The question was the agent's response to "continue", so replaying
    // "continue" would ask it to start over.
    expect(mockAskAgent).not.toHaveBeenCalled();
  });

  it("leaves a worker alone when only the live bridge snapshot knows about the pending question", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    // The elicitation was raised just before this sweep; the durable stream
    // has not caught up, but the bridge is already blocked on it.
    mockGetAgent.mockResolvedValue({
      name: workerId,
      type: "codex",
      cwd: "/tmp",
      state: "working",
      stopReason: null,
      currentText: "",
      lastText: "",
      stderrBuffer: [],
      outputEntries: [],
      pendingElicitations: [{ requestId: 7, requestedAt: new Date().toISOString() }],
      updatedAt: new Date().toISOString(),
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();

    // This worker's exemption lives only in the mocked bridge snapshot, which
    // is reset between tests. Park it so later sweeps in this file — which
    // scan every direct worker the DB has accumulated — don't reap it.
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
  });

  it("skips implementation-mode workers entirely (supervisor owns those)", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "implementation",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    await writeUserInputEntry(runId, workerId, {
      id: randomUUID(),
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
  });

  it("skips workers whose status is not 'working' or 'starting'", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "idle",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    await writeUserInputEntry(runId, workerId, {
      id: randomUUID(),
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
  });

  it("marks the worker as error and records an event when respawn fails", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    await writeUserInputEntry(runId, workerId, {
      id: randomUUID(),
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockRejectedValue(new Error("spawn failed: ENOENT"));

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(0);
    }
    expect(mockAskAgent).not.toHaveBeenCalled();

    const after = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(after?.status).toBe("error");
    void runId;
  });

  it("respawns but does not redeliver when there is no prior user_input in the stream", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    // No user_input written to the stream — only a lifecycle entry from spawn.
    // The reaper would skip if there are no entries at all, so seed one
    // non-user_input entry with a stale timestamp.
    await writeWorkerOutputEntries(
      (await db.select().from(workers).where(eq(workers.id, workerId)).get())!.runId,
      workerId,
      [
        {
          id: randomUUID(),
          type: "lifecycle",
          text: "Worker spawned",
          timestamp: TEN_MIN_AGO.toISOString(),
          authorRole: "system",
          channel: "system",
          seq: 1,
        },
      ],
    );

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    expect(mockResumeMissingDirectWorker).toHaveBeenCalledTimes(1);
    expect(mockAskAgent).not.toHaveBeenCalled(); // no user_input to redeliver
  });

  it("reconciles a lost completion instead of re-delivering when the bridge agent already finished the turn", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    // The bridge finished the turn after our last persisted stream entry —
    // only the completion was lost (server restart / dropped ask roundtrip).
    mockGetAgent.mockResolvedValue({
      name: workerId,
      type: "codex",
      cwd: "/tmp",
      state: "idle",
      stopReason: "end_turn",
      currentText: "",
      lastText: "All done. The change is committed.",
      stderrBuffer: [],
      outputEntries: [],
      updatedAt: new Date().toISOString(),
    });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(1);
    }
    // Completed work must not be cancelled or re-run.
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).not.toHaveBeenCalled();

    const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(workerAfter?.status).toBe("idle");
    const runAfter = await db.select().from(runs).where(eq(runs.id, runId)).get();
    expect(runAfter?.status).toBe("done");
  });

  it("re-asks a live idle agent directly when the prompt was dropped before reaching it", async () => {
    const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
    const TWENTY_MIN_AGO = new Date(Date.now() - 20 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TEN_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TEN_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TEN_MIN_AGO,
    });

    // The agent is alive and idle but has not done anything since before the
    // user's message — the ask never reached it. It can be re-asked in place;
    // cancelling and respawning would discard healthy session state.
    mockGetAgent.mockResolvedValue({
      name: workerId,
      type: "codex",
      cwd: "/tmp",
      state: "idle",
      stopReason: "end_turn",
      currentText: "",
      lastText: "Previous turn output.",
      stderrBuffer: [],
      outputEntries: [],
      updatedAt: TWENTY_MIN_AGO.toISOString(),
    });
    mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

    const outcome = await reapStuckDirectWorkers();

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.recovered).toBe(1);
    }
    expect(mockCancelAgent).not.toHaveBeenCalled();
    expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
    expect(mockAskAgent).toHaveBeenCalledWith(
      workerId,
      "continue",
      undefined,
      { expectedTurnGeneration: 0 },
    );
  });

  describe("a message the agent already answered (session 3d628f9b568a)", () => {
    // The user's "yes go ahead with plan" got its response. Claude then ran a
    // turn on its own after a background-task notification, ended it, and
    // went quiet. Five minutes later the reaper re-sent the answered message
    // and the agent took it as fresh consent to implement.
    async function seedAnsweredConversation() {
      // Silent past the active-turn ceiling, so a 'working' bridge is hung.
      const HOUR_AGO = new Date(Date.now() - 60 * 60_000);
      const FORTY_MIN_AGO = new Date(Date.now() - 40 * 60_000);
      const { runId, workerId } = await setupRun({
        mode: "direct",
        workerStatus: "working",
        workerUpdatedAt: FORTY_MIN_AGO,
      });
      const userMessageId = randomUUID();
      await db.insert(messages).values({
        id: userMessageId,
        runId,
        role: "user",
        kind: "checkpoint",
        content: "yes go ahead with plan",
        createdAt: HOUR_AGO,
      });
      await writeUserInputEntry(runId, workerId, {
        id: userMessageId,
        text: "yes go ahead with plan",
        timestamp: HOUR_AGO,
      });
      await writeWorkerOutputEntries(runId, workerId, [
        {
          id: randomUUID(),
          type: "tool_call",
          text: "Edit",
          status: "pending",
          timestamp: new Date(FORTY_MIN_AGO.getTime() - 1000).toISOString(),
          seq: 2,
        },
        {
          id: randomUUID(),
          type: "message",
          text: "Say the word and I'll start on Task 0.",
          timestamp: FORTY_MIN_AGO.toISOString(),
          seq: 3,
        },
      ]);
      return { runId, workerId, lastEntryAt: FORTY_MIN_AGO };
    }

    it("settles a quiesced agent without re-sending or tearing anything down", async () => {
      const { runId, workerId, lastEntryAt } = await seedAnsweredConversation();
      // The runtime finished the turn at the same moment it wrote the last
      // entry, so "finished after the last entry" alone does not catch it.
      mockGetAgent.mockResolvedValue({
        name: workerId,
        type: "claude",
        cwd: "/tmp",
        state: "idle",
        stopReason: "end_turn",
        currentText: "",
        lastText: "Say the word and I'll start on Task 0.",
        stderrBuffer: [],
        outputEntries: [],
        pendingPermissions: [],
        pendingElicitations: [],
        updatedAt: lastEntryAt.toISOString(),
      });

      const outcome = await reapStuckDirectWorkers();

      expect(outcome.ok).toBe(true);
      expect(mockAskAgent).not.toHaveBeenCalled();
      expect(mockCancelAgent).not.toHaveBeenCalled();
      expect(mockResumeMissingDirectWorker).not.toHaveBeenCalled();
      const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
      expect(workerAfter?.status).toBe("idle");
      const runAfter = await db.select().from(runs).where(eq(runs.id, runId)).get();
      expect(runAfter?.status).toBe("done");
    });

    it("stops a hung agent but never re-sends the answered message", async () => {
      const { runId, workerId } = await seedAnsweredConversation();
      // The runtime still claims the turn is running.
      mockGetAgent.mockResolvedValue({
        name: workerId,
        type: "claude",
        cwd: "/tmp",
        state: "working",
        stopReason: null,
        currentText: "",
        lastText: "",
        stderrBuffer: [],
        outputEntries: [],
        pendingPermissions: [],
        pendingElicitations: [],
        updatedAt: new Date(Date.now() - 40 * 60_000).toISOString(),
      });
      mockCancelAgent.mockResolvedValue({ ok: true });
      mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });

      const outcome = await reapStuckDirectWorkers();

      expect(outcome.ok).toBe(true);
      expect(mockCancelAgent).toHaveBeenCalledWith(workerId);
      expect(mockResumeMissingDirectWorker).toHaveBeenCalledTimes(1);
      expect(mockAskAgent).not.toHaveBeenCalled();
      const workerAfter = await db.select().from(workers).where(eq(workers.id, workerId)).get();
      expect(workerAfter?.status).toBe("idle");
      const kinds = getNamedEventsSince(null, { runId }).events.map((entry) => entry.event.kind);
      expect(kinds).toContain("worker.recovery_redelivery_skipped");
      expect(kinds).not.toContain("worker.recovery_continuation_started");
    });

    it("still re-sends a message whose only later output is a prior turn's buffered tail", async () => {
      const TEN_MIN_AGO = new Date(Date.now() - 10 * 60_000);
      const TWENTY_MIN_AGO = new Date(Date.now() - 20 * 60_000);
      const { runId, workerId } = await setupRun({
        mode: "direct",
        workerStatus: "working",
        workerUpdatedAt: TEN_MIN_AGO,
      });
      const userMessageId = randomUUID();
      await db.insert(messages).values({
        id: userMessageId,
        runId,
        role: "user",
        kind: "checkpoint",
        content: "continue",
        createdAt: TEN_MIN_AGO,
      });
      await writeUserInputEntry(runId, workerId, {
        id: userMessageId,
        text: "continue",
        timestamp: TEN_MIN_AGO,
      });
      await writeWorkerOutputEntries(runId, workerId, [{
        id: randomUUID(),
        type: "message",
        text: "tail of the previous turn",
        timestamp: TWENTY_MIN_AGO.toISOString(),
        seq: 2,
      }]);
      mockCancelAgent.mockResolvedValue({ ok: true });
      mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });
      mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

      await reapStuckDirectWorkers();

      expect(mockAskAgent).toHaveBeenCalledWith(
        workerId,
        "continue",
        undefined,
        { expectedTurnGeneration: 0 },
      );
    });
  });

  it("respects OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS override", async () => {
    const TWO_MIN_AGO = new Date(Date.now() - 2 * 60_000);
    const { runId, workerId } = await setupRun({
      mode: "direct",
      workerStatus: "working",
      workerUpdatedAt: TWO_MIN_AGO,
    });

    const userMessageId = randomUUID();
    await db.insert(messages).values({
      id: userMessageId,
      runId,
      role: "user",
      kind: "checkpoint",
      content: "continue",
      createdAt: TWO_MIN_AGO,
    });
    await writeUserInputEntry(runId, workerId, {
      id: userMessageId,
      text: "continue",
      timestamp: TWO_MIN_AGO,
    });

    mockCancelAgent.mockResolvedValue({ ok: true });
    mockResumeMissingDirectWorker.mockResolvedValue({ name: workerId, state: "idle" });
    mockAskAgent.mockResolvedValue({ response: "ok", state: "idle" });

    // Default threshold is 5 min; 2 min idle should be skipped — at least for
    // THIS worker. Other workers carried over from prior tests in the same
    // file may have older idle times, so we don't assert on the total count;
    // we just check this worker wasn't acted on.
    await reapStuckDirectWorkers();
    let after = await db.select().from(workers).where(eq(workers.id, workerId)).get();
    expect(after?.status).toBe("working");

    // Lower threshold to 1 min — now 2 min idle qualifies for THIS worker.
    const prev = process.env.OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS;
    process.env.OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS = "60000";
    try {
      await reapStuckDirectWorkers();
      after = await db.select().from(workers).where(eq(workers.id, workerId)).get();
      // After a successful redelivery the reaper persists the turn outcome.
      // With no live agent snapshot available it lands on "idle" — the turn
      // resolved, so the worker must not stay "working" (that's what caused
      // the endless re-reap loop) nor stay at the transient "stuck".
      expect(after?.status).toBe("idle");
      expect(mockAskAgent).toHaveBeenCalledWith(
        workerId,
        "continue",
        undefined,
        { expectedTurnGeneration: 0 },
      );
    } finally {
      if (prev === undefined) delete process.env.OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS;
      else process.env.OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS = prev;
    }

    void FIVE_MIN_MS;
  });
});
