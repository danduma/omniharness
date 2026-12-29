import { and, eq, inArray } from "drizzle-orm";
import { db, dbClient } from "@/server/db";
import { messages, queuedConversationMessages, recoveryIncidents, runs, workers } from "@/server/db/schema";
import { emitNamedEvent } from "@/server/events/named-events";
import { providerQuotaNoticeText } from "@/server/quota/reset-parser";
import { redactGoalErrorMessage } from "@/server/runs/goal-errors";
import { isRuntimeAgentMissingError } from "@/server/workers/runtime-agent-adoption";

type RunRecord = typeof runs.$inferSelect;
type WorkerRecord = typeof workers.$inferSelect;

type ActiveGoalLease = { runId: string; goalId: string; workerId: string };

export type GoalContinuationDependencies = {
  /** Goals the agent has been given and is still working on. */
  listPursuedGoals(): Promise<ActiveGoalLease[]>;
  loadRun(runId: string): Promise<RunRecord | undefined>;
  loadWorker(workerId: string): Promise<WorkerRecord | undefined>;
  /** True while a message for the run is still on its way to the worker. */
  hasUndeliveredMessages(runId: string): Promise<boolean>;
  hasResumableQuotaIncident(runId: string): Promise<boolean>;
  /** True while recovery owns the run: an incident that is not yet resolved. */
  hasOpenRecoveryIncident(runId: string): Promise<boolean>;
  /** Resolves with the runtime agent; rejects when the runtime has none. */
  getAgent(workerId: string): Promise<{ state: string }>;
  sendContinuation(runId: string, content: string): Promise<unknown>;
  now(): number;
};

/**
 * Sent to an agent whose process ended while its goal was still being pursued.
 * The resumed session has the transcript but none of the background state the
 * agent was waiting on, which is why it has to look again before continuing.
 */
export const GOAL_CONTINUATION_PROMPT = [
  "[OmniHarness] Your previous agent process stopped (a restart, crash or power loss) while your goal was still active, and this session was resumed automatically.",
  "Background tasks and monitors from before the stop are gone, so no notification from them will arrive. Detached processes you launched may still be running, or may have died with the machine.",
  "Check the real state of that work (processes, logs, git), restart or re-monitor whatever is still needed, and continue pursuing the goal.",
].join(" ");

/** One continuation per run in this window, so an agent that dies on every resume cannot loop. */
const CONTINUATION_COOLDOWN_MS = 10 * 60_000;
/**
 * Goals the agent finished without reporting it stay `pursuing`. Leaving
 * conversations idle this long alone keeps a restart from reviving them.
 */
const MAX_IDLE_MS = 24 * 60 * 60_000;
const BUSY_WORKER_STATUSES = new Set(["starting", "working", "running", "busy", "recovering", "stuck"]);
const SKIPPED_WORKER_STATUSES = new Set(["cancelled", "canceled", "cred-exhausted"]);

function normalizedStatus(value: string | null | undefined) {
  return String(value ?? "").trim().toLowerCase().split(":")[0]?.trim() ?? "";
}

function lastActivityMs(run: RunRecord, worker: WorkerRecord) {
  const stamps = [run.lastActivityAt, worker.updatedAt]
    .map((value) => (value instanceof Date ? value.getTime() : NaN))
    .filter(Number.isFinite);
  return stamps.length > 0 ? Math.max(...stamps) : 0;
}

