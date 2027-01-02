import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { recoveryIncidents, runs, workers } from "@/server/db/schema";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { emitNamedEvent } from "@/server/events/named-events";
import { recordExecutionEvent } from "@/server/events/execution-event-store";
import { runMilestoneAutoCommit } from "@/server/git/run-auto-commit";
import { openHumanInputEntries } from "@/server/workers/open-human-input";

const ACTIVE_QUOTA_INCIDENT_STATUSES = ["open", "recovering", "needs_user"] as const;

type OutputEntryLike = {
  type?: string | null;
  text?: string | null;
  status?: string | null;
  raw?: unknown;
};

type WorkerOutputSource = {
  workerStatus?: string | null;
  responseText?: string | null;
  renderedOutput?: string | null;
  currentText?: string | null;
  lastText?: string | null;
  outputLog?: string | null;
  outputEntries?: readonly OutputEntryLike[] | null;
  outputEntriesJson?: string | null;
  pendingPermissions?: readonly unknown[] | null;
  pendingElicitations?: readonly unknown[] | null;
};

const ACTIVE_DIRECT_WORKER_STATUSES = new Set(["starting", "working", "stuck", "recovering"]);

function normalizeWorkerStatus(value: string | null | undefined) {
  return value?.trim().toLowerCase().split(":")[0]?.trim() ?? "";
}

function parseOutputEntriesJson(value: string | null | undefined): OutputEntryLike[] {
  if (!value?.trim()) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is OutputEntryLike => {
      return typeof entry === "object" && entry !== null;
    }) : [];
  } catch {
    return [];
  }
}

function visibleEntryText(entries: readonly OutputEntryLike[] | null | undefined) {
  return (entries ?? [])
    .filter((entry) => !entry.type || entry.type === "message")
    .map((entry) => entry.text ?? "")
    .filter((text) => text.trim().length > 0);
}

function latestVisibleEntryText(entries: readonly OutputEntryLike[] | null | undefined) {
  return visibleEntryText(entries).at(-1) ?? "";
}

function firstNonEmptyText(values: ReadonlyArray<string | null | undefined>) {
  return values.find((value) => typeof value === "string" && value.trim().length > 0) ?? "";
}

function entriesHaveOpenHumanInput(entries: readonly OutputEntryLike[]) {
  return openHumanInputEntries(entries, ["permission", "elicitation"]).length > 0;
}

export function directWorkerOutputHasPendingHumanInput(source: WorkerOutputSource) {
  return (
    (source.pendingPermissions?.length ?? 0) > 0
    || (source.pendingElicitations?.length ?? 0) > 0
    || entriesHaveOpenHumanInput(source.outputEntries ?? [])
    || entriesHaveOpenHumanInput(parseOutputEntriesJson(source.outputEntriesJson))
  );
}

