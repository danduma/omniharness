import { and, asc, eq, inArray } from "drizzle-orm";
import { askAgent, cancelAgentTurn, getAgent, steerAgentTurn } from "@/server/bridge-client";
import { isPromptNotAcceptedError } from "@/server/bridge-client/retry";
import { db } from "@/server/db";
import { messages, queuedConversationMessages, recoveryIncidents, runs, workers } from "@/server/db/schema";
import { recordExecutionEvent } from "@/server/events/execution-event-store";
import { emitNamedEvent } from "@/server/events/named-events";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { reconcileRunRecovery } from "@/server/runs/recovery-reconciler";
import { appendAttachmentContext, normalizeChatAttachments, resolveImageAttachments, type ChatAttachment } from "@/lib/chat-attachments";
import { getAppDataPath } from "@/server/app-root";
import { normalizeWorkerType } from "@/shared/worker-types";
import { withAgentOutputHeld } from "@/server/workers/output-store";
import { appendUserInputOnDelivery } from "@/server/workers/stream-writer";
import { persistRunFailure } from "@/server/runs/failures";
import { persistWorkerSnapshot } from "@/server/workers/snapshots";
import { serializeMessageRecord } from "./message-records";
import { serializeQueuedConversationMessage } from "./queued-message-records";
import {
  createQueuedConversationMessage,
  drainQueuedWorkerMessages,
  errorMessage,
  getLatestRunWorker,
  isAgentBusyError,
  isAgentNotFoundError,
  isCancelledWorkerStatus,
  isEmptyQueuedWorkerOutputError,
  persistDeliveredWorkerResponse,
  selectPendingWorkerElicitation,
  sendQueuedConversationMessageNowUnlocked,
} from "./queued-messages";
import { waitForConcurrentAgentStart } from "@/server/workers/runtime-agent-adoption";
import {
  abortWorkerTurn,
  advanceWorkerTurnGeneration,
  beginConversationRecoveryPreemption,
  finishConversationRecoveryPreemption,
  hasLiveWorkerTurn,
  isWorkerTurnAbortedError,
  isWorkerTurnSupersededError,
  isWorkerTurnGenerationCurrent,
  readWorkerTurnGeneration,
  runConversationMutation,
  runDetachedFromConversationMutation,
  runWorkerTurn,
  trackConversationBackgroundTask,
} from "./worker-turn-gate";
import { buildSteerWorkerPrompt } from "./direct-worker-prompt";
import { assertRunNotHandoffFenced } from "@/server/handoff/fence";
import {
  isProviderSessionDiagnosticErrorMessage,
  userFacingProviderSessionErrorMessage,
} from "@/server/workers/session-recovery";
import { recreateWorkerFromTranscript } from "@/server/workers/provider-session-recovery";

type RunRecord = typeof runs.$inferSelect;
type WorkerRecord = typeof workers.$inferSelect;
type QueuedRecord = typeof queuedConversationMessages.$inferSelect;

export type InterruptSource = "escape" | "drawer" | "api" | "peer";

export interface InterruptResult {
  ok: true;
  message?: ReturnType<typeof serializeMessageRecord>;
  queuedMessage: ReturnType<typeof serializeQueuedConversationMessage>;
  interruption: {
    /** `injected`: delivered into the running turn, which was not cancelled. */
    status: "delivering" | "deferred" | "injected";
    workerId: string;
    cancelDurationMs: number;
  };
}

const RECOVERY_IN_PROGRESS_MESSAGE = "Worker recovery in progress.";
const RECOVERY_SETTLEMENT_TIMEOUT_MS = 30_000;

function workerTurnSupersededError(workerId: string) {
  return new Error(`Worker turn was superseded by a newer worker turn: ${workerId}`);
}

