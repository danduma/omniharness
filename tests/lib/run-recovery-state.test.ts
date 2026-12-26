import { describe, expect, it } from "vitest";
import { applyRunRecoveryOptimisticUpdate, type RecoverableConversationState } from "@/lib/run-recovery-state";

describe("applyRunRecoveryOptimisticUpdate", () => {
  it("clears stale failures, truncates downstream state, and archives existing workers while rerunning", () => {
    const state: RecoverableConversationState = {
      runs: [
        {
          id: "run-1",
          status: "failed",
          lastError: "Old bridge error",
          failedAt: "2026-04-23T10:01:00.000Z",
        },
      ],
      messages: [
        {
          id: "message-1",
          runId: "run-1",
          role: "user",
          content: "Original prompt",
          createdAt: "2026-04-23T10:00:00.000Z",
        },
        {
          id: "message-2",
          runId: "run-1",
          role: "system",
          kind: "error",
          content: "Run failed: Old bridge error",
          createdAt: "2026-04-23T10:01:00.000Z",
        },
      ],
      workers: [
        { id: "worker-1", runId: "run-1", type: "codex", status: "error" },
        { id: "worker-2", runId: "run-1", type: "claude", status: "working" },
      ],
      agents: [
        { name: "worker-1", state: "error", lastError: "Old bridge error" },
        { name: "worker-2", state: "working", currentText: "Still running" },
      ],
      executionEvents: [
        { id: "event-1", runId: "run-1", workerId: "worker-1", eventType: "worker_error" },
        { id: "event-2", runId: "run-1", eventType: "run_failed" },
      ],
      queuedMessages: [
        { id: "queued-1", runId: "run-1" },
        { id: "queued-2", runId: "run-2" },
      ],
    };

    const nextState = applyRunRecoveryOptimisticUpdate(state, {
      runId: "run-1",
      action: "edit",
      targetMessageId: "message-1",
    });

    expect(nextState.runs).toEqual([
      {
        id: "run-1",
        status: "running",
        lastError: null,
        failedAt: null,
      },
    ]);
    expect(nextState.messages).toEqual([
      {
        ...state.messages[0],
        editedFromMessageId: "message-1",
      },
    ]);
    expect(nextState.workers).toEqual([
      { id: "worker-1", runId: "run-1", type: "codex", status: "cancelled" },
      { id: "worker-2", runId: "run-1", type: "claude", status: "cancelled" },
    ]);
    expect(nextState.agents).toEqual([]);
    expect(nextState.executionEvents).toEqual([]);
    expect(nextState.queuedMessages).toEqual([{ id: "queued-2", runId: "run-2" }]);
  });

  it("updates the checkpoint content when rerunning from an edited user message", () => {
    const state: RecoverableConversationState = {
      runs: [{ id: "run-1", status: "failed", lastError: "Old bridge error", failedAt: "2026-04-23T10:01:00.000Z" }],
      messages: [
        {
          id: "message-1",
          runId: "run-1",
          role: "user",
          content: "Original prompt",
          createdAt: "2026-04-23T10:00:00.000Z",
        },
      ],
      workers: [],
      agents: [],
      executionEvents: [],
    };

    const nextState = applyRunRecoveryOptimisticUpdate(state, {
      runId: "run-1",
      action: "edit",
      targetMessageId: "message-1",
      content: "Updated prompt",
    });

    expect(nextState.messages).toEqual([
      {
        id: "message-1",
        runId: "run-1",
        role: "user",
        content: "Updated prompt",
        editedFromMessageId: "message-1",
        createdAt: "2026-04-23T10:00:00.000Z",
      },
    ]);
  });

  it("keeps direct session failures visible while retrying", () => {
    const state: RecoverableConversationState = {
      runs: [
        {
          id: "run-1",
          mode: "direct",
          status: "failed",
          lastError: "Gemini project session store was empty; retry will reconstruct the saved session from the OmniHarness worker stream.",
          failedAt: "2026-05-24T19:03:00.000Z",
        },
      ],
      messages: [
        {
          id: "message-1",
          runId: "run-1",
          role: "user",
          content: "here, this one",
          createdAt: "2026-05-24T19:02:31.000Z",
        },
        {
          id: "message-2",
          runId: "run-1",
          role: "system",
          content: "late status",
          createdAt: "2026-05-24T19:02:32.000Z",
        },
      ],
      workers: [{ id: "worker-3", runId: "run-1", type: "gemini", status: "cancelled" }],
      agents: [{ name: "worker-3", state: "cancelled", lastText: "Previous output" }],
      executionEvents: [{ id: "event-1", runId: "run-1", workerId: "worker-3", eventType: "worker_cancelled" }],
      queuedMessages: [{ id: "queued-1", runId: "run-1" }],
    };

    const nextState = applyRunRecoveryOptimisticUpdate(state, {
      runId: "run-1",
      action: "retry",
      targetMessageId: "message-1",
    });

    expect(nextState.runs[0]).toMatchObject({
      id: "run-1",
      mode: "direct",
      status: "failed",
      lastError: "Gemini project session store was empty; retry will reconstruct the saved session from the OmniHarness worker stream.",
      failedAt: "2026-05-24T19:03:00.000Z",
    });
    expect(nextState.messages).toEqual(state.messages);
    expect(nextState.workers).toEqual(state.workers);
    expect(nextState.agents).toEqual(state.agents);
    expect(nextState.executionEvents).toEqual(state.executionEvents);
    expect(nextState.queuedMessages).toEqual(state.queuedMessages);
  });
});
