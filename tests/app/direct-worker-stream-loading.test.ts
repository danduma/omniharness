import { describe, expect, it } from "vitest";
import {
  deriveConversationLoadState,
  isWorkerStreamCaughtUp,
  resolveConversationRanOnMultipleWorkers,
  resolveDirectWorkerStreamRefreshInterval,
  selectDirectConversationEntries,
  shouldShowDirectConversationLoading,
  shouldShowDirectWorkerStreamInitialLoading,
} from "@/interface/home/direct-worker-stream-loading";
import type { WorkerStreamState } from "@/interface/home/WorkerEntriesManager";
import type { WorkerEntry } from "@/server/workers/entries-types";

function buildState(overrides: Partial<WorkerStreamState> = {}): WorkerStreamState {
  return {
    workerId: "worker-1",
    entries: [],
    lowestSeq: 0,
    latestContiguousSeq: 0,
    latestKnownSeq: 0,
    hasOlder: false,
    status: "idle",
    lastError: null,
    ...overrides,
  };
}

function entry(seq: number): WorkerEntry {
  return {
    id: `entry-${seq}`,
    seq,
    type: "message",
    text: `message ${seq}`,
    timestamp: "2026-05-17T00:00:00.000Z",
  };
}

describe("shouldShowDirectWorkerStreamInitialLoading", () => {
  it("uses the current worker snapshot before a stale transcript refresh learns about the replacement worker", () => {
    expect(resolveConversationRanOnMultipleWorkers({
      transcriptWorkerIds: ["worker-1"],
      snapshotWorkerIds: ["worker-1", "worker-2"],
    })).toBe(true);
  });

  it("derives a deterministic full-load state from snapshot and worker stream facts", () => {
    expect(deriveConversationLoadState({
      snapshotLoaded: false,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loaded", latestContiguousSeq: 0, latestKnownSeq: 0 }),
    })).toMatchObject({
      snapshotLoaded: false,
      workerStreamRequired: true,
      workerStreamLoaded: true,
      fullyLoaded: false,
      loadingReason: "snapshot",
    });

    expect(deriveConversationLoadState({
      snapshotLoaded: true,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loading", latestContiguousSeq: 0, latestKnownSeq: 2 }),
    })).toMatchObject({
      snapshotLoaded: true,
      workerStreamRequired: true,
      workerStreamLoaded: false,
      fullyLoaded: false,
      loadingReason: "worker_stream",
    });

    expect(deriveConversationLoadState({
      snapshotLoaded: true,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loaded", latestContiguousSeq: 2, latestKnownSeq: 2 }),
    })).toMatchObject({
      workerStreamLoaded: true,
      fullyLoaded: true,
      loadingReason: null,
    });
  });

  it("does not block terminal direct runs on worker stream catch-up", () => {
    expect(deriveConversationLoadState({
      snapshotLoaded: true,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loading", latestContiguousSeq: 0, latestKnownSeq: 3 }),
      selectedRunIsTerminal: true,
    })).toMatchObject({
      workerStreamRequired: false,
      workerStreamLoaded: true,
      fullyLoaded: true,
      loadingReason: null,
    });
  });

  it("defines worker stream caught-up as loaded through the known cursor", () => {
    expect(isWorkerStreamCaughtUp(buildState({
      status: "loaded",
      latestContiguousSeq: 3,
      latestKnownSeq: 3,
    }))).toBe(true);
    expect(isWorkerStreamCaughtUp(buildState({
      status: "loading",
      latestContiguousSeq: 3,
      latestKnownSeq: 3,
    }))).toBe(false);
    expect(isWorkerStreamCaughtUp(buildState({
      status: "loaded",
      latestContiguousSeq: 2,
      latestKnownSeq: 3,
    }))).toBe(false);
  });

  it("shows loading immediately before the first worker stream fetch starts", () => {
    expect(shouldShowDirectWorkerStreamInitialLoading({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "idle" }),
    })).toBe(true);
  });

  it("blocks direct conversation rendering during the first worker stream fetch", () => {
    expect(shouldShowDirectWorkerStreamInitialLoading({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loading" }),
    })).toBe(true);
  });

  it("keeps the existing transcript visible during incremental worker stream refreshes", () => {
    expect(shouldShowDirectWorkerStreamInitialLoading({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({
        entries: [entry(1)],
        latestContiguousSeq: 1,
        latestKnownSeq: 2,
        status: "loading",
      }),
    })).toBe(false);
  });

  it("keeps merged multi-worker transcript visible while the replacement worker stream is empty", () => {
    const previousWorkerEntry = {
      ...entry(1),
      id: "old-worker-output",
      text: "previous worker output",
      workerId: "worker-1",
    };

    expect(selectDirectConversationEntries({
      transcriptEntries: [previousWorkerEntry],
      directWorkerEntries: [],
    })).toEqual([previousWorkerEntry]);
  });

  it("adds replacement worker entries without dropping the prior multi-worker transcript", () => {
    const previousWorkerEntry = {
      ...entry(1),
      id: "old-worker-output",
      text: "previous worker output",
      workerId: "worker-1",
    };
    const replacementWorkerEntry = {
      ...entry(2),
      id: "new-worker-output",
      text: "new worker output",
    };

    expect(selectDirectConversationEntries({
      transcriptEntries: [previousWorkerEntry],
      directWorkerEntries: [replacementWorkerEntry],
    }).map((item) => item.id)).toEqual([
      "old-worker-output",
      "new-worker-output",
    ]);
  });

  it("drops cached transcript entries a rewind superseded after they were paged in", () => {
    const supersededTranscriptEntry = {
      ...entry(3),
      id: "stale-api-error",
      text: "API Error: model not supported",
      workerId: "worker-1",
    };
    const otherWorkerEntryAtSameSeq = {
      ...entry(3),
      id: "other-worker-output",
      text: "unrelated worker output",
      workerId: "worker-2",
    };
    const retriedEntry = {
      ...entry(200),
      id: "retried-output",
      text: "retried turn output",
      workerId: "worker-1",
    };

    expect(selectDirectConversationEntries({
      transcriptEntries: [supersededTranscriptEntry, otherWorkerEntryAtSameSeq, retriedEntry],
      directWorkerEntries: [],
      supersededSeqRanges: [{ from: 2, through: 161 }],
      primaryWorkerId: "worker-1",
    }).map((item) => item.id)).toEqual([
      "other-worker-output",
      "retried-output",
    ]);
  });

  it("does not block rendering when the stream request failed", () => {
    expect(shouldShowDirectWorkerStreamInitialLoading({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({
        status: "error",
        lastError: "Request failed",
      }),
    })).toBe(false);
  });

  it("uses full-load state as the visible direct conversation loading guard", () => {
    expect(shouldShowDirectConversationLoading(deriveConversationLoadState({
      snapshotLoaded: true,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loading", latestContiguousSeq: 1, latestKnownSeq: 2 }),
    }))).toBe(true);

    expect(shouldShowDirectConversationLoading(deriveConversationLoadState({
      snapshotLoaded: true,
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      streamState: buildState({ status: "loaded", latestContiguousSeq: 2, latestKnownSeq: 2 }),
    }))).toBe(false);
  });

  it("rate-limits selected worker validation polls because SSE supplies live wake-ups", () => {
    expect(resolveDirectWorkerStreamRefreshInterval({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      activeRefreshIntervalMs: 2_000,
      validationIntervalMs: 5_000,
      showDirectControlWorkingIndicator: true,
    })).toBe(30_000);

    expect(resolveDirectWorkerStreamRefreshInterval({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      activeRefreshIntervalMs: 2_000,
      validationIntervalMs: 5_000,
      showDirectControlWorkingIndicator: false,
    })).toBe(60_000);

    expect(resolveDirectWorkerStreamRefreshInterval({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: null,
      activeRefreshIntervalMs: 2_000,
      validationIntervalMs: 5_000,
      showDirectControlWorkingIndicator: false,
    })).toBeNull();

    expect(resolveDirectWorkerStreamRefreshInterval({
      unifiedWorkerStreamEnabled: true,
      primaryConversationWorkerId: "worker-1",
      activeRefreshIntervalMs: 2_000,
      validationIntervalMs: 5_000,
      showDirectControlWorkingIndicator: false,
      selectedRunIsTerminal: true,
    })).toBe(60_000);
  });


  it("drops live entries the transcript already hid as a discarded branch", () => {
    // The transcript filters superseded seqs server-side; the live worker
    // stream is served straight off the JSONL, so a rewound turn would sneak
    // back in through the merge without this filter.
    const survivingEntry = { ...entry(4), text: "answer after the rewind", workerId: "worker-1" };
    const discardedEntry = { ...entry(2), text: "answer from the discarded attempt", workerId: "worker-1" };

    expect(selectDirectConversationEntries({
      transcriptEntries: [{ ...entry(1), text: "before the rewind", workerId: "worker-1" }],
      directWorkerEntries: [discardedEntry, survivingEntry],
      supersededSeqRanges: [{ from: 2, through: 3 }],
    })).toEqual([
      { ...entry(1), text: "before the rewind", workerId: "worker-1" },
      survivingEntry,
    ]);
  });

  it("keeps every live entry when nothing was rewound", () => {
    const entries = [entry(1), entry(2)];
    expect(selectDirectConversationEntries({
      transcriptEntries: [],
      directWorkerEntries: entries,
      supersededSeqRanges: [],
    })).toEqual(entries);
  });

  it("still filters a prior worker's superseded branch after primaryWorkerId switches to a replacement worker", () => {
    const keptTurn = { ...entry(116), id: "turn-1-answer", text: "first answer", workerId: "worker-1" };
    const oldEditedPrompt = { ...entry(119), id: "msg-2", type: "user_input" as const, text: "old prompt", workerId: "worker-1" };
    const discardedOldAnswer = { ...entry(133), id: "old-answer", text: "Depends on which you mean:", workerId: "worker-1" };
    const newEditedPrompt = { ...entry(7), id: "msg-2", type: "user_input" as const, text: "edited prompt", timestamp: "2026-12-26T06:26:02.190Z" };
    const newAnswer = { ...entry(56), id: "new-answer", text: "new answer", timestamp: "2026-12-26T06:26:40.099Z" };

    const selected = selectDirectConversationEntries({
      transcriptEntries: [keptTurn, oldEditedPrompt, discardedOldAnswer],
      directWorkerEntries: [newEditedPrompt, newAnswer],
      supersededSeqRangesByWorker: {
        "worker-1": [{ from: 119, through: 138 }],
      },
      primaryWorkerId: "worker-2",
      workerOrder: ["worker-1", "worker-2"],
    });

    expect(selected.map((item) => ({ id: item.id, text: item.text }))).toEqual([
      { id: "turn-1-answer", text: "first answer" },
      { id: "msg-2", text: "edited prompt" },
      { id: "new-answer", text: "new answer" },
    ]);
  });
});
