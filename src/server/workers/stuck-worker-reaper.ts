/**
 * Watchdog for direct-mode workers that get stuck in `status='working'`
 * but never emit anything to the worker stream after a user message.
 *
 * Root cause this addresses: the ACP roundtrip for a prompt can silently
 * drop — gemini/codex/claude receives "continue" but never produces a
 * response, the agent runtime never notices, and the worker sits at
 * state='working' indefinitely. Nothing in the existing supervisor
 * watchdog checks for this because it only inspects implementation
 * runs.
 *
 * Recovery contract: if a direct worker is working but has produced no
 * stream entries for OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS (default 5
 * minutes), cancel the hung agent, spawn a fresh one via the same
 * resume-or-recreate primitive that on-send recovery uses, and
 * re-deliver the last user message that has no follow-up response. The
 * user sees activity resume on its own.
 *
 * A message the agent already responded to is never re-delivered. To the
 * agent a replayed message is a new instruction: in session 3d628f9b568a a
 * replayed "yes go ahead with plan" read as fresh consent, and the agent
 * started implementing work the user had not approved.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { messages, runs, workers } from "@/server/db/schema";
import { askAgent, cancelAgent, getAgent, type AgentRecord } from "@/server/bridge-client";
import { readWorkerOutputEntries } from "@/server/workers/output-store";
import type { WorkerEntry } from "@/server/workers/entries-types";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { resumeMissingDirectWorker } from "@/server/conversations/send-message";
import { syncConversationSessions } from "@/server/conversations/sync";
import {
  directWorkerOutputHasPendingHumanInput,
  updateDirectRunStatusFromWorkerOutput,
} from "@/server/conversations/direct-run-status";
import { persistWorkerSnapshot } from "@/server/workers/snapshots";
import { closeStaleHumanInputEntries } from "@/server/workers/human-input-entries";
import { recordExecutionEvent } from "@/server/events/execution-event-store";
import { emitNamedEvent } from "@/server/events/named-events";
import { persistRunFailure } from "@/server/runs/failures";
import { continueReapedGoal } from "@/server/runs/goal-worker-continuation";
import { runQuotaRecoveryMutation } from "@/server/quota/recovery-mutation";
import { handleWorkerQuotaExhaustion } from "@/server/quota/recovery";
import { extractQuotaResetInfo } from "@/server/quota/reset-parser";
import {
  isWorkerTurnAbortedError,
  isWorkerTurnGenerationCurrent,
  isWorkerTurnSupersededError,
} from "@/server/conversations/worker-turn-gate";

const DEFAULT_STUCK_TIMEOUT_MS = 5 * 60_000;
/**
 * Silence ceiling for an agent the bridge still reports mid-turn. A model
 * writing one large file streams nothing until the tool call lands, so a
 * healthy turn can sit silent well past the stream timeout. In session
 * 2a9e6b370488 a codex worker drafting a plan was reaped at 300s on every
 * attempt and never finished.
 */
const DEFAULT_ACTIVE_TURN_STUCK_TIMEOUT_MS = 30 * 60_000;
const DIRECT_MODE_NAMES = ["direct"];
const STUCK_CANDIDATE_STATUSES = new Set(["working", "starting"]);
/** Stream entries only the agent writes, i.e. evidence it acted on a prompt. */
const AGENT_RESPONSE_ENTRY_TYPES = new Set([
  "message",
  "thought",
  "tool_call",
  "tool_call_update",
  "permission",
  "elicitation",
]);

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeStatus(status: string | null | undefined): string {
  return (status ?? "").trim().toLowerCase().split(":")[0] ?? "";
}

type ReaperOutcome =
  | { ok: true; recovered: number; skipped: number }
  | { ok: false; error: string };

const BRIDGE_READ_TIMEOUT_MS = 15_000;

async function readLiveAgent(workerId: string): Promise<AgentRecord | null> {
  try {
    return (await getAgent(workerId, { retryIndefinitely: false, timeoutMs: BRIDGE_READ_TIMEOUT_MS })) ?? null;
  } catch {
    return null;
  }
}

