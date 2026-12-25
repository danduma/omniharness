import { describe, expect, it, vi } from "vitest";
import { HandoffManager } from "@/interface/home/HandoffManager";
import type { RuntimeAPIs } from "@/runtime-api/types";

describe("HandoffManager", () => {
  it("starts handoffs with real model and effort defaults and refreshes them when the target CLI changes", () => {
    const manager = new HandoffManager();
    manager.configureTargetModels({
      codex: [{ value: "codex-model", label: "Codex model" }],
      claude: [{ value: "claude-model", label: "Claude model" }],
    });

    manager.open({ runId: "source", workerId: "worker", sourceWorkerType: "codex", forkedFromMessageId: null, reason: "manual_session" });
    expect(manager.getSnapshot()).toMatchObject({
      targetWorkerType: "claude",
      model: "claude-model",
      effort: "High",
      accountId: "",
    });

    manager.setTargetWorkerType("codex");
    expect(manager.getSnapshot()).toMatchObject({
      targetWorkerType: "codex",
      model: "codex-model",
      effort: "High",
      accountId: "",
    });
  });

  it("starts a fork into the same CLI from the source conversation's own model, effort and account", () => {
    const manager = new HandoffManager();
    manager.configureTargetModels({
      codex: [{ value: "codex-model", label: "Codex model" }],
      claude: [{ value: "claude-default", label: "Default" }, { value: "claude-current", label: "Current" }],
    });
    manager.open({
      runId: "source", workerId: "worker", sourceWorkerType: "claude", forkedFromMessageId: null, reason: "manual_session",
      sourceSelection: { model: "claude-current", effort: "Low", accountId: "account-1" },
    });
    expect(manager.getSnapshot()).toMatchObject({ targetWorkerType: "codex", model: "codex-model", effort: "High", accountId: "" });

    manager.setTargetWorkerType("claude");
    expect(manager.getSnapshot()).toMatchObject({ targetWorkerType: "claude", model: "claude-current", effort: "Low", accountId: "account-1" });
  });

  it("keeps preparation and launch in one durable manager state", async () => {
    const prepared = {
      id: "handoff-1", sourceRunId: "source", sourceWorkerId: "worker", targetRunId: null,
      forkedFromMessageId: null, reason: "manual_session" as const, status: "ready" as const, revision: 2,
      sourceSeq: 1, workspaceFingerprint: "workspace", operationId: null,
      target: { workerType: "claude" as const, model: null, effort: null, accountId: null }, packet: null,
      lastError: null, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    };
    const api = {
      getActive: vi.fn().mockResolvedValue({ handoff: null }),
      prepare: vi.fn().mockResolvedValue({ handoff: prepared }),
      revise: vi.fn(), get: vi.fn(), cancel: vi.fn(),
      launch: vi.fn().mockResolvedValue({ handoff: { ...prepared, status: "completed", targetRunId: "target" } }),
    } as unknown as RuntimeAPIs["handoffs"];
    const manager = new HandoffManager();
    manager.configure(api);
    manager.open({ runId: "source", workerId: "worker", sourceWorkerType: "codex", forkedFromMessageId: null, reason: "manual_session" });
    await manager.prepare();
    expect(manager.getSnapshot().handoff?.id).toBe("handoff-1");
    expect(await manager.launch()).toBe("target");
    expect(manager.getSnapshot().request).toBeNull();
  });

  it("shows the server message when handoff preparation rejects with a structured runtime error", async () => {
    const api = {
      getActive: vi.fn().mockResolvedValue({ handoff: null }),
      prepare: vi.fn().mockRejectedValue({
        code: "handoff_summary_failed",
        message: "The target CLI could not summarize the handoff.",
        surface: "web",
      }),
      revise: vi.fn(), get: vi.fn(), cancel: vi.fn(), launch: vi.fn(),
    } as unknown as RuntimeAPIs["handoffs"];
    const manager = new HandoffManager();
    manager.configure(api);
    manager.open({ runId: "source", workerId: "worker", sourceWorkerType: "codex", forkedFromMessageId: null, reason: "manual_session" });

    await manager.prepare();

    expect(manager.getSnapshot()).toMatchObject({
      preparing: false,
      error: "The target CLI could not summarize the handoff.",
    });
  });

  it("ignores an active-draft response owned by a previously opened conversation", async () => {
    let resolveFirst!: (value: unknown) => void;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const api = {
      getActive: vi.fn().mockImplementationOnce(() => first).mockResolvedValueOnce({ handoff: null }),
      prepare: vi.fn(), revise: vi.fn(), get: vi.fn(), cancel: vi.fn(), launch: vi.fn(),
    } as unknown as RuntimeAPIs["handoffs"];
    const manager = new HandoffManager();
    manager.configure(api);
    manager.open({ runId: "source-a", workerId: "worker-a", sourceWorkerType: "codex", forkedFromMessageId: null, reason: "manual_session" });
    manager.open({ runId: "source-b", workerId: "worker-b", sourceWorkerType: "claude", forkedFromMessageId: null, reason: "manual_session" });
    resolveFirst({ handoff: { id: "stale", sourceRunId: "source-a" } });
    await first;
    await Promise.resolve();
    expect(manager.getSnapshot().request?.runId).toBe("source-b");
    expect(manager.getSnapshot().handoff).toBeNull();
  });

  it("does not overwrite fields edited while the active handoff lookup is pending", async () => {
    let resolveActive!: (value: unknown) => void;
    const active = new Promise((resolve) => { resolveActive = resolve; });
    const api = {
      getActive: vi.fn().mockReturnValue(active),
      prepare: vi.fn(), revise: vi.fn(), get: vi.fn(), cancel: vi.fn(), launch: vi.fn(),
    } as unknown as RuntimeAPIs["handoffs"];
    const manager = new HandoffManager();
    manager.configure(api);
    manager.open({ runId: "source", workerId: "worker", sourceWorkerType: "codex", forkedFromMessageId: null, reason: "manual_session" });
    manager.setModel("user-model");
    manager.setEffort("Max");

    resolveActive({
      handoff: {
        id: "handoff", sourceRunId: "source",
        target: { workerType: "claude", model: "server-model", effort: "Low", accountId: null },
        packet: null,
      },
    });
    await active;
    await Promise.resolve();

    expect(manager.getSnapshot()).toMatchObject({ model: "user-model", effort: "Max" });
  });
});
