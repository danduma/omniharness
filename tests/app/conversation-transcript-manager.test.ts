import { describe, expect, it, vi } from "vitest";
import type { WorkerEntry } from "@/server/workers/entries-types";
import { ConversationTranscriptManager } from "@/interface/home/ConversationTranscriptManager";

function token(label: string) {
  return Buffer.from(JSON.stringify({ label }), "utf8").toString("base64url");
}

function entry(seq: number, workerId = "w1"): WorkerEntry & { workerId: string } {
  return {
    id: `${workerId}-entry-${seq}`,
    workerId,
    seq,
    type: "message",
    text: `message ${seq}`,
    timestamp: new Date(1700000000000 + seq).toISOString(),
  } as WorkerEntry & { workerId: string };
}

describe("ConversationTranscriptManager", () => {
  it("tail-loads the selected run and prepends older pages on scroll-back", async () => {
    const tailToken = token("tail");
    const oldestToken = token("oldest");
    const olderOldestToken = token("older-oldest");
    const transcript = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [entry(152), entry(153)],
        latestToken: tailToken,
        oldestToken,
        hasOlder: true,
        workerIds: ["w1"],
      })
      .mockResolvedValueOnce({
        entries: [entry(150), entry(151)],
        latestToken: tailToken,
        oldestToken: olderOldestToken,
        hasOlder: true,
        workerIds: ["w1"],
      });
    const manager = new ConversationTranscriptManager({
      transcript,
    });

    await manager.ensureLoaded("run-1");

    expect(transcript).toHaveBeenCalledWith({ runId: "run-1", limit: 100 });
    expect(manager.getState("run-1")).toMatchObject({
      entries: [{ seq: 152 }, { seq: 153 }],
      latestToken: tailToken,
      oldestToken,
      hasOlder: true,
      status: "loaded",
    });

    await manager.loadOlder("run-1");

    expect(transcript).toHaveBeenLastCalledWith({
      runId: "run-1",
      beforeToken: oldestToken,
      limit: 100,
    });
    expect(manager.getState("run-1")).toMatchObject({
      entries: [{ seq: 150 }, { seq: 151 }, { seq: 152 }, { seq: 153 }],
      latestToken: tailToken,
      oldestToken: olderOldestToken,
      hasOlder: true,
      status: "loaded",
    });
  });
});

describe("ConversationTranscriptManager.hasLoadedOnce", () => {
  it("stays true while a refresh is in flight", async () => {
    const tailToken = token("tail");
    let resolveRefresh!: (value: unknown) => void;
    const transcript = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [entry(1)],
        latestToken: tailToken,
        hasOlder: false,
        workerIds: ["w1"],
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = resolve;
      }));
    const manager = new ConversationTranscriptManager({ transcript });

    expect(manager.getState("run-1").hasLoadedOnce).toBe(false);
    await manager.ensureLoaded("run-1");
    expect(manager.getState("run-1")).toMatchObject({ status: "loaded", hasLoadedOnce: true });

    const refresh = manager.refresh("run-1");
    expect(manager.getState("run-1").status).toBe("loading");
    expect(manager.getState("run-1").hasLoadedOnce).toBe(true);

    resolveRefresh({ entries: [], latestToken: tailToken, workerIds: ["w1"] });
    await refresh;
    expect(manager.getState("run-1").hasLoadedOnce).toBe(true);
  });
});