function readAgentUpdatedAtMs(agent: AgentRecord | null): number | null {
  const raw = agent?.updatedAt;
  if (typeof raw !== "string" || !raw.trim()) {
    return null;
  }
  const parsed = new Date(raw).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The newest moment the bridge saw this agent do anything. `updatedAt` alone
 * is not enough: streamed messages and thoughts land in `outputEntries`
 * without bumping it.
 */
function readLatestBridgeActivityMs(agent: AgentRecord): number | null {
  let latest = readAgentUpdatedAtMs(agent);
  for (const entry of agent.outputEntries ?? []) {
    const ts = typeof entry.timestamp === "string" ? new Date(entry.timestamp).getTime() : NaN;
    if (Number.isFinite(ts) && (latest === null || ts > latest)) latest = ts;
  }
  return latest;
}

function isActiveAgentState(state: string) {
  return state === "working" || state === "starting";
}

/**
 * A worker blocked on a question or a permission prompt is not stuck — it is
 * waiting on the user, and the user is allowed to take longer than the stuck
 * timeout to answer. It looks identical to a hung worker from here: status
 * stays 'working' (createElicitation sets it) and the stream goes quiet the
 * moment the request is raised.
 *
 * Reaping one destroys exactly the thing the user is interacting with: the
 * teardown cancels the pending elicitation, respawns the session and
 * re-delivers the last user message, so the answer the user finally submits
 * lands on a runtime that no longer has the request and fails with
 * `no_pending_elicitations`.
 */
function streamHasOpenHumanInput(entries: readonly WorkerEntry[]) {
  return directWorkerOutputHasPendingHumanInput({ outputEntries: entries });
}

function bridgeHasOpenHumanInput(liveAgent: AgentRecord) {
  return directWorkerOutputHasPendingHumanInput({
    pendingPermissions: liveAgent.pendingPermissions,
    pendingElicitations: liveAgent.pendingElicitations,
    outputEntries: liveAgent.outputEntries,
  });
}

/**
 * Persist the outcome of a reaper-redelivered turn. The original recovery
 * path fired `askAgent` and walked away, so the completed turn never reached
 * the DB: the worker stayed at status='working', the run stayed 'running',
 * and five minutes later the reaper declared it stuck again — an infinite
 * cancel/re-deliver loop that re-ran the same prompt forever.
 */
async function persistRedeliveredTurnResult(args: {
  worker: typeof workers.$inferSelect;
  responseText: string | null | undefined;
  turnGeneration: number;
}): Promise<boolean> {
  const workerAfter = await db
    .select()
    .from(workers)
    .where(eq(workers.id, args.worker.id))
    .get();
  if (
    !workerAfter
    || workerAfter.turnGeneration !== args.turnGeneration
    || ["cancelled", "canceled"].includes(normalizeStatus(workerAfter.status))
  ) {
    return false;
  }

  const snapshot = await readLiveAgent(args.worker.id);
  if (snapshot) {
    await persistWorkerSnapshot(args.worker.id, snapshot, {
      expectedTurnGeneration: args.turnGeneration,
    });
  }
  const updated = await db.update(workers).set({
    status: snapshot?.state ?? "idle",
    updatedAt: new Date(),
  }).where(and(
    eq(workers.id, args.worker.id),
    eq(workers.turnGeneration, args.turnGeneration),
    eq(workers.status, "working"),
  )).returning({ id: workers.id });
  if (updated.length === 0) {
    return false;
  }
  await updateDirectRunStatusFromWorkerOutput({
    runId: args.worker.runId,
    workerId: args.worker.id,
    workerStatus: snapshot?.state ?? "idle",
    responseText: args.responseText,
    renderedOutput: snapshot?.renderedOutput,
    currentText: snapshot?.currentText,
    lastText: snapshot?.lastText,
    outputEntries: snapshot?.outputEntries,
    pendingPermissions: snapshot?.pendingPermissions,
    pendingElicitations: snapshot?.pendingElicitations,
  });
  return true;
}

async function claimRecoveredRedelivery(args: {
  run: typeof runs.$inferSelect;
  worker: typeof workers.$inferSelect;
  idleMs: number;
  messageId: string;
}): Promise<{ turnGeneration: number } | null> {
  return runQuotaRecoveryMutation(args.run.id, async () => {
    const currentRun = await db.select().from(runs).where(eq(runs.id, args.run.id)).get();
    const currentWorker = await db.select().from(workers).where(eq(workers.id, args.worker.id)).get();
    const runStatus = normalizeStatus(currentRun?.status);
    if (
      !currentRun
      || !currentWorker
      || currentRun.archivedAt
      || ["cancelled", "canceled"].includes(runStatus)
      || ["cancelled", "canceled"].includes(normalizeStatus(currentWorker.status))
      || currentWorker.turnGeneration !== args.worker.turnGeneration
    ) {
      emitNamedEvent({
        kind: "worker.recovery_continuation_superseded",
        runId: args.run.id,
        workerId: args.worker.id,
      });
      return null;
    }

    const now = new Date();
    const updatedWorker = await db.update(workers).set({
      status: "working",
      updatedAt: now,
    }).where(and(
      eq(workers.id, args.worker.id),
      eq(workers.turnGeneration, currentWorker.turnGeneration),
    )).returning({ id: workers.id });
    if (updatedWorker.length === 0) {
      emitNamedEvent({
        kind: "worker.recovery_continuation_superseded",
        runId: args.run.id,
        workerId: args.worker.id,
      });
      return null;
    }

    await db.update(runs).set({
      status: "running",
      failedAt: null,
      lastError: null,
      updatedAt: now,
    }).where(eq(runs.id, args.run.id));
    if (normalizeStatus(currentWorker.status) !== "working") {
      emitNamedEvent({
        kind: "worker.status",
        runId: args.run.id,
        workerId: args.worker.id,
        prev: currentWorker.status,
        next: "working",
      });
    }
    emitNamedEvent({
      kind: "worker.recovery_continuation_started",
      runId: args.run.id,
      workerId: args.worker.id,
    });
    await recordExecutionEvent({
      runId: args.run.id,
      workerId: args.worker.id,
      planItemId: null,
      eventType: "recovery_continuation_started",
      details: {
        summary: `Continuing the interrupted turn for ${args.worker.id}.`,
        idleSeconds: Math.round(args.idleMs / 1000),
        redeliveredMessageId: args.messageId,
      },
    });
    notifyEventStreamSubscribers();
    return { turnGeneration: currentWorker.turnGeneration };
  });
}

/**
 * A recovery attempt that died on a provider quota wall is neither a stuck
 * worker nor a run failure: the reset time is sitting in the error text, and
 * the quota subsystem already knows how to park the run and wake it back up
 * when the window reopens.
 *
 * Without this the reaper stored "resets 5:40pm" as an opaque
 * `worker.resume.failed` banner and stopped there — no `quota_exhausted`
 * incident, so no durable wake and nothing for the watchdog sweep to find, so
 * the conversation sat `failed` until a human opened it hours later. Every
 * other ask path (`send-message`, `runs/recovery`, the supervisor) classifies
 * the error first; the reaper was the one that did not.
 *
 * Must run OUTSIDE `runQuotaRecoveryMutation`: `handleWorkerQuotaExhaustion`
 * takes that same per-run fence, and the fence is a serial chain rather than a
 * reentrant lock, so nesting the two would deadlock the run.
 */
async function handleRecoveredQuotaError(args: {
  worker: typeof workers.$inferSelect;
  error: unknown;
  turnGeneration?: number;
}): Promise<boolean> {
  const quotaInfo = extractQuotaResetInfo(args.error, { provider: args.worker.type });
  if (!quotaInfo.isQuotaError) {
    return false;
  }
  // Same barrier the failure path uses: a turn already superseded by a newer
  // one must not park the run on its stale error. Returning false here hands
  // back to `persistRecoveredRedeliveryFailure`, which sees the same mismatch
  // and reports the turn as superseded.
  if (
    args.turnGeneration !== undefined
    && !await isWorkerTurnGenerationCurrent(args.worker.id, args.turnGeneration)
  ) {
    return false;
  }

  const result = await handleWorkerQuotaExhaustion({
    runId: args.worker.runId,
    workerId: args.worker.id,
    text: quotaInfo.rawText,
    provider: args.worker.type,
  });
  await recordExecutionEvent({
    runId: args.worker.runId,
    workerId: args.worker.id,
    planItemId: null,
    eventType: "worker_quota_block_detected",
    details: {
      summary: `Stuck-worker recovery for ${args.worker.id} hit a provider quota wall; handed off to quota recovery.`,
      recoveryState: result.state,
      resumeAt: result.state === "quota_wait" ? result.resumeAt.toISOString() : null,
      quotaResetSource: quotaInfo.source,
      quotaResetConfidence: quotaInfo.confidence,
    },
  });
  notifyEventStreamSubscribers();
  return true;
}

async function persistRecoveredRedeliveryFailure(args: {
  runId: string;
  workerId: string;
  turnGeneration: number;
  error: unknown;
}): Promise<boolean> {
  return runQuotaRecoveryMutation(args.runId, async () => {
    const currentRun = await db.select().from(runs).where(eq(runs.id, args.runId)).get();
    if (!currentRun || ["cancelled", "canceled"].includes(normalizeStatus(currentRun.status))) {
      return false;
    }
    const updated = await db.update(workers).set({
      status: "error",
      updatedAt: new Date(),
    }).where(and(
      eq(workers.id, args.workerId),
      eq(workers.turnGeneration, args.turnGeneration),
      eq(workers.status, "working"),
    )).returning({ id: workers.id });
    if (updated.length === 0) {
      return false;
    }
    await persistRunFailure(args.runId, args.error, {
      surface: {
        code: "worker.resume.failed",
        surface: "banner",
        workerId: args.workerId,
      },
    });
    return true;
  });
}

/**
 * Scan direct-mode workers for stuckness and recover them. Returns counts;
 * never throws. Safe to call repeatedly from the watchdog sweep.
 */
export async function reapStuckDirectWorkers(now: Date = new Date()): Promise<ReaperOutcome> {
  try {
    const timeoutMs = readPositiveIntegerEnv("OMNIHARNESS_WORKER_STUCK_TIMEOUT_MS", DEFAULT_STUCK_TIMEOUT_MS);
    const activeTurnTimeoutMs = Math.max(
      timeoutMs,
      readPositiveIntegerEnv("OMNIHARNESS_WORKER_ACTIVE_TURN_STUCK_TIMEOUT_MS", DEFAULT_ACTIVE_TURN_STUCK_TIMEOUT_MS),
    );
    const nowMs = now.getTime();

    const candidates = await db
      .select()
      .from(workers)
      .innerJoin(runs, eq(workers.runId, runs.id))
      .where(inArray(runs.mode, DIRECT_MODE_NAMES));

    let recovered = 0;
    let skipped = 0;

    for (const row of candidates) {
      const worker = row.workers;
      const run = row.runs;
      if (!STUCK_CANDIDATE_STATUSES.has(normalizeStatus(worker.status))) {
        skipped++;
        continue;
      }

      const entries = await readWorkerOutputEntries(worker.runId, worker.id);
      if (entries.length === 0) {
        skipped++;
        continue;
      }

      let lastEntryTs = -1;
      let lastUserInputId: string | null = null;
      let lastUserInputTs = -1;
      let lastUserInputAnswered = false;
      for (const entry of entries) {
        const ts = entry.timestamp ? new Date(entry.timestamp).getTime() : NaN;
        if (Number.isFinite(ts) && ts > lastEntryTs) lastEntryTs = ts;
        const type = (entry as { type?: string }).type;
        if (type === "user_input") {
          lastUserInputId = entry.id;
          lastUserInputTs = Number.isFinite(ts) ? ts : lastUserInputTs;
          lastUserInputAnswered = false;
        } else if (
          lastUserInputId
          && type
          && AGENT_RESPONSE_ENTRY_TYPES.has(type)
          // Output a prior turn buffered lands after the user_input in seq
          // order but keeps its earlier timestamp; it answers nothing.
          && Number.isFinite(ts)
          && ts >= lastUserInputTs
        ) {
          lastUserInputAnswered = true;
        }
      }

      if (lastEntryTs < 0) {
        skipped++;
        continue;
      }
      // Silence only counts while the worker is meant to be producing output. A
      // quota wait writes nothing for hours, so a worker resumed at the reset
      // has an ancient last entry; timing from that entry cancelled the agent
      // one second into its resume (session 8a95a4a0aee3).
      const silentSinceMs = Math.max(lastEntryTs, worker.activeWorkStartedAt?.getTime() ?? -1);
      const idleMs = nowMs - silentSinceMs;
      if (idleMs < timeoutMs) {
        skipped++;
        continue;
      }

      // Check the live bridge agent before tearing anything down. If the
      // agent made progress after our last persisted stream entry and is no
      // longer mid-turn, the turn finished in the bridge and only its
      // completion was lost on our side (server restart, dropped ask
      // roundtrip, no connected client). Cancelling + re-delivering here
      // re-runs already-completed work — and did so in an endless loop,
      // since the raw redelivery below never persisted its result either.
      const liveAgent = await readLiveAgent(worker.id);

      // The persisted stream is only as current as the last sync that wrote
      // it. When syncs fall behind (a stalled pass, a restart), a worker that
      // is still producing output looks silent here; reaping it cancels a
      // productive turn. The bridge holds the live output, so it decides.
      // A turn the bridge still holds open gets the longer active-turn
      // ceiling: silent generation (one big file write) is not a hang.
      const bridgeActivityMs = liveAgent ? readLatestBridgeActivityMs(liveAgent) : null;
      const lastActivityMs = Math.max(bridgeActivityMs ?? -1, silentSinceMs);
      if (
        liveAgent
        && isActiveAgentState(normalizeStatus(liveAgent.state))
        && nowMs - lastActivityMs < activeTurnTimeoutMs
      ) {
        emitNamedEvent({
          kind: "worker.stuck_reap_skipped",
          runId: worker.runId,
          workerId: worker.id,
          reason: "bridge_streaming",
          streamIdleMs: idleMs,
          bridgeIdleMs: Math.max(0, nowMs - lastActivityMs),
        });
        skipped++;
        continue;
      }

      // Quiet + 'working' can also mean "blocked on the user", and the user is
      // allowed to take longer than the stuck timeout to answer. It looks
      // identical to a hung worker from here: `createElicitation` sets the
      // state to 'working' and the stream goes silent the moment the question
      // is raised. Reaping one destroys exactly what the user is interacting
      // with — the teardown cancels the pending request, respawns the session
      // and re-delivers the last user message, so the answer they finally
      // submit fails with `no_pending_elicitations`.
      //
      // The bridge is authoritative when we can reach it: it owns the promise
      // the agent is actually blocked on. The durable stream is the fallback,
      // and the only signal when the bridge is unreachable.
      if (liveAgent ? bridgeHasOpenHumanInput(liveAgent) : streamHasOpenHumanInput(entries)) {
        skipped++;
        continue;
      }

      // The stream advertises a request the bridge does not hold. That row is
      // an orphan — a torn-down turn that never got its terminal row — and
      // left alone it would exempt this worker from the watchdog forever
      // while telling every UI surface a dead question is still answerable.
      // Close it, then carry on reaping.
      if (liveAgent && streamHasOpenHumanInput(entries)) {
        const closed = await closeStaleHumanInputEntries({
          workerId: worker.id,
          kind: "elicitation",
          reason: "the worker is no longer waiting for an answer",
        }) + await closeStaleHumanInputEntries({
          workerId: worker.id,
          kind: "permission",
          reason: "the worker is no longer waiting for a decision",
        });
        if (closed > 0) {
          process.stderr.write(
            `[stuck-reaper] worker ${worker.id} had ${closed} orphaned human-input row(s) the bridge no longer holds; closed them\n`,
          );
          notifyEventStreamSubscribers();
        }
      }

      const liveAgentState = normalizeStatus(liveAgent?.state);
      const liveAgentQuiesced = Boolean(liveAgent)
        && liveAgentState !== "error"
        && !isActiveAgentState(liveAgentState);
      const liveAgentUpdatedAtMs = readAgentUpdatedAtMs(liveAgent);
      const liveAgentFinishedAfterLastEntry = liveAgentQuiesced
        && (liveAgentUpdatedAtMs !== null
          ? liveAgentUpdatedAtMs > lastEntryTs
          : Boolean((liveAgent?.stopReason ?? "").trim()));

      // A quiesced agent that already answered the last message has nothing
      // outstanding either: the quiet stretch is just the gap after its last
      // turn, e.g. one it ran on its own after a background-task notification.
      if (liveAgent && (liveAgentFinishedAfterLastEntry || (liveAgentQuiesced && lastUserInputAnswered))) {
        process.stderr.write(
          `[stuck-reaper] worker ${worker.id} already finished its turn in the bridge; ` +
          `reconciling the lost completion instead of re-delivering\n`,
        );
        await syncConversationSessions([liveAgent], { selectedRunId: run.id });
        await recordExecutionEvent({
          runId: worker.runId,
          workerId: worker.id,
          planItemId: null,
          eventType: "worker_turn_completed",
          details: {
            summary: `Recovered the lost completion of ${worker.id}'s turn from the bridge runtime.`,
            idleSeconds: Math.round(idleMs / 1000),
            reconciled: true,
          },
        });
        notifyEventStreamSubscribers();
        recovered++;
        continue;
      }

      // Redeliver only a message the agent never responded to — the prompt
      // was lost on the way. Replaying an answered one is not a harmless
      // duplicate: the agent reads it as the user asking again.
      const shouldRedeliver = Boolean(lastUserInputId) && !lastUserInputAnswered;
      process.stderr.write(
        `[stuck-reaper] worker ${worker.id} idle for ${Math.round(idleMs / 1000)}s; recovering` +
        ` (will redeliver: ${shouldRedeliver})\n`,
      );

      // A live, quiesced agent that never saw the prompt (the ask dropped
      // before reaching it) can be re-asked directly — cancelling and
      // respawning it would only throw away healthy session state.
      let resumedAgent: AgentRecord | null = null;
      if (!liveAgentQuiesced) {
        try {
          await cancelAgent(worker.id);
        } catch {
          // ignore — agent may already be gone
        }

        await db.update(workers).set({
          status: "stuck",
          updatedAt: new Date(),
        }).where(eq(workers.id, worker.id));
        notifyEventStreamSubscribers();

        try {
          resumedAgent = await resumeMissingDirectWorker(run, worker) ?? null;
        } catch (error) {
          if (await handleRecoveredQuotaError({ worker, error })) {
            recovered++;
            continue;
          }
          await db.update(workers).set({
            status: "error",
            updatedAt: new Date(),
          }).where(eq(workers.id, worker.id));
          await recordExecutionEvent({
            runId: worker.runId,
            workerId: worker.id,
            planItemId: null,
            eventType: "worker_session_recreated",
            details: {
              summary: `Stuck-worker recovery failed to respawn ${worker.id}`,
              error: error instanceof Error ? error.message : String(error),
            },
          });
          notifyEventStreamSubscribers();
          continue;
        }
      }

      void lastUserInputTs;
      if (shouldRedeliver && lastUserInputId) {
        const userMessage = await db
          .select()
          .from(messages)
          .where(eq(messages.id, lastUserInputId))
          .get();
        const content = userMessage?.content?.trim();
        if (content) {
          const claim = await claimRecoveredRedelivery({
            run,
            worker,
            idleMs,
            messageId: lastUserInputId,
          });
          if (!claim) {
            skipped++;
            notifyEventStreamSubscribers();
            continue;
          }
          try {
            const response = await askAgent(
              worker.id,
              content,
              undefined,
              { expectedTurnGeneration: claim.turnGeneration },
            );
            // Persist the redelivered turn's outcome. Without this, the
            // worker row stayed 'working' after the turn completed and the
            // next sweep re-reaped (and re-ran) the same prompt forever.
            const persisted = await persistRedeliveredTurnResult({
              worker,
              responseText: response.response ?? null,
              turnGeneration: claim.turnGeneration,
            });
            if (!persisted) {
              emitNamedEvent({
                kind: "worker.recovery_continuation_superseded",
                runId: worker.runId,
                workerId: worker.id,
              });
              skipped++;
              notifyEventStreamSubscribers();
              continue;
            }
            recovered++;
            emitNamedEvent({
              kind: "worker.recovery_continuation_completed",
              runId: worker.runId,
              workerId: worker.id,
            });
            await recordExecutionEvent({
              runId: worker.runId,
              workerId: worker.id,
              planItemId: null,
              eventType: "worker_session_recreated",
              details: {
                summary: `Stuck worker ${worker.id} auto-recovered; last user message re-delivered.`,
                idleSeconds: Math.round(idleMs / 1000),
                redeliveredMessageId: lastUserInputId,
              },
            });
            notifyEventStreamSubscribers();
            continue;
          } catch (error) {
            if (isWorkerTurnSupersededError(error) || isWorkerTurnAbortedError(error)) {
              emitNamedEvent({
                kind: "worker.recovery_continuation_superseded",
                runId: worker.runId,
                workerId: worker.id,
              });
              skipped++;
              notifyEventStreamSubscribers();
              continue;
            }
            if (await handleRecoveredQuotaError({
              worker,
              error,
              turnGeneration: claim.turnGeneration,
            })) {
              recovered++;
              continue;
            }
            const failed = await persistRecoveredRedeliveryFailure({
              runId: worker.runId,
              workerId: worker.id,
              turnGeneration: claim.turnGeneration,
              error,
            });
            if (!failed) {
              emitNamedEvent({
                kind: "worker.recovery_continuation_superseded",
                runId: worker.runId,
                workerId: worker.id,
              });
              skipped++;
              notifyEventStreamSubscribers();
              continue;
            }
            await recordExecutionEvent({
              runId: worker.runId,
              workerId: worker.id,
              planItemId: null,
              eventType: "worker_session_recreated",
              details: {
                summary: `Stuck-worker recovery: redelivery failed for ${worker.id}`,
                error: error instanceof Error ? error.message : String(error),
              },
            });
            notifyEventStreamSubscribers();
            continue;
          }
        }
      }

      if (lastUserInputId && lastUserInputAnswered) {
        // The hung turn was torn down above; nothing is re-sent in its place.
        // Settle the rows on the respawned agent so the conversation reads as
        // stopped instead of sitting at the transient 'stuck'.
        const settledStatus = resumedAgent?.state ?? "idle";
        await db.update(workers).set({
          status: settledStatus,
          updatedAt: new Date(),
        }).where(and(
          eq(workers.id, worker.id),
          eq(workers.turnGeneration, worker.turnGeneration),
          eq(workers.status, "stuck"),
        ));
        await updateDirectRunStatusFromWorkerOutput({
          runId: worker.runId,
          workerId: worker.id,
          workerStatus: settledStatus,
          renderedOutput: resumedAgent?.renderedOutput,
          currentText: resumedAgent?.currentText,
          lastText: resumedAgent?.lastText,
          outputEntries: resumedAgent?.outputEntries,
          pendingPermissions: resumedAgent?.pendingPermissions,
          pendingElicitations: resumedAgent?.pendingElicitations,
        });
        emitNamedEvent({
          kind: "worker.recovery_redelivery_skipped",
          runId: worker.runId,
          workerId: worker.id,
          reason: "already_answered",
        });
        await recordExecutionEvent({
          runId: worker.runId,
          workerId: worker.id,
          planItemId: null,
          eventType: "recovery_redelivery_skipped",
          details: {
            summary: `Stopped ${worker.id} after ${Math.round(idleMs / 1000)}s of silence; its last message was already answered, so nothing was re-sent.`,
            idleSeconds: Math.round(idleMs / 1000),
            answeredMessageId: lastUserInputId,
          },
        });
        notifyEventStreamSubscribers();
        // Re-sending the message would read as fresh consent, but an active
        // goal is still the user's instruction, so its agent is told to go on.
        if (!liveAgentQuiesced) await continueReapedGoal(worker.id);
        recovered++;
        continue;
      }

      if (liveAgentQuiesced && liveAgent) {
        // Nothing to redeliver, but the persisted status still says
        // working/starting while the live agent has quiesced — align the
        // row with the bridge so this worker isn't re-reaped every sweep.
        await db.update(workers).set({
          status: liveAgent.state,
          updatedAt: new Date(),
        }).where(eq(workers.id, worker.id));
        notifyEventStreamSubscribers();
      }
      recovered++;
    }

    return { ok: true, recovered, skipped };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