async function waitForRecoverySettlement(args: {
  runId: string;
  workerId: string;
  generation: number;
}) {
  const deadline = Date.now() + RECOVERY_SETTLEMENT_TIMEOUT_MS;
  while (true) {
    if (!await isWorkerTurnGenerationCurrent(args.workerId, args.generation)) {
      throw workerTurnSupersededError(args.workerId);
    }
    const activeIncident = await db.select({ id: recoveryIncidents.id })
      .from(recoveryIncidents)
      .where(and(
        eq(recoveryIncidents.runId, args.runId),
        eq(recoveryIncidents.workerId, args.workerId),
        inArray(recoveryIncidents.status, ["open", "recovering"]),
      ))
      .get();
    if (!activeIncident) return;
    if (Date.now() >= deadline) {
      throw new Error(`Worker recovery did not finish within ${RECOVERY_SETTLEMENT_TIMEOUT_MS / 1_000} seconds.`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

function refusal(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}

async function queuedRowStatus(messageId: string) {
  const record = await db
    .select({ status: queuedConversationMessages.status })
    .from(queuedConversationMessages)
    .where(eq(queuedConversationMessages.id, messageId))
    .get();
  return record?.status ?? null;
}

function timestampMs(value: Date | string | number | null | undefined) {
  if (value instanceof Date) {
    return value.getTime();
  }
  const parsed = new Date(value ?? 0).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

async function loadRun(runId: string): Promise<RunRecord> {
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run) {
    throw refusal(404, "Conversation not found");
  }
  return run;
}

async function loadQueuedRecord(runId: string, messageId: string): Promise<QueuedRecord> {
  const record = await db
    .select()
    .from(queuedConversationMessages)
    .where(eq(queuedConversationMessages.id, messageId))
    .get();
  if (!record || record.runId !== runId) {
    throw refusal(404, "Queued message not found");
  }
  if (record.status === "delivered") {
    throw refusal(409, "Queued message was already delivered");
  }
  if (record.status === "cancelled") {
    throw refusal(409, "Queued message was cancelled");
  }
  return record;
}

async function selectOldestPendingRecord(runId: string): Promise<QueuedRecord> {
  const records = await db
    .select()
    .from(queuedConversationMessages)
    .where(eq(queuedConversationMessages.runId, runId))
    .orderBy(asc(queuedConversationMessages.createdAt), asc(queuedConversationMessages.id));
  // Escape sends what the user queued; another agent's message is not that.
  const pending = records.find((record) => record.status === "pending" && !record.peerSenderJson);
  if (!pending) {
    emitNamedEvent({
      kind: "queue.interrupt_refused",
      runId,
      workerId: null,
      queuedMessageId: null,
      reason: "no_user_intent",
      source: "escape",
    });
    throw refusal(409, "No queued message to interrupt");
  }
  return pending;
}

async function resolveInterruptWorker(run: RunRecord, record: QueuedRecord): Promise<WorkerRecord | null> {
  const targetWorker = record.targetWorkerId
    ? await db.select().from(workers).where(eq(workers.id, record.targetWorkerId)).get()
    : null;
  if (targetWorker && targetWorker.runId === run.id && !isCancelledWorkerStatus(targetWorker.status)) {
    return targetWorker;
  }
  const latest = await getLatestRunWorker(run.id, record.targetWorkerId);
  if (latest && latest.runId === run.id && !isCancelledWorkerStatus(latest.status)) {
    return latest;
  }
  return null;
}

function isDirectRunMode(mode: string | null | undefined) {
  return mode === "direct" || mode === "commit";
}

function isWorkingAgentSnapshot(snapshot: { state?: string | null } | null | undefined) {
  return (snapshot?.state ?? "").trim().toLowerCase() === "working";
}

async function hasRunningWorkerTurn(workerId: string): Promise<boolean> {
  if (hasLiveWorkerTurn(workerId)) {
    return true;
  }
  const snapshot = await Promise.resolve(getAgent(workerId, { retryIndefinitely: false })).catch(() => null);
  return isWorkingAgentSnapshot(snapshot);
}

async function persistOutputBeforeSteer(args: {
  workerId: string;
  boundaryEntryId: string | null;
  generation: number;
}) {
  if (!args.boundaryEntryId) {
    return;
  }
  const snapshot = await getAgent(args.workerId);
  const entries = snapshot.outputEntries ?? [];
  const boundaryIndex = entries.findIndex((entry) => entry.id === args.boundaryEntryId);
  if (boundaryIndex < 0) {
    return;
  }
  await persistWorkerSnapshot(
    args.workerId,
    { ...snapshot, outputEntries: entries.slice(0, boundaryIndex + 1) },
    { expectedTurnGeneration: args.generation },
  );
}

/**
 * Deliver a steer into the worker's running turn via its native ACP method.
 *
 * The turn is not cancelled, so the provider never records an interruption the
 * model would read as the user rejecting its work. The turn's owner (the
 * request that started it) keeps waiting and persists the reply when the turn
 * settles. AGY transfers the reply to a new prompt RPC inside the same ask.
 */
async function tryInjectSteer(args: {
  run: RunRecord;
  worker: WorkerRecord;
  record: QueuedRecord;
  source: InterruptSource;
  requestedAt: number;
  onHandedOff: () => void;
  /** Told why the running turn did not take the message, before `null` is returned. */
  onNotInjected?: (reason: string) => void;
}): Promise<InterruptResult | null> {
  const { run, worker, record, source, requestedAt } = args;
  const runId = run.id;
  const normalizedAttachments = normalizeChatAttachments(
    record.attachmentsJson ? JSON.parse(record.attachmentsJson) : [],
  );
  const workerContent = appendAttachmentContext(record.content, normalizedAttachments, {
    resolvePath: (storagePath) => getAppDataPath(storagePath),
    imagesInlined: true,
  });
  const imageAttachments = resolveImageAttachments(normalizedAttachments, getAppDataPath);
  const generation = await readWorkerTurnGeneration(worker.id);

  const antigravity = normalizeWorkerType(worker.type) === "antigravity";
  const fallback = async (reason: string) => {
    args.onNotInjected?.(reason);
    emitNamedEvent({
      kind: "queue.interrupt_inject_fallback",
      runId,
      workerId: worker.id,
      queuedMessageId: record.id,
      reason,
      source,
    });
    await recordExecutionEvent({
      runId,
      workerId: worker.id,
      eventType: "queued_message_interrupt_inject_fallback",
      details: {
        summary: source === "peer"
          ? `Could not steer ${worker.id}'s running turn; the agent message stays queued.`
          : `Could not steer ${worker.id}'s running turn; interrupting it instead.`,
        queuedMessageId: record.id,
        reason,
        source,
      },
    });
    return null;
  };

  let outcome: Awaited<ReturnType<typeof steerAgentTurn>>;
  try {
    outcome = await steerAgentTurn(worker.id, workerContent, imageAttachments.length ? imageAttachments : undefined);
  } catch (error) {
    emitNamedEvent({ kind: "error.surfaced", code: "worker.steer.failed", runId, workerId: worker.id, surface: "log", message: errorMessage(error), cause: null });
    outcome = { name: worker.id, outcome: "failed", reason: `request_failed: ${errorMessage(error)}` };
  }
  if (outcome.outcome !== "injected") {
    if (!antigravity) return fallback(outcome.outcome === "failed" ? `failed: ${outcome.reason}` : outcome.reason);
    // AGY's session/cancel kills the whole task tree. Only continue to normal
    // queued delivery when we know no prompt was dispatched.
    const failed = outcome.outcome === "failed";
    const reason = outcome.reason;
    if (failed) {
      await db.update(queuedConversationMessages).set({
        status: "failed",
        lastError: reason,
        updatedAt: new Date(),
      }).where(and(eq(queuedConversationMessages.id, record.id), eq(queuedConversationMessages.status, "delivering")));
    }
    emitNamedEvent({
      kind: "queue.interrupt_delivery_failed", runId, workerId: worker.id, queuedMessageId: record.id,
      reason, deferred: !failed, totalInterruptLatencyMs: Date.now() - requestedAt, source,
    });
    if (!failed) {
      args.onNotInjected?.(reason);
      return null;
    }
    emitNamedEvent({ kind: "error.surfaced", code: "worker.steer.failed", runId, workerId: worker.id, surface: "toast", message: reason });
    notifyEventStreamSubscribers();
    throw refusal(502, reason);
  }

  // The agent has the message. From here on nothing may fall back: a
  // cancel-and-replace would deliver it a second time. Persistence problems
  // are surfaced, but the steer itself succeeded.
  args.onHandedOff();
  const deliveredAt = new Date();
  const userMessage = {
    id: record.id,
    runId,
    role: "user" as const,
    kind: "checkpoint" as const,
    content: record.content,
    attachmentsJson: record.attachmentsJson,
    peerSenderJson: record.peerSenderJson,
    createdAt: deliveredAt,
  };
  try {
    // The worker stream is append-only, so output the agent wrote before the
    // steer must be persisted before the steer's entry; otherwise the steer
    // renders above the text it interrupted.
    await persistOutputBeforeSteer({
      workerId: worker.id,
      boundaryEntryId: outcome.outputBoundaryEntryId ?? null,
      generation,
    });
    await appendUserInputOnDelivery({
      id: userMessage.id,
      runId,
      workerId: worker.id,
      text: record.content,
      deliveredAt,
      attachments: normalizedAttachments.map((attachment) => ({
        id: attachment.id,
        filename: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.size,
        storagePath: attachment.storagePath,
      })),
      expectedTurnGeneration: generation,
    });
    await db.insert(messages).values(userMessage).onConflictDoNothing();
  } catch (error) {
    emitNamedEvent({
      kind: "error.surfaced",
      code: "queue.interrupt.delivery_failed",
      message: `Steer reached the worker but its transcript entry could not be saved: ${errorMessage(error)}`,
      surface: "log",
      runId,
      workerId: worker.id,
      cause: null,
    });
  }
  await db.update(queuedConversationMessages).set({
    action: "steer",
    targetWorkerId: worker.id,
    status: "delivered",
    lastError: null,
    updatedAt: deliveredAt,
    deliveredAt,
  }).where(eq(queuedConversationMessages.id, record.id));

  const totalInterruptLatencyMs = Date.now() - requestedAt;
  emitNamedEvent({
    kind: "queue.interrupt_injected",
    runId,
    workerId: worker.id,
    queuedMessageId: record.id,
    totalInterruptLatencyMs,
    source,
  });
  await recordExecutionEvent({
    runId,
    workerId: worker.id,
    eventType: "queued_message_interrupt_injected",
    details: {
      summary: `Steered ${worker.id}'s running turn without interrupting it.`,
      queuedMessageId: record.id,
      totalInterruptLatencyMs,
      source,
    },
  });
  notifyEventStreamSubscribers();

  return {
    ok: true,
    message: serializeMessageRecord(userMessage),
    queuedMessage: serializeQueuedConversationMessage({
      ...record,
      action: "steer",
      targetWorkerId: worker.id,
      status: "delivered",
      lastError: null,
      updatedAt: deliveredAt,
      deliveredAt,
    }),
    interruption: {
      status: "injected",
      workerId: worker.id,
      cancelDurationMs: 0,
    },
  };
}

/**
 * Claims the row before anything slow happens. The worker can take many
 * seconds to answer on an overloaded machine; leaving the row `pending` until
 * then listed a message that was already going out as queued and editable.
 * Every exit that did not hand the message over gives the claim back.
 */
async function interruptAndDeliver(args: {
  run: RunRecord;
  record: QueuedRecord;
  source: InterruptSource;
  /** The caller created the row already claimed for this delivery. */
  createdClaimed?: boolean;
}): Promise<InterruptResult> {
  const { run, record, source } = args;
  const runId = run.id;
  // A row found in `delivering` belongs to another delivery that may be mid-send.
  // Requeueing it on our failure would send the message twice.
  const ownsClaim = args.createdClaimed || record.status !== "delivering";
  if (record.status !== "delivering") {
    const claimed = await db.update(queuedConversationMessages).set({
      status: "delivering",
      updatedAt: new Date(),
    }).where(and(
      eq(queuedConversationMessages.id, record.id),
      eq(queuedConversationMessages.status, record.status),
    )).returning({ id: queuedConversationMessages.id }).get();
    if (!claimed) {
      emitNamedEvent({
        kind: "queue.interrupt_refused",
        runId,
        workerId: record.targetWorkerId ?? null,
        queuedMessageId: record.id,
        reason: "no_longer_pending",
        source,
      });
      throw refusal(409, "Queued message is no longer pending");
    }
    notifyEventStreamSubscribers();
  }

  let handedOff = false;
  try {
    return await deliverClaimedInterrupt({ ...args, onHandedOff: () => { handedOff = true; } });
  } catch (error) {
    if (ownsClaim && !handedOff) {
      const status = record.status === "failed" ? "failed" : "pending";
      const released = await db.update(queuedConversationMessages).set({
        status,
        lastError: record.lastError,
        updatedAt: new Date(),
      }).where(and(
        eq(queuedConversationMessages.id, record.id),
        eq(queuedConversationMessages.status, "delivering"),
      )).returning({ id: queuedConversationMessages.id }).get();
      if (released) {
        emitNamedEvent({
          kind: "queue.interrupt_released",
          runId,
          queuedMessageId: record.id,
          status,
          reason: errorMessage(error),
          source,
        });
        notifyEventStreamSubscribers();
      }
    }
    throw error;
  }
}

/**
 * Core control-plane flow shared by every interrupt entry point:
 * cancel the active turn, advance the worker turn fence into a delivery-safe
 * state, then deliver exactly one queued user message through the unified
 * worker stream. Emits named + execution events for every decision.
 */
async function deliverClaimedInterrupt(args: {
  run: RunRecord;
  record: QueuedRecord;
  source: InterruptSource;
  /** Called once the worker (or its background delivery) owns the message. */
  onHandedOff: () => void;
}): Promise<InterruptResult> {
  const { run, record, source, onHandedOff } = args;
  const runId = run.id;
  const requestedAt = Date.now();

  emitNamedEvent({
    kind: "queue.interrupt_requested",
    runId,
    workerId: record.targetWorkerId ?? null,
    queuedMessageId: record.id,
    source,
  });
  await recordExecutionEvent({
    runId,
    workerId: record.targetWorkerId ?? null,
    eventType: "queued_message_interrupt_requested",
    details: {
      summary: "User requested an interrupt-and-send for a queued message.",
      queuedMessageId: record.id,
      source,
    },
  });

  const worker = await resolveInterruptWorker(run, record);
  if (!worker) {
    emitNamedEvent({
      kind: "queue.interrupt_refused",
      runId,
      workerId: record.targetWorkerId ?? null,
      queuedMessageId: record.id,
      reason: "worker_missing",
      source,
    });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "queue.interrupt.refused",
      message: "No active worker is available to interrupt.",
      surface: "toast",
      runId,
    });
    throw refusal(409, "No active worker is available to interrupt");
  }

  // Prefer delivering the steer into the running turn.
  if (isDirectRunMode(run.mode) && await hasRunningWorkerTurn(worker.id)) {
    const injected = await withAgentOutputHeld(worker.id, () => (
      tryInjectSteer({ run, worker, record, source, requestedAt, onHandedOff })
    ));
    if (injected) {
      return injected;
    }
  }
  if (normalizeWorkerType(worker.type) === "antigravity") {
    const result = await sendQueuedConversationMessageNowUnlocked({ runId, messageId: record.id, alreadyClaimed: true });
    return {
      ...result,
      ok: true,
      interruption: {
        status: result.queuedMessage.status === "pending" ? "deferred" : "delivering",
        workerId: worker.id, cancelDurationMs: 0,
      },
    };
  }

  // Fallback: steer is cancel-and-replace, and it must be instant. Two rules make it so:
  //
  //   1. The local abort releases the runner request. Tripping the turn's signal
  //      tears down its in-flight request here and now; it needs no cooperation
  //      from an agent that may be wedged.
  //   2. `session/cancel` is best-effort. It tells the agent to stop the work it
  //      is doing, which is worth sending, but awaiting it put a possibly
  //      unbounded round trip on the user's critical path — a wedged adapter
  //      used to block the steer button indefinitely, and a failed cancel
  //      refused the steer outright with a 502. Delivery waits in the background
  //      for provider settlement; a failed cancel requires a fresh process.
  const cancelStartedAt = Date.now();
  const abortedLiveTurn = abortWorkerTurn(worker.id, "user steer");
  const agentCancelSettled = Promise.resolve()
    .then(() => cancelAgentTurn(worker.id))
    .then(() => true)
    .catch(async (error) => {
      await recordExecutionEvent({
        runId,
        workerId: worker.id,
        eventType: "queued_message_interrupt_cancel_best_effort_failed",
        details: {
          summary: `Agent-side cancel for ${worker.id} failed after the turn was already aborted locally.`,
          queuedMessageId: record.id,
          error: errorMessage(error),
          source,
        },
      });
      emitNamedEvent({ kind: "error.surfaced", code: "worker.cancel.failed", runId, workerId: worker.id, surface: "log", message: errorMessage(error), cause: null });
      return false;
    });
  const cancelDurationMs = Date.now() - cancelStartedAt;

  // Advance the fence and reset persisted worker state into a delivery-safe
  // shape in one mutation so immediate delivery cannot observe stale `working`.
  const cancelledAt = new Date();
  const generation = await advanceWorkerTurnGeneration(worker.id, {
    status: "idle",
    clearCurrentText: true,
    updatedAt: cancelledAt,
  });

  emitNamedEvent({
    kind: "queue.interrupt_cancelled_turn",
    runId,
    workerId: worker.id,
    queuedMessageId: record.id,
    cancelDurationMs,
    source,
  });
  await recordExecutionEvent({
    runId,
    workerId: worker.id,
    eventType: "queued_message_turn_cancelled",
    details: {
      summary: `Interrupted the active turn for ${worker.id}.`,
      queuedMessageId: record.id,
      cancelDurationMs,
      abortedLiveTurn,
      source,
    },
  });

  // Mark the row delivering and move the run back into an active state.
  const startedAt = new Date();
  await db.update(queuedConversationMessages).set({
    action: "steer",
    targetWorkerId: worker.id,
    status: "delivering",
    lastError: null,
    updatedAt: startedAt,
  }).where(eq(queuedConversationMessages.id, record.id));
  await db.update(runs).set({
    status: "running",
    failedAt: null,
    lastError: null,
    updatedAt: startedAt,
  }).where(eq(runs.id, runId));

  emitNamedEvent({
    kind: "queue.interrupt_delivery_started",
    runId,
    workerId: worker.id,
    queuedMessageId: record.id,
    totalInterruptLatencyMs: Date.now() - requestedAt,
    source,
  });
  notifyEventStreamSubscribers();

  const normalizedAttachments = normalizeChatAttachments(
    record.attachmentsJson ? JSON.parse(record.attachmentsJson) : [],
  );
  const workerContent = appendAttachmentContext(record.content, normalizedAttachments, {
    resolvePath: (storagePath) => getAppDataPath(storagePath),
    imagesInlined: true,
  });

  const userMessage = {
    id: record.id,
    runId,
    role: "user" as const,
    kind: "checkpoint" as const,
    content: record.content,
    attachmentsJson: record.attachmentsJson,
    peerSenderJson: record.peerSenderJson,
    createdAt: startedAt,
  };

  onHandedOff();
  trackConversationBackgroundTask(
    deliverInterruptedQueuedMessage({
      run,
      worker,
      record,
      userMessage,
      workerContent,
      attachments: normalizedAttachments,
      generation,
      agentCancelSettled,
      source,
      requestedAt,
    }).catch((error) => {
      if (isWorkerTurnSupersededError(error) || isWorkerTurnAbortedError(error)) {
        return;
      }
      console.error("Queued message interrupt delivery failed:", error);
    }),
    { runId },
  );

  return {
    ok: true,
    message: serializeMessageRecord(userMessage),
    queuedMessage: serializeQueuedConversationMessage({
      ...record,
      action: "steer",
      targetWorkerId: worker.id,
      status: "delivering",
      lastError: null,
      updatedAt: startedAt,
      deliveredAt: null,
    }),
    interruption: {
      status: "delivering",
      workerId: worker.id,
      cancelDurationMs,
    },
  };
}

async function deliverInterruptedQueuedMessage(args: {
  run: RunRecord;
  worker: WorkerRecord;
  record: QueuedRecord;
  userMessage: {
    id: string;
    runId: string;
    role: "user";
    kind: "checkpoint";
    content: string;
    attachmentsJson: string | null;
    peerSenderJson: string | null;
    createdAt: Date;
  };
  workerContent: string;
  attachments: ChatAttachment[];
  generation: number;
  agentCancelSettled: Promise<boolean>;
  source: InterruptSource;
  requestedAt: number;
}) {
  const { run, worker, record, userMessage, workerContent, attachments, generation, agentCancelSettled, source, requestedAt } = args;
  const runId = run.id;

  /**
   * A stale terminal write must never overwrite a newer interrupt delivery or a
   * row the user cancelled mid-flight, so every terminal mutation re-checks the
   * row status and the turn fence.
   *
   * Bailing out used to just `return`, which left the row in `delivering`
   * forever — a state nothing else ever resolves. So a superseded delivery is
   * released here instead:
   *
   * - `reachedAgent: false` — the agent never took the prompt, so the row goes
   *   back to `pending`: the message is still queued, visible, and retryable.
   *   Its `messages` row shares the queue row's id, so it is removed first or
   *   the retry could not insert it again. The stream entry dedups by id.
   * - `reachedAgent: true` — sending it again would deliver it twice. The row
   *   is closed as delivered and the supersede is recorded.
   */
  const releaseSupersededRow = async (reachedAgent: boolean) => {
    if (await queuedRowStatus(record.id) !== "delivering") {
      return;
    }
    const now = new Date();
    if (!reachedAgent) {
      await db.delete(messages).where(eq(messages.id, userMessage.id));
    }
    await db.update(queuedConversationMessages).set({
      status: reachedAgent ? "delivered" : "pending",
      lastError: null,
      updatedAt: now,
      ...(reachedAgent ? { deliveredAt: now } : {}),
    }).where(eq(queuedConversationMessages.id, record.id));
    await recordExecutionEvent({
      runId,
      workerId: worker.id,
      eventType: "queued_message_interrupt_superseded",
      details: {
        summary: reachedAgent
          ? `A newer turn took over after ${worker.id} already received this message.`
          : `Requeued the message for ${worker.id} because a newer turn took over before the agent accepted it.`,
        queuedMessageId: record.id,
        reachedAgent,
        source,
      },
    });
  };

  const isStillCurrent = async () => {
    if (await queuedRowStatus(record.id) !== "delivering") {
      return false;
    }
    if (await isWorkerTurnGenerationCurrent(worker.id, generation)) {
      return true;
    }
    await releaseSupersededRow(promptSent);
    return false;
  };

  let promptSent = false;

  try {
    // The API has already returned, so waiting here does not hold up the UI.
    // Starting the replacement request before the provider confirms the old
    // cancellation lets the late cancel or late output hit the new turn.
    const cancellationSettled = await agentCancelSettled;
    await runWorkerTurn(worker.id, async () => {
      if (!(await isStillCurrent())) {
        notifyEventStreamSubscribers();
        return;
      }

      const workerClaimed = await db.update(workers).set({
        status: "working",
        updatedAt: new Date(),
      }).where(and(
        eq(workers.id, worker.id),
        eq(workers.turnGeneration, generation),
      )).returning({ id: workers.id }).get();
      if (!workerClaimed) {
        await releaseSupersededRow(false);
        return;
      }

      const deliveredAt = new Date();
      await appendUserInputOnDelivery({
        id: userMessage.id,
        runId,
        workerId: worker.id,
        text: record.content,
        deliveredAt,
        attachments: attachments.map((attachment) => ({
          id: attachment.id,
          filename: attachment.name,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.size,
          storagePath: attachment.storagePath,
        })),
        expectedTurnGeneration: generation,
      });
      if (!(await isStillCurrent())) {
        notifyEventStreamSubscribers();
        return;
      }
      await db.insert(messages).values(userMessage);
      notifyEventStreamSubscribers();

      if (!(await isStillCurrent())) {
        notifyEventStreamSubscribers();
        return;
      }

      let workerPrompt = buildSteerWorkerPrompt(workerContent);
      if (!cancellationSettled) {
        const currentWorker = await db.select().from(workers).where(eq(workers.id, worker.id)).get();
        const recreated = await recreateWorkerFromTranscript({
          run,
          worker: currentWorker ?? worker,
          nextUserPrompt: workerPrompt,
          source: "steer",
          reason: "provider_cancellation_failed",
          expectedTurnGeneration: generation,
        });
        workerPrompt = recreated.replayPrompt;
      }
      const imageAttachments = resolveImageAttachments(attachments, getAppDataPath);
      let response;
      promptSent = true;
      try {
        response = imageAttachments.length
          ? await askAgent(worker.id, workerPrompt, imageAttachments)
          : await askAgent(worker.id, workerPrompt);
      } catch (error) {
        if (!isProviderSessionDiagnosticErrorMessage(errorMessage(error))) {
          throw error;
        }

        const currentWorker = await db.select().from(workers).where(eq(workers.id, worker.id)).get();
        const recreated = await recreateWorkerFromTranscript({
          run,
          worker: currentWorker ?? worker,
          nextUserPrompt: workerPrompt,
          source: "steer",
          reason: "provider_session_diagnostic_after_steer",
          expectedTurnGeneration: generation,
        });
        await db.update(workers).set({
          status: "working",
          updatedAt: new Date(),
        }).where(and(
          eq(workers.id, worker.id),
          eq(workers.turnGeneration, generation),
        ));
        response = imageAttachments.length
          ? await askAgent(worker.id, recreated.replayPrompt, imageAttachments)
          : await askAgent(worker.id, recreated.replayPrompt);
      }
      const finishedAt = new Date();

      // Before any terminal persistence, confirm a newer interrupt has not
      // superseded this delivery and the row was not cancelled.
      if (!(await isStillCurrent())) {
        notifyEventStreamSubscribers();
        return;
      }

      await persistDeliveredWorkerResponse({
        run: { id: runId, mode: run.mode },
        workerId: worker.id,
        response,
        deliveredAt: finishedAt,
        userInputEntryId: userMessage.id,
        expectedTurnGeneration: generation,
      });

      if (!(await isStillCurrent())) {
        notifyEventStreamSubscribers();
        return;
      }

      await db.update(queuedConversationMessages).set({
        status: "delivered",
        lastError: null,
        updatedAt: finishedAt,
        deliveredAt: finishedAt,
      }).where(eq(queuedConversationMessages.id, record.id));
      await recordExecutionEvent({
        runId,
        workerId: worker.id,
        eventType: "queued_message_interrupt_delivered",
        details: {
          summary: `Delivered interrupted queued message to ${worker.id}.`,
          queuedMessageId: record.id,
          source,
        },
      });
      emitNamedEvent({
        kind: "queue.interrupt_delivery_finished",
        runId,
        workerId: worker.id,
        queuedMessageId: record.id,
        totalInterruptLatencyMs: Date.now() - requestedAt,
        source,
      });
      notifyEventStreamSubscribers();
    });
  } catch (error) {
    // A superseded turn lost a race; an aborted turn was stopped on purpose.
    // Neither is a delivery failure, and reporting them as one puts a red error
    // on the conversation every time the user presses stop or steers again.
    if (isWorkerTurnSupersededError(error) || isWorkerTurnAbortedError(error)) {
      await releaseSupersededRow(promptSent && !isPromptNotAcceptedError(error));
      notifyEventStreamSubscribers();
      return;
    }
    await handleInterruptDeliveryError({ run, worker, record, userMessage, error, generation, source, requestedAt });
  }
}

async function handleInterruptDeliveryError(args: {
  run: RunRecord;
  worker: WorkerRecord;
  record: QueuedRecord;
  userMessage: { id: string; createdAt: Date };
  error: unknown;
  generation: number;
  source: InterruptSource;
  requestedAt: number;
}) {
  const { run, worker, record, userMessage, error, generation, source, requestedAt } = args;
  const runId = run.id;
  const failedAt = new Date();

  // A late failure from an interrupted (older) turn or a row the user cancelled
  // must not flip queue state.
  if (await queuedRowStatus(record.id) !== "delivering") {
    notifyEventStreamSubscribers();
    return;
  }
  if (!(await isWorkerTurnGenerationCurrent(worker.id, generation))) {
    const currentRecord = await db
      .select({ updatedAt: queuedConversationMessages.updatedAt })
      .from(queuedConversationMessages)
      .where(eq(queuedConversationMessages.id, record.id))
      .get();
    if (timestampMs(currentRecord?.updatedAt) > timestampMs(userMessage.createdAt)) {
      notifyEventStreamSubscribers();
      return;
    }
  }

  const rawErrorMessage = errorMessage(error);
  const surfacedErrorMessage = userFacingProviderSessionErrorMessage(rawErrorMessage);
  const busy = isAgentBusyError(error);
  const missingAgent = isAgentNotFoundError(error);
  await db.update(queuedConversationMessages).set({
    status: busy ? "pending" : "failed",
    lastError: missingAgent ? RECOVERY_IN_PROGRESS_MESSAGE : surfacedErrorMessage,
    updatedAt: failedAt,
  }).where(eq(queuedConversationMessages.id, record.id));

  // The persisted worker outlived its in-memory runtime agent. That is a
  // normal recovery trigger after a restart, not a user-facing delivery
  // failure. Keep the internal breadcrumb, recover/requeue the message, and
  // let the recovery lifecycle events describe what happened.
  if (missingAgent) {
    await recordExecutionEvent({
      runId,
      workerId: worker.id,
      eventType: "queued_message_recovery_blocked",
      details: {
        summary: `Queued message ${record.id} is waiting for ${worker.id} to be recovered.`,
        queuedMessageId: record.id,
        error: rawErrorMessage,
        source,
      },
    });
    // The checkpoint row was inserted before the failed ask. The worker stream
    // can deduplicate its stable id, but the relational row cannot, so remove
    // it before the recovered queue delivery inserts that same id again.
    await db.delete(messages).where(eq(messages.id, userMessage.id));
    try {
      const recovery = await reconcileRunRecovery({
        runId,
        liveAgents: [],
        source: "queued-message-interrupt",
      });
      if (recovery.action === "none") {
        // Another reconciliation may own the spawn. Its incident settles only
        // after all queue rewrites are complete, which prevents its final
        // requeue from racing this delivery back to pending.
        await waitForRecoverySettlement({ runId, workerId: worker.id, generation });
      }
      if (
        recovery.action === "none"
        || recovery.action === "resume_session"
        || recovery.action === "restart_direct_worker"
      ) {
        await waitForConcurrentAgentStart({
          workerId: worker.id,
          getAgent: (workerId) => getAgent(workerId, { retryIndefinitely: false }),
          assertCurrent: async () => {
            if (!await isWorkerTurnGenerationCurrent(worker.id, generation)) {
              throw workerTurnSupersededError(worker.id);
            }
          },
        });
        if (!await isWorkerTurnGenerationCurrent(worker.id, generation)) {
          return;
        }
        // Requeue explicitly: session resume does not rewrite blocked queue
        // rows, while fresh-worker recovery does. The single mutation handles
        // either result and gives this recovered delivery a concrete target.
        await db.update(queuedConversationMessages).set({
          status: "pending",
          action: "steer",
          targetWorkerId: worker.id,
          lastError: null,
          deliveredAt: null,
          updatedAt: new Date(),
        }).where(and(
          eq(queuedConversationMessages.id, record.id),
          inArray(queuedConversationMessages.status, ["failed", "pending"]),
        ));
        await drainQueuedWorkerMessages({
          runId,
          workerId: worker.id,
          expectedTurnGeneration: generation,
        });
      }
    } catch (recoveryError) {
      if (isWorkerTurnSupersededError(recoveryError) || isWorkerTurnAbortedError(recoveryError)) {
        return;
      }
      const recoveryFailureMessage = "Worker recovery could not finish automatically.";
      await db.update(queuedConversationMessages).set({
        status: "failed",
        lastError: recoveryFailureMessage,
        updatedAt: new Date(),
      }).where(eq(queuedConversationMessages.id, record.id));
      await recordExecutionEvent({
        runId,
        workerId: worker.id,
        eventType: "queued_message_interrupt_recovery_failed",
        details: {
          summary: recoveryFailureMessage,
          queuedMessageId: record.id,
          error: errorMessage(recoveryError),
          source,
        },
      });
      emitNamedEvent({
        kind: "queue.interrupt_delivery_failed",
        runId,
        workerId: worker.id,
        queuedMessageId: record.id,
        reason: "recovery_failed",
        deferred: false,
        totalInterruptLatencyMs: Date.now() - requestedAt,
        source,
      });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "queue.interrupt.delivery_failed",
        message: recoveryFailureMessage,
        surface: "toast",
        runId,
        workerId: worker.id,
      });
    }
    notifyEventStreamSubscribers();
    return;
  }

  if (isEmptyQueuedWorkerOutputError(error)) {
    await db.update(workers).set({
      status: "error",
      outputLog: surfacedErrorMessage,
      updatedAt: failedAt,
    }).where(eq(workers.id, worker.id));
    if (run.mode === "direct" || run.mode === "commit") {
      await persistRunFailure(runId, new Error(surfacedErrorMessage), {
        surface: { code: "worker.idle.empty_output", workerId: worker.id },
      });
    }
  }

  if (busy) {
    await recordExecutionEvent({
      runId,
      workerId: worker.id,
      eventType: "queued_message_interrupt_deferred",
      details: {
        summary: `Worker ${worker.id} was still busy after cancel; queued message kept pending.`,
        queuedMessageId: record.id,
        error: surfacedErrorMessage,
        source,
      },
    });
  } else {
    await recordExecutionEvent({
      runId,
      workerId: worker.id,
      eventType: "queued_message_interrupt_failed",
      details: {
        summary: `Interrupt delivery failed for ${worker.id}.`,
        queuedMessageId: record.id,
        error: surfacedErrorMessage,
        source,
      },
    });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "queue.interrupt.delivery_failed",
      message: `Interrupt delivery failed: ${surfacedErrorMessage}`,
      surface: "toast",
      runId,
      workerId: worker.id,
    });
  }

  emitNamedEvent({
    kind: "queue.interrupt_delivery_failed",
    runId,
    workerId: worker.id,
    queuedMessageId: record.id,
    reason: busy ? "busy_after_cancel" : "delivery_failed",
    deferred: busy,
    totalInterruptLatencyMs: Date.now() - requestedAt,
    source,
  });

  // A busy delivery already removed nothing; non-recoverable failures keep the
  // appended worker-stream input for audit. Drop the duplicate checkpoint
  // message row only when we deferred so a later retry re-appends cleanly.
  if (busy) {
    await db.delete(messages).where(eq(messages.id, userMessage.id));
  }

  notifyEventStreamSubscribers();
}