const defaultDependencies: GoalContinuationDependencies = {
  async listPursuedGoals() {
    // Claude never reports goal status, so a goal it took through `/goal` stays
    // `pending` for its whole life. One the agent has not been given yet (no
    // `control_method`) belongs to `deliverPendingGoalControls`.
    const result = await dbClient.execute(
      `SELECT run_id, goal_id, worker_id FROM run_goals
       WHERE status IN ('pending', 'pursuing') AND visible = 1
         AND worker_id IS NOT NULL AND control_method IS NOT NULL`,
    );
    return result.rows.map((row) => ({
      runId: String(row.run_id),
      goalId: String(row.goal_id),
      workerId: String(row.worker_id),
    }));
  },
  loadRun: (runId) => db.select().from(runs).where(eq(runs.id, runId)).get(),
  loadWorker: (workerId) => db.select().from(workers).where(eq(workers.id, workerId)).get(),
  async hasUndeliveredMessages(runId) {
    const queued = await db.select({ id: queuedConversationMessages.id }).from(queuedConversationMessages).where(and(
      eq(queuedConversationMessages.runId, runId),
      eq(queuedConversationMessages.status, "pending"),
    )).limit(1).get();
    if (queued) return true;
    const accepted = await db.select({ id: messages.id }).from(messages).where(and(
      eq(messages.runId, runId),
      inArray(messages.deliveryStatus, ["accepted", "delivering"]),
    )).limit(1).get();
    return Boolean(accepted);
  },
  async hasResumableQuotaIncident(runId) {
    const { hasResumableQuotaIncident } = await import("@/server/quota/worker-resume");
    return hasResumableQuotaIncident(runId);
  },
  async hasOpenRecoveryIncident(runId) {
    const incident = await db.select({ id: recoveryIncidents.id }).from(recoveryIncidents).where(and(
      eq(recoveryIncidents.runId, runId),
      inArray(recoveryIncidents.status, ["open", "recovering", "needs_user", "failed"]),
    )).limit(1).get();
    return Boolean(incident);
  },
  async getAgent(workerId) {
    const { getAgent } = await import("@/server/bridge-client");
    return getAgent(workerId, { retryIndefinitely: false });
  },
  async sendContinuation(runId, content) {
    const { sendConversationMessage } = await import("@/server/conversations/send-message");
    // A plain send, not a queued one: the continuation only goes to a stopped
    // or errored agent, and the queue never drains into an errored worker, so
    // a queued continuation sat `pending` forever (6ddc42267f3d). A plain send
    // resumes the saved session and still falls back to the queue if the agent
    // turns out to be busy.
    return sendConversationMessage({ runId, content, busyAction: null });
  },
  now: () => Date.now(),
};

export { defaultDependencies as defaultContinuationDependencies };

const lastContinuationAt = new Map<string, number>();

/**
 * Continue goals whose agent process is gone.
 *
 * A goal is pursued by an agent process the runtime owns. When that process
 * ends without the user stopping it (a runner restart, a crash, the machine
 * losing power) nothing else ever starts the agent's next turn: the resumed
 * session only runs when someone sends it a message, so the goal sat stalled
 * until the user came back and asked why it stopped. This sweep sends that
 * message instead.
 *
 * Only a missing agent counts as stopped. An agent that is alive and idle is
 * waiting for its own background work, and the runtime keeps it alive for
 * exactly that reason, so it is left alone.
 */
export async function continueStalledGoals(
  dependencies: GoalContinuationDependencies = defaultDependencies,
) {
  const goals = await dependencies.listPursuedGoals();
  let continued = 0;
  for (const goal of goals) {
    if (await continueStalledGoal(goal, dependencies)) continued += 1;
  }
  return { continued };
}

export type StoppedWorkerDependencies = Omit<GoalContinuationDependencies, "listPursuedGoals" | "sendContinuation">;

/**
 * Continue the goal of an agent the stuck-worker reaper just replaced.
 *
 * The replacement is alive and idle, which the sweep above reads as "waiting
 * for its own background work". It is not: the hung turn and everything it was
 * waiting on were torn down, so without this the goal stops there for good.
 */
export async function continueReapedGoal(
  workerId: string,
  dependencies: GoalContinuationDependencies = defaultDependencies,
) {
  const goal = (await dependencies.listPursuedGoals()).find((candidate) => candidate.workerId === workerId);
  if (!goal || isContinuationCoolingDown(goal.runId, dependencies.now())) return false;
  const found = await findReachableWorker(goal, dependencies);
  if (!found || found.agentState === "active") return false;
  return sendGoalContinuation(goal, found.worker, dependencies);
}

/**
 * The worker, when its agent process is gone and a continuation may be sent to
 * it now; null otherwise. Shared by every sweep that resumes a stopped agent,
 * so they agree on what counts as stopped and share one cooldown per run.
 */
export async function findContinuableStoppedWorker(
  lease: { runId: string; workerId: string },
  dependencies: StoppedWorkerDependencies,
) {
  if (isContinuationCoolingDown(lease.runId, dependencies.now())) return null;
  const found = await findReachableWorker(lease, dependencies);
  return found?.agentState === "stopped" ? found.worker : null;
}

export function isContinuationCoolingDown(runId: string, now: number) {
  const lastAttempt = lastContinuationAt.get(runId);
  return lastAttempt !== undefined && now - lastAttempt < CONTINUATION_COOLDOWN_MS;
}

