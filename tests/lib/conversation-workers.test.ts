import { describe, expect, it } from "vitest";
import {
  buildWorkerLists,
  buildWorkerPreview,
  formatHumanDuration,
  getWorkerRuntimeLabel,
  isWorkerActiveStatus,
  mergeWorkerLiveStatus,
  selectPrimaryConversationAgent,
  type ConversationWorkerAgent,
  type ConversationWorkerRecord,
} from "@/lib/conversation-workers";

describe("conversation worker helpers", () => {
  it("treats live and waiting workers as active while grouping terminal workers as finished", () => {
    const workers: ConversationWorkerRecord[] = [
      { id: "worker-starting", runId: "run-1", type: "codex", status: "starting" },
      { id: "worker-idle", runId: "run-1", type: "claude", status: "idle" },
      { id: "worker-stuck", runId: "run-1", type: "gemini", status: "stuck" },
      { id: "worker-cancelled", runId: "run-1", type: "codex", status: "cancelled" },
      { id: "worker-error", runId: "run-1", type: "codex", status: "error" },
    ];

    expect(isWorkerActiveStatus("starting")).toBe(true);
    expect(isWorkerActiveStatus("idle")).toBe(true);
    expect(isWorkerActiveStatus("working")).toBe(true);
    expect(isWorkerActiveStatus("stuck")).toBe(true);
    expect(isWorkerActiveStatus("cancelled")).toBe(false);
    expect(isWorkerActiveStatus("stopped")).toBe(false);
    expect(isWorkerActiveStatus("finished")).toBe(false);
    expect(isWorkerActiveStatus("done")).toBe(false);

    expect(buildWorkerLists(workers)).toEqual({
      active: [workers[0], workers[1], workers[2]],
      finished: [workers[3], workers[4]],
    });
  });

  it("lets live bridge state keep a stale persisted worker active", () => {
    const workers: ConversationWorkerRecord[] = [
      { id: "worker-live", runId: "run-1", type: "codex", status: "cancelled" },
      { id: "worker-done", runId: "run-1", type: "codex", status: "cancelled" },
    ];
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-live",
        state: "working",
        currentText: "Still applying changes.",
      },
    ];

    const merged = mergeWorkerLiveStatus(workers, agents);

    expect(merged[0]).toEqual(expect.objectContaining({ id: "worker-live", status: "working" }));
    expect(merged[1]).toBe(workers[1]);
    expect(buildWorkerLists(merged)).toEqual({
      active: [merged[0]],
      finished: [workers[1]],
    });
  });

  it("does not revive cancelled workers from persisted-only output", () => {
    const workers: ConversationWorkerRecord[] = [
      { id: "worker-cancelled", runId: "run-1", type: "codex", status: "cancelled" },
    ];
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-cancelled",
        state: "cancelled",
        currentText: "Persisted text from before cancellation.",
        lastText: "Persisted text from before cancellation.",
        bridgeMissing: true,
      },
    ];

    const merged = mergeWorkerLiveStatus(workers, agents);

    expect(merged[0]).toBe(workers[0]);
    expect(buildWorkerLists(merged)).toEqual({
      active: [],
      finished: [workers[0]],
    });
  });

  it("applies terminal live state to stale persisted active workers", () => {
    const workers: ConversationWorkerRecord[] = [
      { id: "worker-stale", runId: "run-1", type: "codex", status: "working" },
    ];
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-stale",
        state: "error",
        lastError: "Spawn failed: Agent session did not include a session id.",
        bridgeMissing: true,
      },
    ];

    const merged = mergeWorkerLiveStatus(workers, agents);

    expect(merged[0]).toEqual(expect.objectContaining({ id: "worker-stale", status: "error" }));
    expect(buildWorkerLists(merged)).toEqual({
      active: [],
      finished: [merged[0]],
    });
  });

  it("prefers live text, then persisted output, then errors for collapsed worker previews", () => {
    const activeAgent: ConversationWorkerAgent = {
      name: "worker-live",
      state: "working",
      currentText: "Investigating the retry bug in the worker cleanup path.",
      lastText: "Older output",
    };
    const persistedAgent: ConversationWorkerAgent = {
      name: "worker-persisted",
      state: "idle",
      displayText: "Completed a clean terminal snapshot for the worker.",
      lastText: "Older output",
    };
    const failedAgent: ConversationWorkerAgent = {
      name: "worker-failed",
      state: "error",
      lastError: "Bridge request failed",
    };

    expect(buildWorkerPreview(activeAgent)).toContain("Investigating the retry bug");
    expect(buildWorkerPreview(persistedAgent)).toContain("Completed a clean terminal snapshot");
    expect(buildWorkerPreview(failedAgent)).toBe("Bridge request failed");
  });

  it("does not select a cancelled direct agent just because it has stale current text", () => {
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-cancelled",
        state: "cancelled",
        currentText: "Stale output from before cancellation.",
      },
      {
        name: "worker-latest",
        state: "idle",
        currentText: "",
        lastText: "Latest reply.",
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-latest");
  });

  it("selects the newest cancelled direct agent with persisted output", () => {
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-empty",
        state: "cancelled",
        currentText: "",
        lastText: "",
      },
      {
        name: "worker-older-output",
        state: "cancelled",
        lastText: "Older transcript output.",
      },
      {
        name: "worker-latest-output",
        state: "cancelled",
        lastText: "Latest transcript output.",
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-latest-output");
  });

  it("stays on the worker that was just stopped when a newer worker had already failed", () => {
    // Session 5f73e778c81b: Stop cancelled worker 1 and the view jumped to
    // worker 2, a failed spawn, which hid the reply worker 1 had just written.
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-1",
        state: "cancelled",
        lastText: "The work is done and pushed.",
        updatedAt: "2026-12-29T04:20:25.000Z",
      },
      {
        name: "worker-2",
        state: "cancelled",
        lastText: "Spawn failed: system resources are low.",
        updatedAt: "2026-12-29T02:41:35.000Z",
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-1");
  });

  it("does not let an empty active placeholder hide older direct output", () => {
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-with-output",
        state: "cancelled",
        lastText: "Persisted output that should remain visible.",
      },
      {
        name: "worker-empty-recovery",
        state: "starting",
        currentText: "",
        lastText: "",
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-with-output");
  });

  it("prefers an actively working replacement worker over a cancelled worker with stale lastText", () => {
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-1",
        state: "cancelled",
        lastText: "Depends on which you mean: stale answer from before edit.",
      },
      {
        name: "worker-2",
        state: "working",
        currentText: "",
        lastText: "",
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-2");
  });

  it("prefers a non-cancelled worker waiting on permission over a cancelled worker with stale lastText", () => {
    const agents: ConversationWorkerAgent[] = [
      {
        name: "worker-1",
        state: "cancelled",
        lastText: "Stale answer.",
      },
      {
        name: "worker-2",
        state: "idle",
        currentText: "",
        lastText: "",
        pendingPermissions: [{ requestId: 1 }],
      },
    ];

    expect(selectPrimaryConversationAgent(agents, true)?.name).toBe("worker-2");
  });

  it("keeps non-direct conversations on the first agent snapshot", () => {
    const agents: ConversationWorkerAgent[] = [
      { name: "worker-1", state: "cancelled", currentText: "Older output." },
      { name: "worker-2", state: "idle", lastText: "Newer output." },
    ];

    expect(selectPrimaryConversationAgent(agents, false)?.name).toBe("worker-1");
  });

  it("formats worker runtime from start and finish timestamps", () => {
    expect(formatHumanDuration(9_120_000)).toBe("2 hours, 32 minutes");
    expect(formatHumanDuration(59_000)).toBe("59 seconds");
    expect(formatHumanDuration(60_000)).toBe("1 minute");

    const finishedWorker: ConversationWorkerRecord = {
      id: "worker-done",
      runId: "run-1",
      type: "codex",
      status: "cancelled",
      createdAt: "2026-04-27T00:00:00.000Z",
      updatedAt: "2026-04-27T02:32:00.000Z",
    };
    const activeWorker: ConversationWorkerRecord = {
      id: "worker-live",
      runId: "run-1",
      type: "codex",
      status: "working",
      createdAt: "2026-04-27T00:00:00.000Z",
      updatedAt: "2026-04-27T00:10:00.000Z",
    };

    expect(getWorkerRuntimeLabel(finishedWorker)).toBe("2 hr 32 min");
    expect(getWorkerRuntimeLabel(activeWorker, new Date("2026-04-27T01:15:00.000Z").getTime())).toBe("10 min");

    expect(getWorkerRuntimeLabel({
      ...activeWorker,
      activeWorkDurationMs: 2 * 60_000,
      activeWorkStartedAt: "2026-04-27T01:10:00.000Z",
    }, new Date("2026-04-27T01:15:00.000Z").getTime())).toBe("7 min");
  });
});
