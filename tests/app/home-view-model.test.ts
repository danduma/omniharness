import { describe, expect, it, vi } from "vitest";
import type { EventStreamState, ExecutionEventRecord, RunRecord } from "@/interface/home/types";

// The hook runs outside React here, so every hook it touches must exist on the
// mock or the module fails to bind. `useEffect` is a no-op: this suite asserts
// derived view-model values, not subscriptions.
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
  useMemo: (factory: () => unknown) => factory(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));

import { useHomeViewModel } from "@/interface/home/useHomeViewModel";
import { getWorkerModelOptions, resolveDefaultWorkerModel } from "@/interface/home/utils";

function createState(overrides: Partial<EventStreamState> = {}): EventStreamState {
  return {
    messages: [],
    plans: [],
    runs: [],
    accounts: [],
    agents: [],
    workers: [],
    executionEvents: [],
    frontendErrors: [],
    queuedMessages: [],
    recoveryIncidents: [],
    ...overrides,
  };
}

function createRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: "run-1",
    planId: "plan-1",
    mode: "direct",
    status: "done",
    createdAt: "2026-05-13T00:00:00.000Z",
    updatedAt: "2026-05-13T00:01:00.000Z",
    projectPath: "/workspace/project",
    title: "Finished direct run",
    ...overrides,
  };
}

function createExecutionEvent(overrides: Partial<ExecutionEventRecord> = {}): ExecutionEventRecord {
  return {
    id: "event-1",
    runId: "run-1",
    workerId: "run-1-worker-1",
    planItemId: null,
    eventType: "worker_session_resumed",
    details: JSON.stringify({ summary: "Recovered worker." }),
    createdAt: "2026-05-13T00:02:00.000Z",
    ...overrides,
  };
}

function useRenderViewModel(
  state: EventStreamState,
  workerCatalogData: Parameters<typeof useHomeViewModel>[0]["workerCatalogData"] = undefined,
  selectedCliAgent: Parameters<typeof useHomeViewModel>[0]["selectedCliAgent"] = "codex",
) {
  return useHomeViewModel({
    state,
    selectedRunId: "run-1",
    selectedCliAgent,
    selectedModel: "gpt-5",
    selectedEffort: "medium",
    draftProjectPath: null,
    searchQuery: "",
    apiKeys: {},
    workerCatalogData,
  });
}