const PEER_STEER_RETRY_MS = 5_000;
const peerSteerWorkers = new Set<string>();
/** When each message may next be offered to a running turn; `Infinity` waits for the turn to end. */
const peerSteerRetryAt = new Map<string, number>();

async function steerWaitingPeerMessagesUnlocked(runId: string, workerId: string) {
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
  if (!run || !isDirectRunMode(run.mode) || worker?.runId !== runId || isCancelledWorkerStatus(worker.status)) {
    return 0;
  }
  const records = (await db.select().from(queuedConversationMessages)
    .where(and(
      eq(queuedConversationMessages.runId, runId),
      eq(queuedConversationMessages.targetWorkerId, workerId),
      eq(queuedConversationMessages.status, "pending"),
    ))
    .orderBy(asc(queuedConversationMessages.createdAt), asc(queuedConversationMessages.id)))
    .filter((record) => record.peerSenderJson && (peerSteerRetryAt.get(record.id) ?? 0) <= Date.now());

  let steeredCount = 0;
  for (const record of records) {
    const snapshot = await Promise.resolve(getAgent(workerId, { retryIndefinitely: false })).catch(() => null);
    if (!snapshot) {
      peerSteerRetryAt.set(record.id, Date.now() + PEER_STEER_RETRY_MS);
      emitNamedEvent({
        kind: "queue.peer_message_held",
        runId,
        workerId,
        queuedMessageId: record.id,
        reason: "agent_unreachable",
      });
      break;
    }
    // The turn may have ended while this waited for the conversation mutex or
    // the previous steer. The turn-end drain delivers what is left.
    if (!hasLiveWorkerTurn(workerId) && !isWorkingAgentSnapshot(snapshot)) break;
    if (selectPendingWorkerElicitation(snapshot)) {
      peerSteerRetryAt.set(record.id, Date.now() + PEER_STEER_RETRY_MS);
      emitNamedEvent({
        kind: "queue.peer_message_held",
        runId,
        workerId,
        queuedMessageId: record.id,
        reason: "pending_elicitation",
      });
      break;
    }

    const claimed = await db.update(queuedConversationMessages).set({
      status: "delivering",
      updatedAt: new Date(),
    }).where(and(
      eq(queuedConversationMessages.id, record.id),
      eq(queuedConversationMessages.status, "pending"),
    )).returning({ id: queuedConversationMessages.id }).get();
    if (!claimed) continue;

    let handedOff = false;
    let notInjectedReason = "steer_failed";
    try {
      const injected = await withAgentOutputHeld(worker.id, () => tryInjectSteer({
        run,
        worker,
        record,
        source: "peer",
        requestedAt: Date.now(),
        onHandedOff: () => { handedOff = true; },
        onNotInjected: (reason) => { notInjectedReason = reason; },
      }));
      if (injected) {
        peerSteerRetryAt.delete(record.id);
        steeredCount += 1;
        continue;
      }
    } catch (error) {
      notInjectedReason = errorMessage(error);
      emitNamedEvent({
        kind: "error.surfaced",
        code: "queue.interrupt.delivery_failed",
        message: `Agent message could not be steered into the running turn: ${notInjectedReason}`,
        surface: "log",
        runId,
        workerId,
        cause: null,
      });
    }

    // Only a turn that was between prompts is worth another try. An adapter
    // that cannot steer, or whose answer was lost, gets it when the turn ends.
    const betweenPrompts = notInjectedReason === "no_prompt_in_flight" || notInjectedReason === "adapter_idle";
    peerSteerRetryAt.set(record.id, betweenPrompts ? Date.now() + PEER_STEER_RETRY_MS : Infinity);
    if (!handedOff) {
      const released = await db.update(queuedConversationMessages).set({
        status: "pending",
        updatedAt: new Date(),
      }).where(and(
        eq(queuedConversationMessages.id, record.id),
        eq(queuedConversationMessages.status, "delivering"),
      )).returning({ id: queuedConversationMessages.id }).get();
      if (released) {
        emitNamedEvent({
          kind: "queue.interrupt_released",
          runId,
          queuedMessageId: record.id,
          status: "pending",
          reason: notInjectedReason,
          source: "peer",
        });
        notifyEventStreamSubscribers();
      }
    }
    break;
  }
  return steeredCount;
}

