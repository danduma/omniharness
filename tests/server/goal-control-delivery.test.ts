import { beforeEach, describe, expect, it, vi } from "vitest";
import { __resetNamedEventsForTests } from "@/server/events/named-events";
import { deliverPendingGoalControls, type GoalDeliveryDependencies } from "@/server/runs/goal-control-delivery";
import { __resetGoalContinuationForTests } from "@/server/runs/goal-worker-continuation";

const NOW = Date.parse("2026-12-28T06:34:15.000Z");
const MISSING = new Error("Get agent failed: 404 Agent not found: worker-1");

function dependencies(overrides: {
  status?: string;
  parked?: boolean;
  agent?: { state: string } | Error;
  run?: Record<string, unknown>;
  worker?: Record<string, unknown>;
  undelivered?: boolean;
  recoveryIncident?: boolean;
  now?: () => number;
} = {}) {
  return {
    listPendingControls: vi.fn(async () => [{ runId: "run-1", workerId: "worker-1", status: overrides.status ?? "pending" }]),
    hasParkedControl: vi.fn(() => overrides.parked ?? false),
    loadRun: vi.fn(async () => ({
      id: "run-1", mode: "direct", status: "done", archivedAt: null, lastActivityAt: new Date(NOW - 1_000), ...overrides.run,
    }) as never),
    loadWorker: vi.fn(async () => ({
      id: "worker-1", runId: "run-1", status: "idle", bridgeSessionId: "session-1", updatedAt: new Date(NOW - 1_000), ...overrides.worker,
    }) as never),
    hasUndeliveredMessages: vi.fn(async () => overrides.undelivered ?? false),
    hasResumableQuotaIncident: vi.fn(async () => false),
    hasOpenRecoveryIncident: vi.fn(async () => overrides.recoveryIncident ?? false),
    getAgent: vi.fn(async () => {
      const agent = overrides.agent ?? { state: "idle" };
      if (agent instanceof Error) throw agent;
      return agent;
    }),
    redeliver: vi.fn(async () => undefined),
    revive: vi.fn(async () => undefined),
    now: overrides.now ?? (() => NOW),
  } satisfies GoalDeliveryDependencies;
}

describe("deliverPendingGoalControls", () => {
  beforeEach(() => {
    __resetNamedEventsForTests();
    __resetGoalContinuationForTests();
  });

  it("sends an undelivered goal to an idle agent even though its run already settled", async () => {
    const deps = dependencies();
    await deliverPendingGoalControls(deps);
    expect(deps.redeliver).toHaveBeenCalledWith("run-1");
    expect(deps.revive).not.toHaveBeenCalled();
  });

  it("resumes the agent when it is gone, once per cooldown", async () => {
    let now = NOW;
    const deps = dependencies({ agent: MISSING, now: () => now });
    await deliverPendingGoalControls(deps);
    now += 15_000;
    await deliverPendingGoalControls(deps);
    expect(deps.revive).toHaveBeenCalledTimes(1);
    expect(deps.redeliver).not.toHaveBeenCalled();
  });

  it("delivers a pause or clear the agent refused mid-turn", async () => {
    const deps = dependencies({ status: "cleared", parked: true });
    await deliverPendingGoalControls(deps);
    expect(deps.redeliver).toHaveBeenCalledWith("run-1");
  });

  it("does not resume an agent only to clear its goal", async () => {
    const deps = dependencies({ status: "cleared", parked: true, agent: MISSING });
    await deliverPendingGoalControls(deps);
    expect(deps.revive).not.toHaveBeenCalled();
  });

  it.each([
    ["a busy agent", { agent: { state: "working" } }],
    ["a runtime that cannot answer yet", { agent: new Error("connect ECONNREFUSED 127.0.0.1:7800") }],
    ["a stopped conversation", { run: { status: "cancelled" } }],
    ["an archived conversation", { run: { archivedAt: new Date(NOW) } }],
    ["a quota wait", { run: { status: "quota_waiting" } }],
    ["a message already on its way", { undelivered: true }],
    ["an open recovery incident", { recoveryIncident: true }],
    ["a cleared goal nothing is parked for", { status: "cleared" }],
  ] as Array<[string, Parameters<typeof dependencies>[0]]>)("leaves %s alone", async (_label, overrides) => {
    const deps = dependencies(overrides);
    await deliverPendingGoalControls(deps);
    expect(deps.redeliver).not.toHaveBeenCalled();
    expect(deps.revive).not.toHaveBeenCalled();
  });
});