describe("useHomeViewModel", () => {
  it("offers no Antigravity models until the CLI reports them", () => {
    expect(getWorkerModelOptions(undefined, "antigravity")).toEqual([]);
    expect(getWorkerModelOptions({ antigravity: [] }, "antigravity")).toEqual([]);
    const reported = [{ value: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }];
    expect(getWorkerModelOptions({ antigravity: reported }, "antigravity")).toEqual(reported);
  });

  it("keeps historical Gemini conversations readable without offering the retired CLI", () => {
    const existing = useRenderViewModel(createState({ runs: [createRun({ preferredWorkerType: "gemini" })] }), undefined, "gemini");
    expect(existing.composerWorkerOptions.map((option) => option.value)).not.toContain("gemini");
    const fresh = useRenderViewModel(createState(), undefined, "auto");
    expect(fresh.composerWorkerOptions.map((option) => option.value)).not.toContain("gemini");
    expect(fresh.activeAllowedWorkerTypes).not.toContain("gemini");
  });

  it("does not fall back to Gemini when it is the only installed legacy CLI", () => {
    const viewModel = useRenderViewModel(createState(), { workers: [{
      type: "gemini", label: "Gemini", availability: { status: "ok", binary: true, apiKey: true, endpoint: null },
    }] }, "auto");
    expect(viewModel.availableWorkerTypes).not.toContain("gemini");
    expect(viewModel.autoSelectedWorkerType).not.toBe("gemini");
  });

  it("offers Claude Opus 5.6 as the frontend fallback default while listing families in order", () => {
    const options = getWorkerModelOptions(undefined, "claude");
    expect(resolveDefaultWorkerModel(options, "claude")).toBe("claude-opus-5-6");
    expect(options.slice(0, 6)).toEqual([
      { value: "claude-fable-5-2", label: "Fable 5.2" },
      { value: "claude-fable-5-1", label: "Fable 5.1" },
      { value: "claude-fable-5", label: "Fable 5" },
      { value: "claude-opus-5-6", label: "Opus 5.6" },
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-opus-5", label: "Opus 5" },
    ]);
  });

  it("does not keep a completed direct conversation busy just because its worker is idle", () => {
    const viewModel = useRenderViewModel(createState({
      runs: [createRun()],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Do the thing",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
      workers: [{
        id: "run-1-worker-1",
        runId: "run-1",
        type: "gemini",
        status: "idle",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:01:00.000Z",
      }],
      agents: [{
        name: "run-1-worker-1",
        type: "gemini",
        state: "idle",
        currentText: "",
        lastText: "",
      }],
    }));

    expect(viewModel.conversationWorkerGroups.active).toEqual([]);
    expect(viewModel.conversationWorkerGroups.finished.map((worker) => worker.id)).toEqual(["run-1-worker-1"]);
    expect(viewModel.activeConversationAgents).toEqual([]);
    expect(viewModel.hasActiveWorker).toBe(false);
    expect(viewModel.isConversationStoppable).toBe(false);
    expect(viewModel.isConversationThinking).toBe(false);
  });

  it("keeps workers from a completed commit out of active conversation activity", () => {
    const viewModel = useRenderViewModel(createState({
      runs: [createRun({ mode: "commit", status: "done", title: "Commit" })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Commit the changes",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
      workers: [{
        id: "run-1-worker-1",
        runId: "run-1",
        type: "gemini",
        status: "idle",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:01:00.000Z",
      }],
      agents: [{
        name: "run-1-worker-1",
        type: "gemini",
        state: "idle",
        currentText: "",
        lastText: "Committed and pushed changes.",
      }],
    }));

    expect(viewModel.conversationWorkerGroups.active).toEqual([]);
    expect(viewModel.conversationWorkerGroups.finished.map((worker) => worker.id)).toEqual(["run-1-worker-1"]);
  });

  it("does not show a manual-recovery run as thinking because of a stale recovering worker", () => {
    const viewModel = useRenderViewModel(createState({
      runs: [createRun({
        mode: "direct",
        status: "needs_recovery",
        lastError: "This run needs manual recovery before it can continue.",
      })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Do the thing",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
      workers: [{
        id: "run-1-worker-1",
        runId: "run-1",
        type: "gemini",
        status: "recovering",
        createdAt: "2026-05-13T00:00:00.000Z",
        updatedAt: "2026-05-13T00:01:00.000Z",
      }],
    }));

    expect(viewModel.conversationWorkerGroups.active).toEqual([]);
    expect(viewModel.conversationWorkerGroups.finished.map((worker) => worker.id)).toEqual(["run-1-worker-1"]);
    expect(viewModel.activeConversationAgents).toEqual([]);
    expect(viewModel.hasActiveWorker).toBe(false);
    expect(viewModel.isConversationStoppable).toBe(false);
    expect(viewModel.isConversationThinking).toBe(false);
  });

  it("does not label permanent worker auth failures as reconnecting", () => {
    const state = createState({
      runs: [createRun({
        mode: "direct",
        status: "failed",
        failedAt: "2026-06-29T13:08:41.000Z",
        lastError: 'Spawn failed: failed to start gemini agent via gemini: {"code":-32000,"message":"Gemini API key is missing or not configured."}',
        preferredWorkerType: "gemini",
      })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Do the thing",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
    });
    const workerCatalogData: Parameters<typeof useHomeViewModel>[0]["workerCatalogData"] = {
      workers: [{
        type: "gemini",
        label: "Gemini",
        availability: {
          status: "ok",
          binary: true,
          apiKey: null,
          endpoint: null,
          message: "Gemini login state was detected.",
        },
        installation: {
          command: "gemini",
          path: "/usr/local/bin/gemini",
          dir: "/usr/local/bin",
        },
        authentication: {
          status: "authenticated",
          method: "session_file",
          message: "Gemini login state was detected.",
          setupCommand: "gemini",
        },
      }],
      workerModels: {},
    };
    const viewModel = useRenderViewModel(state, workerCatalogData);

    expect(viewModel.conversationFailure).toMatchObject({
      tone: "error",
      action: "Run failed",
      message: 'Spawn failed: failed to start gemini agent via gemini: {"code":-32000,"message":"Gemini API key is missing or not configured."}',
    });
  });

  it("tells the user to sign in again when the credential was proven dead", () => {
    // The reported bug: a revoked OAuth token produced "Run failed: 401 …"
    // plus "Send a message to reconnect; the worker will respawn
    // automatically." Every resend respawned a worker against the same dead
    // token. The server proved the credential dead, so the notice now names
    // the account and the fix.
    const state = createState({
      accounts: [{
        id: "claude-sub-1",
        cliType: "claude",
        provider: "anthropic",
        type: "subscription",
        label: "claude-sub-1",
        authMode: "local_session",
        enabled: true,
        priority: 0,
        capacity: 50,
        resetSchedule: null,
        status: null,
        statusCheckedAt: null,
        metadata: null,
        createdAt: "2026-08-16T00:00:00.000Z",
        updatedAt: null,
      }],
      runs: [createRun({
        mode: "direct",
        status: "failed",
        failedAt: "2026-08-16T11:00:23.000Z",
        lastError: "Ask failed: Internal error: Failed to authenticate. API Error: 401 OAuth access token has been revoked. [credential_verified_dead:claude-sub-1]",
        preferredWorkerType: "claude",
      })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Do the thing",
        createdAt: "2026-08-16T10:00:00.000Z",
      }],
    });

    const viewModel = useRenderViewModel(state);

    expect(viewModel.conversationFailure).toMatchObject({
      tone: "error",
      action: "Sign in again",
      suggestion: "Select Sign in again to reconnect this Claude account inside OmniHarness, then send your message again.",
    });
    expect(viewModel.conversationFailure?.message).toContain("claude-sub-1");
    // Neither the internal marker nor the spawn-readiness line reaches the user.
    expect(JSON.stringify(viewModel.conversationFailure)).not.toContain("credential_verified");
    expect(JSON.stringify(viewModel.conversationFailure)).not.toContain("Ready to spawn");
  });

  it("does not show a stale failed-run notice after newer recovery success", () => {
    const viewModel = useRenderViewModel(createState({
      runs: [createRun({
        mode: "direct",
        status: "failed",
        lastError: "Ask failed: Agent not found: run-1-worker-2",
        failedAt: "2026-05-13T00:01:00.000Z",
        updatedAt: "2026-05-13T00:01:00.000Z",
      })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Do the thing",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
      executionEvents: [
        createExecutionEvent({
          id: "event-success",
          eventType: "auto_commit_created",
          createdAt: "2026-05-13T00:03:00.000Z",
          details: JSON.stringify({ summary: "Auto-commit created after recovery." }),
        }),
        createExecutionEvent({
          id: "event-failed",
          eventType: "run_failed",
          createdAt: "2026-05-13T00:01:00.000Z",
          details: JSON.stringify({ summary: "Ask failed: Agent not found: run-1-worker-2" }),
        }),
      ],
    }));

    expect(viewModel.conversationFailure).toBeNull();
  });

  it("does not show stale stuck-worker recovery once the supervisor is awaiting input", () => {
    const viewModel = useRenderViewModel(createState({
      runs: [createRun({
        mode: "direct",
        status: "awaiting_user",
      })],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [
        {
          id: "message-1",
          runId: "run-1",
          role: "user",
          kind: "checkpoint",
          content: "Do the thing",
          createdAt: "2026-05-13T00:00:00.000Z",
        },
        {
          id: "message-2",
          runId: "run-1",
          role: "supervisor",
          kind: "implementation_confirmation",
          content: "I found the plan and need confirmation before implementing.",
          createdAt: "2026-05-13T00:01:00.000Z",
        },
      ],
      workers: [{
        id: "run-1-worker-1",
        runId: "run-1",
        type: "gemini",
        status: "stuck",
        createdAt: "2026-05-13T00:00:10.000Z",
        updatedAt: "2026-05-13T00:00:30.000Z",
      }],
      executionEvents: [{
        id: "event-1",
        runId: "run-1",
        workerId: "run-1-worker-1",
        eventType: "worker_stuck",
        details: JSON.stringify({ summary: "run-1-worker-1 appears stuck" }),
        createdAt: "2026-05-13T00:00:30.000Z",
      }],
    }));

    expect(viewModel.hasStuckWorker).toBe(false);
    expect(viewModel.showRecoverableRunningState).toBe(false);
    expect(viewModel.latestStuckEvent).toBeNull();
  });

  it("does not treat cached selected-run previews as authoritative conversation loads", () => {
    const viewModel = useRenderViewModel(createState({
      snapshotRunId: "run-1",
      snapshotSource: "cache",
      runs: [createRun()],
      plans: [{ id: "plan-1", path: "/workspace/project" }],
      messages: [{
        id: "message-1",
        runId: "run-1",
        role: "user",
        kind: "checkpoint",
        content: "Cached preview only",
        createdAt: "2026-05-13T00:00:00.000Z",
      }],
    }));

    expect(viewModel.isSelectedConversationPreviewAvailable).toBe(true);
    expect(viewModel.isSelectedConversationLoaded).toBe(false);
  });
});
