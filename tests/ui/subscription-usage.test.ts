import { afterEach, expect, it, vi } from "vitest";
import { primaryMeters } from "@/components/home/SubscriptionStrip";
import { groupSubscriptions, SubscriptionUsageManager, type SubscriptionSource } from "@/interface/runners/SubscriptionUsageManager";
import type { RunnerRegistry } from "@/interface/runners/RunnerRegistry";

const now = Date.now();
const source: SubscriptionSource = {
  provider: "codex", accountId: "local", label: null, key: "a", identity: "user", plan: "pro",
  machine: "Studio", active: true, online: true, failed: false, observedAt: now, problem: null,
  windows: [{ id: "week", minutes: 10080, group: null, remainingCount: null, remainingPercent: 60, resetsAt: null }],
};

it("selects freshest non-stale windows across machines without adding values", () => {
  const groups = groupSubscriptions([
    { ...source, key: "b", active: false, machine: "Laptop", observedAt: now - 1000, windows: [
      { ...source.windows[0], remainingPercent: 50 },
      { ...source.windows[0], id: "short", minutes: 300, remainingPercent: 30 },
    ] },
    { ...source, key: "c", online: false, observedAt: now + 100, windows: [{ ...source.windows[0], remainingPercent: 0 }] },
    source,
  ], {}, now);
  expect(groups).toHaveLength(1);
  expect(primaryMeters(groups[0]).map((w) => w.remainingPercent)).toEqual([30, 60]);
  expect(groupSubscriptions([{ ...source, online: false }], {}, now)[0].windows[0].stale).toBe(true);
});

it("keeps unknown subscriptions separate unless linked and never merges different verified identities", () => {
  const unknown = { ...source, identity: null };
  const pair = [unknown, { ...unknown, key: "b" }];
  expect(groupSubscriptions(pair, {}, now)).toHaveLength(2);
  expect(groupSubscriptions(pair, { b: "a" }, now)).toHaveLength(1);
  expect(groupSubscriptions([source, { ...source, key: "b", identity: "other" }], { b: "a" }, now)).toHaveLength(2);
  expect(groupSubscriptions([source, { ...source, key: "b", provider: "claude" }], {}, now)).toHaveLength(2);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("refreshes on reconnect, isolates active scope and rejects stale responses after a runner identity changes", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  let notify = () => {};
  const connections = ["one", "two"].map((id) => ({
    runnerName: id, profileId: id, runnerInstanceId: id, status: "online",
    bootstrap: { runner: { capabilities: ["subscription_usage"] } },
  }));
  const probe = vi.fn(async (id: string) => ({ runnerInstanceId: id, readings: [{ ...source, identity: id }] }));
  const manager = new SubscriptionUsageManager({
    getSnapshot: () => ({ activeRunnerId: "one", connections }),
    subscribe: (listener: () => void) => { notify = listener; return () => {}; },
    getConnection: (id: string) => ({ getRuntimeAPIs: () => ({ accounts: { subscriptions: () => probe(id) } }) }),
  } as unknown as RunnerRegistry);
  manager.start();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.getSnapshot().groups).toHaveLength(2);
    manager.configure({ scope: "active" });
    expect(manager.getSnapshot().groups).toHaveLength(1);
    connections[0].status = "offline";
    notify();
    expect(manager.getSnapshot().groups[0].windows[0].stale).toBe(true);
    connections[0].status = "online";
    notify();
    connections[0].runnerInstanceId = "replacement";
    notify();
    await vi.advanceTimersByTimeAsync(0);
    expect(probe).toHaveBeenCalledTimes(4);
    expect(manager.getSnapshot().groups).toHaveLength(0);
    expect(manager.getSnapshot().failed).toBe(true);
  } finally {
    manager.stop();
  }
});
