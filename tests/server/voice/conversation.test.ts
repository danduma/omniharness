import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { plans, runs, workers } from "@/server/db/schema";
import { notifyEventStreamSubscribers } from "@/server/events/live-updates";
import { openVoiceConversation, type SpokenTurn } from "@/server/voice/conversation";
import { writeWorkerOutputEntries } from "@/server/workers/output-store";

it("follows live message revisions and flushes once on idle, even without a last token", async () => {
  const runId = randomUUID();
  const workerId = randomUUID();
  const dates = { createdAt: new Date(), updatedAt: new Date() };
  await db.insert(plans).values({ id: runId, path: "test.md", status: "running", ...dates });
  await db.insert(runs).values({ id: runId, planId: runId, status: "running", ...dates });
  await db.insert(workers).values({ id: workerId, runId, type: "codex", status: "working", cwd: "/tmp", ...dates });
  const write = (id: string, text: string, type: "message" | "thought" = "message") =>
    writeWorkerOutputEntries(runId, workerId, [{ id, text, type, timestamp: new Date().toISOString() }]);
  await write("old", "Already answered.");
  const conversation = await openVoiceConversation(runId);
  const controller = new AbortController();
  const answers: SpokenTurn[] = [];
  const watching = conversation!.watch(turn => answers.push(turn), controller.signal);
  try {
    await write("hidden", "Thinking.", "thought");
    await write("a", "One.");
    await vi.waitFor(() => expect(answers).toMatchObject([{ text: "One.", streaming: true }]));
    await write("a", "One. Two");
    await vi.waitFor(() => expect(answers.at(-1)).toMatchObject({ text: "One. Two", streaming: true }));
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, runId));
    notifyEventStreamSubscribers();
    await vi.waitFor(() => expect(answers.at(-1)).toMatchObject({ text: "One. Two", streaming: false }));
    expect(answers).toHaveLength(3);
  } finally {
    controller.abort();
    await watching;
  }
});
