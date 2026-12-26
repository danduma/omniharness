import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { sendConversationMessage } from "@/server/conversations/send-message";
import { db } from "@/server/db";
import { runs, workers } from "@/server/db/schema";
import { getEventStreamNotificationVersion, waitForEventStreamNotification } from "@/server/events/live-updates";
import { normalizeSessionType } from "@/server/session-providers/capabilities";
import { readWorkerEntriesTail } from "@/server/workers/output-store";
import { coalesceWorkerEntriesById, type WorkerEntry } from "@/shared/worker-entries";
import { WORKER_TYPE_LABELS, normalizeWorkerType, type SupportedWorkerType } from "@/shared/worker-types";

const ACTIVE_STATUSES = new Set(["starting", "running", "working", "stuck", "recovering", "needs_recovery"]);
const TAIL_ENTRIES = 200;
const IDLE_WAIT_MS = 5_000;
// Every streamed token wakes the listeners; this is often enough for speech.
const SETTLE_MS = 400;

export type SpokenTurn = { key: string; text: string };

export type VoiceConversation = {
  agent: string;
  title: string | null;
  /** The last thing the agent said before the call, for context. */
  lastAnswer: SpokenTurn | null;
  send(text: string, busyAction: "steer" | "queue"): Promise<void>;
  /** Calls back with the agent's answer each time it finishes a turn, until aborted. */
  watch(onAnswer: (answer: SpokenTurn) => void, signal: AbortSignal): Promise<void>;
};

/** What the agent last said since the person last spoke, or null while it has said nothing. */
export function latestAnswer(entries: WorkerEntry[]): SpokenTurn | null {
  const visible = coalesceWorkerEntriesById(entries).filter((entry) => !entry.diagnosticOnly);
  for (const entry of visible.reverse()) {
    if (entry.type === "user_input") return null;
    if (entry.type === "message" && entry.authorRole !== "user" && entry.text.trim()) return { key: entry.id, text: entry.text.trim() };
  }
  return null;
}

async function readAnswer(runId: string) {
  const worker = await db.select({ id: workers.id }).from(workers).where(eq(workers.runId, runId))
    .orderBy(desc(workers.workerNumber), desc(workers.createdAt)).get();
  const tail = worker ? await readWorkerEntriesTail(runId, worker.id, TAIL_ENTRIES) : null;
  return latestAnswer(tail?.entries ?? []);
}

/**
 * Null when this conversation can't take spoken requests. `startedByVoice`: the
 * call itself just started it, so even an answer that is already there is news.
 */
export async function openVoiceConversation(runId: string, startedByVoice = false): Promise<VoiceConversation | null> {
  const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
  if (!run || normalizeSessionType(run.sessionType) !== "omni") return null;
  const worker = await db.select({ type: workers.type }).from(workers).where(eq(workers.runId, runId))
    .orderBy(desc(workers.workerNumber), desc(workers.createdAt)).get();
  const type = normalizeWorkerType(worker?.type ?? run.preferredWorkerType ?? "");
  const lastAnswer = startedByVoice ? null : await readAnswer(runId);

  return {
    agent: WORKER_TYPE_LABELS[type as SupportedWorkerType] ?? type,
    title: run.title,
    lastAnswer,
    async send(text, busyAction) {
      await sendConversationMessage({ runId, content: text, clientMessageId: randomUUID(), busyAction });
    },
    async watch(onAnswer, signal) {
      let spoken = lastAnswer?.key ?? null;
      while (!signal.aborted) {
        const version = getEventStreamNotificationVersion();
        const current = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId)).get();
        if (!current) return;
        if (!ACTIVE_STATUSES.has(current.status.split(":")[0]?.trim().toLowerCase() ?? "")) {
          const answer = await readAnswer(runId);
          if (answer && answer.key !== spoken && !signal.aborted) {
            spoken = answer.key;
            onAnswer(answer);
          }
        }
        await waitForEventStreamNotification(IDLE_WAIT_MS, version, signal);
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      }
    },
  };
}