// Trailing "?", tolerating closing quotes/brackets and trailing punctuation.
const QUESTION_TAIL_PATTERN = /\?["'”’)\]]*[.\s]*$/;
const OPTIONAL_FOLLOW_UP_OFFER_PATTERN = /(?:^|[.!]\s+)(?:do you want me to|would you like me to|want me to)\b[^?]*\?["'”’)\]]*[.\s]*$/i;

function lastNonEmptyLine(text: string) {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
}

function endsWithQuestion(text: string) {
  const lastLine = lastNonEmptyLine(text);
  return Boolean(lastLine && QUESTION_TAIL_PATTERN.test(lastLine));
}

function endsWithOptionalFollowUpOffer(text: string) {
  const lastLine = lastNonEmptyLine(text);
  return Boolean(lastLine && OPTIONAL_FOLLOW_UP_OFFER_PATTERN.test(lastLine));
}

/**
 * A worker can block on the user without ever raising a structured permission
 * or elicitation — it just asks in prose and goes idle. Treating that as "done"
 * marks the conversation finished in the UI while the worker is in fact waiting
 * for an answer, so the question is never surfaced and never answered.
 */
export function directWorkerOutputAsksBlockingQuestion(source: WorkerOutputSource) {
  // Deliberately entry-derived only. `outputLog`/`lastText` on a persisted
  // worker row are stale prose that outlive the turn, and reconciling an
  // already-finished conversation off them would flip it back to awaiting_user
  // forever. Message entries only exist for a turn that actually just spoke.
  const latestText = firstNonEmptyText([
    latestVisibleEntryText(source.outputEntries),
    latestVisibleEntryText(parseOutputEntriesJson(source.outputEntriesJson)),
  ]);

  return endsWithQuestion(latestText) && !endsWithOptionalFollowUpOffer(latestText);
}

export function resolveDirectRunStatusFromWorkerOutput(source: WorkerOutputSource) {
  if (directWorkerOutputHasPendingHumanInput(source)) {
    return "awaiting_user";
  }

  // A quota-blocked worker is idle, but the conversation is emphatically not
  // finished — it is parked waiting for the provider window to reopen. Letting
  // it fall through to "done" below silently cleared the run out of
  // `quota_waiting`, which hid the "waiting for quota reset" banner and (until
  // recovery stopped keying off `runs.status`) stranded the resume entirely.
  if (normalizeWorkerStatus(source.workerStatus) === "cred-exhausted") {
    return "quota_waiting";
  }

  if (ACTIVE_DIRECT_WORKER_STATUSES.has(normalizeWorkerStatus(source.workerStatus))) {
    return "running";
  }

  // Only once the worker has stopped: a question mid-turn is just narration.
  return directWorkerOutputAsksBlockingQuestion(source) ? "awaiting_user" : "done";
}

/**
 * Whether an active `quota_exhausted` incident, rather than worker output,
 * decides the run's status.
 *
 * `recovering` covers the seconds between claiming the incident and the saved
 * session coming back. A manual retry can start from a worker that is already
 * `idle`, and reading that as a finished conversation settled the run as `done`
 * mid-resume, which then discarded the resume as late (session 8a95a4a0aee3).
 * A worker that is already active again is past that window.
 */
export function quotaIncidentOwnsRunStatus(args: {
  incidentStatus: string;
  runStatus: string;
  workerStatus: string | null | undefined;
}) {
  const workerStatus = normalizeWorkerStatus(args.workerStatus);
  return args.incidentStatus === "needs_user"
    || args.runStatus === "quota_waiting"
    || workerStatus === "cred-exhausted"
    || (
      args.incidentStatus === "recovering"
      && args.runStatus === "running"
      && !ACTIVE_DIRECT_WORKER_STATUSES.has(workerStatus)
    );
}

function isCancelledStatus(status: string | null | undefined) {
  const normalized = normalizeWorkerStatus(status);
  return normalized === "cancelled" || normalized === "canceled";
}

export async function updateDirectRunStatusFromWorkerOutput(args: WorkerOutputSource & {
  runId: string;
  workerId?: string | null;
}) {
  const run = await db.select().from(runs).where(eq(runs.id, args.runId)).get();
  if (!run || (run.mode !== "direct" && run.mode !== "commit")) {
    return null;
  }

  if (args.workerId) {
    const runWorkers = await db.select({ id: workers.id, status: workers.status })
      .from(workers)
      .where(eq(workers.runId, args.runId))
      .orderBy(desc(workers.createdAt), desc(workers.workerNumber), desc(workers.id));
    // Same choice as `selectConversationWorker`: a cancelled worker only owns the
    // run when nothing else is left. A retry can resume an older worker after a
    // failed edit left a newer cancelled one behind, and going by age alone would
    // then ignore every finished turn and leave the conversation busy forever.
    const currentWorker = runWorkers.find((worker) => !isCancelledStatus(worker.status)) ?? runWorkers[0];
    const sourceWorker = runWorkers.find((worker) => worker.id === args.workerId);
    const sourceWorkerCancelled = isCancelledStatus(sourceWorker?.status);
    // A cancelled worker's terminal snapshot is only stale when something else
    // already owns the run's status: a newer worker that replaced it, or a stop
    // the user already recorded on the run itself (that path writes `cancelled`
    // directly, and this is what keeps a later sync from relabelling it `done`).
    // A run still marked running whose newest worker was cancelled has nothing
    // left to produce output, so let its status settle instead of leaving the
    // conversation busy forever.
    const runStatus = run.status.trim().toLowerCase();
    const runAlreadyCancelled = runStatus === "cancelled" || runStatus === "canceled";
    if (currentWorker && ((sourceWorkerCancelled && runAlreadyCancelled) || currentWorker.id !== args.workerId)) {
      const attemptedStatus = resolveDirectRunStatusFromWorkerOutput(args);
      const reason = sourceWorkerCancelled ? "worker_cancelled" : "newer_worker_owns_run";
      emitNamedEvent({
        kind: "worker.stale_status_ignored",
        runId: args.runId,
        workerId: args.workerId,
        currentWorkerId: currentWorker.id,
        attemptedStatus,
        reason,
      });
      await recordExecutionEvent({
        runId: args.runId,
        workerId: args.workerId,
        planItemId: null,
        eventType: "stale_direct_worker_status_ignored",
        details: {
          summary: `Ignored a status update from superseded worker ${args.workerId}.`,
          currentWorkerId: currentWorker.id,
          attemptedStatus,
          retainedStatus: run.status,
          reason,
        },
      });
      return run.status;
    }
  }

  const quotaIncident = await db.select({ id: recoveryIncidents.id, status: recoveryIncidents.status })
    .from(recoveryIncidents)
    .where(and(
      eq(recoveryIncidents.runId, args.runId),
      eq(recoveryIncidents.kind, "quota_exhausted"),
      inArray(recoveryIncidents.status, [...ACTIVE_QUOTA_INCIDENT_STATUSES]),
    ))
    .limit(1)
    .get();
  const quotaWorker = args.workerId
    ? await db.select({ status: workers.status }).from(workers).where(eq(workers.id, args.workerId)).get()
    : null;
  if (quotaIncident && quotaIncidentOwnsRunStatus({
    incidentStatus: quotaIncident.status,
    runStatus: run.status,
    workerStatus: quotaWorker?.status,
  })) {
    const normalizedRunStatus = run.status.trim().toLowerCase();
    if (normalizedRunStatus === "cancelled" || normalizedRunStatus === "canceled" || normalizedRunStatus === "done") {
      return run.status;
    }

    const quotaRunStatus = quotaIncident.status === "needs_user" ? "needs_recovery" : "quota_waiting";
    if (run.status !== quotaRunStatus || (quotaRunStatus === "quota_waiting" && (run.failedAt || run.lastError))) {
      const updated = await db.update(runs).set({
        status: quotaRunStatus,
        ...(quotaRunStatus === "quota_waiting" ? { failedAt: null, lastError: null } : {}),
        updatedAt: new Date(),
      }).where(and(
        eq(runs.id, args.runId),
        eq(runs.status, run.status),
      )).returning({ id: runs.id });
      if (updated.length > 0) {
        emitNamedEvent({
          kind: "recovery.quota_wait_preserved",
          runId: args.runId,
          incidentId: quotaIncident.id,
          previousStatus: run.status,
        });
        await recordExecutionEvent({
          runId: args.runId,
          workerId: args.workerId ?? null,
          planItemId: null,
          eventType: "quota_wait_preserved",
          details: {
            summary: "Kept quota recovery authoritative over a stale direct-run status.",
            incidentId: quotaIncident.id,
            previousStatus: run.status,
          },
        });
        notifyEventStreamSubscribers();
      }
    }
    return quotaRunStatus;
  }

  const nextStatus = resolveDirectRunStatusFromWorkerOutput(args);
  const now = new Date();
  if (run.status !== nextStatus || run.failedAt || run.lastError) {
    await db.update(runs).set({
      status: nextStatus,
      failedAt: null,
      lastError: null,
      updatedAt: now,
    }).where(eq(runs.id, args.runId));
  }

  if (nextStatus === "awaiting_user" && run.status !== "awaiting_user") {
    emitNamedEvent({
      kind: "conversation.awaiting_user",
      runId: args.runId,
      workerId: args.workerId ?? undefined,
      reason: "worker_requested_input",
    });
    await recordExecutionEvent({
      runId: args.runId,
      workerId: args.workerId ?? null,
      planItemId: null,
      eventType: "direct_worker_awaiting_user",
      details: { reason: "worker_requested_input" },
      createdAt: now,
    });
  } else if (run.mode === "direct" && nextStatus === "done" && run.status !== "done") {
    await runMilestoneAutoCommit(args.runId);
    notifyEventStreamSubscribers();
  } else if (nextStatus !== run.status || run.failedAt || run.lastError) {
    notifyEventStreamSubscribers();
  }

  return nextStatus;
}

export async function updateDirectRunAwaitingUserInputIfRequested(args: WorkerOutputSource & {
  runId: string;
  workerId?: string | null;
}) {
  if (!directWorkerOutputHasPendingHumanInput(args)) {
    return false;
  }

  await updateDirectRunStatusFromWorkerOutput(args);
  return true;
}
