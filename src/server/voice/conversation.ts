import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { desc, eq } from "drizzle-orm";
import { sendConversationMessage } from "@/server/conversations/send-message";
import { db } from "@/server/db";
import { runs, workers } from "@/server/db/schema";
import { getEventStreamNotificationVersion, waitForEventStreamNotification } from "@/server/events/live-updates";
import { normalizeSessionType } from "@/server/session-providers/capabilities";
import { readWorkerEntriesSince, readWorkerEntriesTail } from "@/server/workers/output-store";
import { coalesceWorkerEntriesById, type WorkerEntry } from "@/shared/worker-entries";
import { WORKER_TYPE_LABELS, normalizeWorkerType, type SupportedWorkerType } from "@/shared/worker-types";

const ACTIVE_STATUSES = new Set(["starting", "running", "working", "stuck", "recovering", "needs_recovery"]);
const TAIL_ENTRIES = 200;
const IDLE_WAIT_MS = 1_000;
// Bound reads during token bursts without delaying the first wake after silence.
const MIN_READ_INTERVAL_MS = 80;

export type SpokenTurn = { key: string; text: string; streaming?: boolean };

export type VoiceConversation = {
  agent: string;
  title: string | null;
  /** The last thing the agent said before the call, for context. */
  lastAnswer: SpokenTurn | null;
  send(text: string, busyAction: "steer" | "queue"): Promise<void>;
  /** Cumulative public message revisions, then a final revision even if only the status changed. */
  watch(onAnswer: (answer: SpokenTurn) => void, signal: AbortSignal): Promise<void>;
};

/** What the agent last said since the person last spoke, or null while it has said nothing. */
export function latestAnswer(entries: WorkerEntry[]): SpokenTurn | null {
  const visible = coalesceWorkerEntriesById(entries).filter((entry) => !entry.diagnosticOnly);
  for (const entry of visible.reverse()) {
    if (entry.type === "user_input") return null;
    if (entry.type !== "message" || entry.status === "archived") continue;
    if (entry.authorRole && entry.authorRole !== "assistant") continue;
    if (entry.text.trim()) return { key: entry.id, text: entry.text.trim() };
  }
  return null;
}

function currentWorker(runId: string) {
  return db.select({ id: workers.id, type: workers.type }).from(workers).where(eq(workers.runId, runId))
    .orderBy(desc(workers.workerNumber), desc(workers.createdAt)).get();
}

/**
 * Null when this conversation can't take spoken requests. `startedByVoice`: the
 * call itself just started it, so even an answer that is already there is news.
 */
export async function openVoiceConversation(runId: string, startedByVoice = false): Promise<VoiceConversation | null> {
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run || normalizeSessionType(run.sessionType) !== "omni") return null;
  const worker = await currentWorker(runId);
  const type = normalizeWorkerType(worker?.type ?? run.preferredWorkerType ?? "");
  const initial = worker ? await readWorkerEntriesTail(runId, worker.id, TAIL_ENTRIES) : null;
  const initialSeq = initial?.latestSeq ?? 0;
  const initialAnswer = latestAnswer(initial?.entries ?? []);
  const lastAnswer = startedByVoice ? null : initialAnswer;

  return {
    agent: WORKER_TYPE_LABELS[type as SupportedWorkerType] ?? type,
    title: run.title,
    lastAnswer,
    async send(text, busyAction) {
      await sendConversationMessage({ runId, content: text, clientMessageId: randomUUID(), busyAction });
    },
    async watch(onAnswer, signal) {
      let workerId = worker?.id;
      let seq = initialSeq;
      let pending = startedByVoice ? initialAnswer : null;
      let previous: SpokenTurn | null = lastAnswer;
      while (!signal.aborted) {
        const version = getEventStreamNotificationVersion();
        const started = performance.now();
        const current = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)).get();
        if (!current) throw new Error("The voice conversation no longer exists.");
        const nextId = (await currentWorker(runId))?.id;
        if (nextId !== workerId) {
          workerId = nextId;
          seq = 0;
          pending = null;
        }
        // The global notification is just a wake-up. Follow this worker's own
        // cursor, including output written while WebRTC was connecting.
        if (workerId) {
          const batch = seq ? await readWorkerEntriesSince(runId, workerId, seq)
            : await readWorkerEntriesTail(runId, workerId, TAIL_ENTRIES);
          if (batch?.entries.length) {
            seq = batch.entries.at(-1)!.seq;
            const answer = latestAnswer(batch.entries);
            if (answer || batch.entries.some(entry => entry.type === "user_input" && !entry.diagnosticOnly)) pending = answer;
            if (seq < batch.latestSeq) continue;
          }
        }
        const streaming = ACTIVE_STATUSES.has(current.status.split(":")[0]?.trim().toLowerCase() ?? "");
        const changed = pending?.key !== previous?.key || pending?.text !== previous?.text;
        if (pending && !signal.aborted && (changed || (previous?.streaming && !streaming))) {
          previous = { ...pending, streaming };
          onAnswer(previous);
        }
        if (!streaming) pending = null;
        await waitForEventStreamNotification(IDLE_WAIT_MS, version, signal);
        const remaining = MIN_READ_INTERVAL_MS - (performance.now() - started);
        if (remaining > 0 && !signal.aborted) {
          await delay(remaining, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
        }
      }
    },
  };
}