/**
 * Hand other agents' waiting messages to the worker's running turn.
 *
 * Unlike a user's steer this never falls back to cancelling the turn: one agent
 * may add to another's work but not stop it. Whatever the turn does not take
 * stays queued for the turn-end drain. Sync passes call this several times a
 * second, so one attempt per worker runs at a time.
 */
export async function steerWaitingPeerMessages(args: { runId: string; workerId: string }): Promise<number> {
  const { runId, workerId } = args;
  if (peerSteerWorkers.has(workerId)) return 0;
  peerSteerWorkers.add(workerId);
  try {
    return await runDetachedFromConversationMutation(() => (
      runConversationMutation(runId, () => steerWaitingPeerMessagesUnlocked(runId, workerId))
    ));
  } finally {
    peerSteerWorkers.delete(workerId);
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

async function interruptAndSendQueuedConversationMessageNowUnlocked(params: {
  runId: string;
  messageId: string;
  source?: InterruptSource;
}): Promise<InterruptResult> {
  await assertRunNotHandoffFenced(params.runId);
  const run = await loadRun(params.runId);
  const record = await loadQueuedRecord(params.runId, params.messageId);
  return interruptAndDeliver({ run, record, source: params.source ?? "drawer" });
}

/**
 * A retry/edit holds the conversation mutex for its whole replayed provider
 * turn (`recoverRun` awaits the turn inline). An interrupt that queued behind
 * it used to wait out that entire turn and surface as HTTP 524 at the proxy.
 * Bumping the recovery epoch aborts the holder's turn synchronously via its
 * ambient AbortSignal, so the mutex frees in milliseconds instead of minutes —
 * which is what "interrupt" means from the user's side.
 */
export async function preemptRecoveryForInterrupt<T>(runId: string, task: () => Promise<T>): Promise<T> {
  const epoch = beginConversationRecoveryPreemption(runId, "user steer");
  try {
    return await runConversationMutation(runId, task);
  } finally {
    finishConversationRecoveryPreemption(runId, epoch);
  }
}

export function interruptAndSendQueuedConversationMessageNow(args: Parameters<typeof interruptAndSendQueuedConversationMessageNowUnlocked>[0]) {
  return preemptRecoveryForInterrupt(args.runId, () => interruptAndSendQueuedConversationMessageNowUnlocked(args));
}

async function interruptAndSendNextQueuedConversationMessageUnlocked(params: {
  runId: string;
  source?: InterruptSource;
}): Promise<InterruptResult> {
  await assertRunNotHandoffFenced(params.runId);
  const run = await loadRun(params.runId);
  const record = await selectOldestPendingRecord(params.runId);
  return interruptAndDeliver({ run, record, source: params.source ?? "escape" });
}

export function interruptAndSendNextQueuedConversationMessage(args: Parameters<typeof interruptAndSendNextQueuedConversationMessageUnlocked>[0]) {
  return preemptRecoveryForInterrupt(args.runId, () => interruptAndSendNextQueuedConversationMessageUnlocked(args));
}

async function interruptWithDraftMessageUnlocked(params: {
  runId: string;
  content: string;
  attachments?: ChatAttachment[];
  targetWorkerId?: string | null;
  source?: InterruptSource;
  clientMessageId?: string | null;
  operationFingerprint?: string | null;
}): Promise<InterruptResult> {
  await assertRunNotHandoffFenced(params.runId);
  const run = await loadRun(params.runId);
  const trimmed = params.content.trim();
  const normalizedAttachments = normalizeChatAttachments(params.attachments ?? []);
  if (!trimmed && normalizedAttachments.length === 0) {
    emitNamedEvent({
      kind: "queue.interrupt_refused",
      runId: params.runId,
      workerId: params.targetWorkerId ?? null,
      queuedMessageId: null,
      reason: "no_user_intent",
      source: params.source ?? "escape",
    });
    throw refusal(400, "Message content or attachment is required");
  }

  // Persist the draft as exactly one queued row, then deliver that same id.
  const created = await createQueuedConversationMessage({
    runId: params.runId,
    targetWorkerId: params.targetWorkerId ?? null,
    action: "steer",
    content: params.content,
    attachments: normalizedAttachments,
    clientMessageId: params.clientMessageId,
    operationFingerprint: params.operationFingerprint,
    initialStatus: "delivering",
  });
  const record = await loadQueuedRecord(params.runId, created.id);
  return interruptAndDeliver({ run, record, source: params.source ?? "escape", createdClaimed: true });
}

export function interruptWithDraftMessage(args: Parameters<typeof interruptWithDraftMessageUnlocked>[0]) {
  return preemptRecoveryForInterrupt(args.runId, () => interruptWithDraftMessageUnlocked(args));
}