describe("ConversationTranscriptManager scroll-back scheduling", () => {
  it("queues an older-page request when refresh is already in flight", async () => {
    const tailToken = token("tail");
    const oldestToken = token("oldest");
    const olderOldestToken = token("older-oldest");
    let resolveRefresh!: (value: unknown) => void;
    const transcript = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [entry(152), entry(153)],
        latestToken: tailToken,
        oldestToken,
        hasOlder: true,
        workerIds: ["w1"],
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveRefresh = resolve;
      }))
      .mockResolvedValueOnce({
        entries: [entry(150), entry(151)],
        latestToken: tailToken,
        oldestToken: olderOldestToken,
        hasOlder: true,
        workerIds: ["w1"],
      });
    const manager = new ConversationTranscriptManager({ transcript });

    await manager.ensureLoaded("run-1");
    const refresh = manager.refresh("run-1");
    const older = manager.loadOlder("run-1");

    expect(transcript).toHaveBeenCalledTimes(2);

    resolveRefresh({
      entries: [],
      latestToken: tailToken,
      workerIds: ["w1"],
    });
    await refresh;
    await older;

    expect(transcript).toHaveBeenLastCalledWith({
      runId: "run-1",
      beforeToken: oldestToken,
      limit: 100,
    });
    expect(manager.getState("run-1").entries.map((item) => item.seq)).toEqual([150, 151, 152, 153]);
  });
});

describe("ConversationTranscriptManager live rewind and replacement wake-ups", () => {
  it("evicts superseded branch entries immediately on worker.branch_superseded", async () => {
    const tailToken = token("tail");
    const transcript = vi.fn().mockResolvedValueOnce({
      entries: [entry(116, "w1"), entry(119, "w1"), entry(133, "w1")],
      latestToken: tailToken,
      hasOlder: false,
      workerIds: ["w1"],
    });
    const manager = new ConversationTranscriptManager({ transcript });
    const listener = vi.fn();
    const unsub = manager.subscribe("run-1", listener);

    await manager.ensureLoaded("run-1");
    listener.mockClear();

    manager.onBranchSuperseded({ runId: "run-1", workerId: "w1", fromSeq: 120, throughSeq: 138 });

    expect(manager.getState("run-1").entries.map((item) => item.seq)).toEqual([116, 119]);
    expect(listener).toHaveBeenCalledTimes(1);

    manager.onBranchSuperseded({ runId: "run-1", workerId: "w1", fromSeq: 119, throughSeq: 138 });
    expect(manager.getState("run-1").entries.map((item) => item.seq)).toEqual([116]);
    unsub();
  });

  it("wakes up immediately for a replacement worker and updates a re-delivered entry in place", async () => {
    const tailToken = token("tail");
    const nextToken = token("next");
    const oldPrompt = { ...entry(119, "w1"), id: "msg-2", type: "user_input" as const, text: "old wording" };
    const newPrompt = {
      ...entry(7, "w2"),
      id: "msg-2",
      type: "user_input" as const,
      text: "edited wording",
      timestamp: new Date(1700000005000).toISOString(),
    };
    const transcript = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [entry(116, "w1"), oldPrompt],
        latestToken: tailToken,
        hasOlder: false,
        workerIds: ["w1"],
      })
      .mockResolvedValueOnce({
        entries: [newPrompt],
        latestToken: nextToken,
        hasOlder: false,
        workerIds: ["w1", "w2"],
      });
    const manager = new ConversationTranscriptManager({ transcript });
    const unsub = manager.subscribe("run-1", () => {});

    await manager.ensureLoaded("run-1");

    // Known worker with an active direct stream subscriber is skipped.
    manager.onWakeUp({ runId: "run-1", workerId: "w1", seq: 120, hasDirectWorkerSubscriber: true });
    expect(transcript).toHaveBeenCalledTimes(1);

    // Replacement worker wakes up immediately even when direct worker stream isn't subscribed yet.
    manager.onWakeUp({ runId: "run-1", workerId: "w2", seq: 7, hasDirectWorkerSubscriber: false });
    await vi.waitFor(() => {
      expect(transcript).toHaveBeenCalledTimes(2);
    });

    expect(manager.getState("run-1").workerIds).toEqual(["w1", "w2"]);
    expect(manager.getState("run-1").entries.map((item) => ({ id: item.id, text: item.text }))).toEqual([
      { id: "w1-entry-116", text: "message 116" },
      { id: "msg-2", text: "edited wording" },
    ]);
    unsub();
  });
});
