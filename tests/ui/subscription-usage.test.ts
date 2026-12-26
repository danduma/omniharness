import { afterEach, expect, it, vi } from "vitest";
import { groupObservedAt, primaryMeters, showsMachines, subscriptionUpdatedLabel } from "@/components/home/SubscriptionStrip";
import { groupSubscriptions, SubscriptionUsageManager, type SubscriptionSource } from "@/interface/runners/SubscriptionUsageManager";
import type { RunnerRegistry } from "@/interface/runners/RunnerRegistry";

const now = Date.now();
const source: SubscriptionSource = {
  provider: "codex", accountId: "local", label: null, key: "a", identity: "user", plan: "pro",
  machine: "Studio", active: true, online: true, failed: false, observedAt: now, problem: null,
  windows: [{ id: "week", minutes: 10080, group: null, remainingCount: null, remainingPercent: 60, resetsAt: null }],
};

it("uses relative subscription timestamps through exactly 24 hours", () => {
  const time = new Intl.DateTimeFormat("en", { weekday: "short", hour: "numeric", minute: "2-digit" });
  const observedAt = new Date(2026, 11, 12, 13, 58).getTime();
  const label = (age: number) => subscriptionUpdatedLabel(observedAt, observedAt + age, time);
  expect(label(-1000)).toBe("Updated just now");
  expect(label(59_999)).toBe("Updated just now");
  expect(label(60_000)).toBe("Updated 1 min ago");
  expect(label(299_999)).toBe("Updated 4 min ago");
  expect(label(3_600_000)).toBe("Updated 1 hr ago");
  expect(label(86_400_000)).toBe("Updated 24 hr ago");
  expect(label(86_400_001)).toBe("Updated Sat 1:58 PM");
});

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

it("lists machines only for separate accounts or missing usage", () => {
  const shared = [source, { ...source, key: "b", machine: "Laptop" }];
  const visible = (sources: SubscriptionSource[]) => {
    const groups = groupSubscriptions(sources, {}, now);
    return groups.map((group) => showsMachines(group, groups));
  };
  expect(visible(shared)).toEqual([false]);
  expect(visible([...shared, { ...source, key: "c", provider: "claude" }])).toEqual([false, false]);
  expect(visible([...shared, { ...source, key: "c", identity: "other" }])).toEqual([true, true]);
  expect(visible([{ ...source, windows: [], observedAt: null, problem: "signIn" }])).toEqual([true]);
});

it("picks the freshest active timestamp for a subscription group, falling back to stale windows", () => {
  const [mixed] = groupSubscriptions([
    { ...source, key: "a", observedAt: now - 5_000 },
    {
      ...source, key: "b", online: false, observedAt: now - 1_000,
      windows: [{ ...source.windows[0], id: "short", minutes: 300 }],
    },
  ], {}, now);
  expect(groupObservedAt(mixed)).toBe(now - 5_000);

  const [staleOnly] = groupSubscriptions([{ ...source, online: false, observedAt: now - 60_000 }], {}, now);
  expect(groupObservedAt(staleOnly)).toBe(now - 60_000);

  const [empty] = groupSubscriptions([{ ...source, windows: [], observedAt: null, problem: "signIn" }], {}, now);
  expect(groupObservedAt(empty)).toBeNull();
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

it("keeps indicator settings out of the live strip and storage until Save", () => {
  const setItem = vi.fn();
  vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem } });
  const manager = new SubscriptionUsageManager({
    getSnapshot: () => ({ connections: [] }),
  } as unknown as RunnerRegistry);
  manager.editDraft({ display: "bars" });
  manager.editDraft({ scope: "active" });
  expect(manager.getSnapshot()).toMatchObject({
    display: "rings", scope: "all", draft: { display: "bars", scope: "active" },
  });
  manager.discardDraft();
  expect(manager.getSnapshot()).toMatchObject({ display: "rings", scope: "all", draft: null });
  manager.editDraft({ display: "hidden" });
  manager.editDraft({ display: "rings" });
  expect(manager.getSnapshot().draft).toBeNull();
  expect(setItem).not.toHaveBeenCalled();

  manager.editDraft({ display: "bars", scope: "active" });
  manager.saveDraft();
  expect(manager.getSnapshot()).toMatchObject({ display: "bars", scope: "active", draft: null });
  expect(setItem).toHaveBeenCalledTimes(1);
  expect(JSON.parse(setItem.mock.calls[0][1])).toEqual({ display: "bars", scope: "active", links: {} });
});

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

it("does not show an extra Claude icon for an unidentified failed lookup on another machine", () => {
  const missing: SubscriptionSource = {
    ...source, provider: "claude", machine: "MMBP", key: "b", identity: null, plan: null,
    problem: "unavailable", observedAt: null, windows: [],
  };
  const available: SubscriptionSource = { ...source, provider: "claude", active: false };
  expect(groupSubscriptions([missing, available], {}, now)).toEqual(groupSubscriptions([available], {}, now));
  expect(groupSubscriptions([missing], {}, now)).toHaveLength(1);
  expect(groupSubscriptions([missing, source], {}, now)).toHaveLength(2);
  expect(groupSubscriptions([{ ...missing, identity: "other" }, available], {}, now)).toHaveLength(2);
  expect(groupSubscriptions([{ ...missing, label: "Work" }, available], {}, now)).toHaveLength(2);
});

it("shows another machine's usage when this one is signed out, and says which machine is", () => {
  const blank = { ...source, provider: "claude", identity: null, plan: null, observedAt: null, windows: [] } as const;
  const signedOut: SubscriptionSource = { ...blank, windows: [], machine: "MiniMax", key: "a", problem: "signIn" };
  const failing: SubscriptionSource = { ...blank, windows: [], machine: "MMBP", key: "b", active: false, problem: "unavailable" };
  const available: SubscriptionSource = { ...source, provider: "claude", machine: "MMBP", key: "b", active: false };

  const [group, ...others] = groupSubscriptions([signedOut, available], {}, now);
  expect(others).toEqual([]);
  expect(group.windows).toMatchObject([{ remainingPercent: 60, stale: false }]);
  expect(group.sources.map((row) => row.machine)).toEqual(["MMBP"]);
  expect(group.signedOut.map((row) => row.machine)).toEqual(["MiniMax"]);

  // Nothing to show anywhere: one icon that explains each machine.
  const none = groupSubscriptions([signedOut, failing, source], {}, now);
  expect(none.map((row) => row.sources.map((item) => [item.provider, item.machine, item.problem]))).toEqual([
    [["codex", "Studio", null]],
    [["claude", "MiniMax", "signIn"], ["claude", "MMBP", "unavailable"]],
  ]);
});