/**
 * The worker and what its agent is doing, when nothing else owns the
 * conversation's next turn; null when something does, or when the runtime
 * cannot say yet.
 */
export async function findReachableWorker(
  lease: { runId: string; workerId: string },
  dependencies: StoppedWorkerDependencies,
): Promise<{ run: RunRecord; worker: WorkerRecord; agentState: "stopped" | "idle" | "active" } | null> {
  const [run, worker] = await Promise.all([
    dependencies.loadRun(lease.runId),
    dependencies.loadWorker(lease.workerId),
  ]);
  if (!run || !worker || worker.runId !== run.id) return null;
  if (!await isContinuable(run, worker, dependencies)) return null;
  try {
    const state = normalizedStatus((await dependencies.getAgent(worker.id)).state);
    const agentState = state === "stopped" || state === "error" ? "stopped" : state === "idle" ? "idle" : "active";
    return { run, worker, agentState };
  } catch (error) {
    // Anything but a definite "no such agent" (the runtime still starting, a
    // dropped connection) is retried on the next sweep.
    return isRuntimeAgentMissingError(error) ? { run, worker, agentState: "stopped" } : null;
  }
}

export function markWorkerContinued(runId: string, now: number) {
  lastContinuationAt.set(runId, now);
}

async function isContinuable(
  run: RunRecord,
  worker: WorkerRecord,
  dependencies: StoppedWorkerDependencies,
) {
  if (run.archivedAt) return false;
  if (run.mode !== "direct" && run.mode !== "commit") return false;
  const runStatus = normalizedStatus(run.status);
  if (runStatus === "cancelled" || runStatus === "canceled" || runStatus === "quota_waiting" || runStatus === "needs_recovery") return false;
  const workerStatus = normalizedStatus(worker.status);
  if (BUSY_WORKER_STATUSES.has(workerStatus) || SKIPPED_WORKER_STATUSES.has(workerStatus)) return false;
  if (!worker.bridgeSessionId?.trim()) return false;
  // An agent that ended on a provider quota notice did not crash; quota
  // recovery resumes it at the reset. The sweep can run before that incident
  // is recorded, and a continuation sent then can only hit the same limit.
  if (providerQuotaNoticeText(worker.lastText)) return false;
  if (dependencies.now() - lastActivityMs(run, worker) > MAX_IDLE_MS) return false;
  if (await dependencies.hasUndeliveredMessages(run.id)) return false;
  if (await dependencies.hasResumableQuotaIncident(run.id)) return false;
  // Recovery owns a run with an open incident. Sending past it queued a
  // continuation that could only fail against the missing agent, and each
  // failure refreshed the worker's activity stamp, so the sweep re-sent one
  // every cooldown for as long as the incident stayed open.
  return !await dependencies.hasOpenRecoveryIncident(run.id);
}

async function continueStalledGoal(goal: ActiveGoalLease, dependencies: GoalContinuationDependencies) {
  const worker = await findContinuableStoppedWorker(goal, dependencies);
  return worker ? sendGoalContinuation(goal, worker, dependencies) : false;
}

async function sendGoalContinuation(
  goal: ActiveGoalLease,
  worker: WorkerRecord,
  dependencies: GoalContinuationDependencies,
) {
  markWorkerContinued(goal.runId, dependencies.now());
  emitNamedEvent({
    kind: "goal.worker_continuation.started",
    runId: goal.runId,
    goalId: goal.goalId,
    workerId: worker.id,
  });
  try {
    await dependencies.sendContinuation(goal.runId, GOAL_CONTINUATION_PROMPT);
    emitNamedEvent({
      kind: "goal.worker_continuation.completed",
      runId: goal.runId,
      goalId: goal.goalId,
      workerId: worker.id,
    });
    return true;
  } catch (error) {
    const reason = redactGoalErrorMessage(error);
    emitNamedEvent({
      kind: "goal.worker_continuation.failed",
      runId: goal.runId,
      goalId: goal.goalId,
      workerId: worker.id,
      reason,
    });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "goal.continuation.failed",
      message: `The goal's agent stopped and could not be resumed automatically: ${reason}`,
      surface: "banner",
      runId: goal.runId,
      workerId: worker.id,
    });
    return false;
  }
}

export function __resetGoalContinuationForTests() {
  lastContinuationAt.clear();
}
