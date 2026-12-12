import { emitNamedEvent } from "@/server/events/named-events";
import type { accounts } from "@/server/db/schema";
import { subscriptionInterval, subscriptionProviders, type SubscriptionReading } from "@/shared/subscription-usage";
import { AntigravityDesktopRequired, collectSubscription, SubscriptionSignInRequired, type SubscriptionAccount } from "./collect";

type Account = typeof accounts.$inferSelect;
type Entry = {
  checkedAt: number;
  reading?: SubscriptionReading;
  pending?: Promise<SubscriptionReading>;
};

export function subscriptionAccounts(rows: Account[]) {
  const sources = new Map<string, SubscriptionAccount>();
  const local = new Set<string>();
  for (const row of rows) {
    const provider = subscriptionProviders.find((item) => item === row.cliType);
    if (!provider || !row.enabled || row.type === "api" || row.lifecycleOperationId) continue;
    const isolated = row.authMode === "isolated_cli_home";
    if (!isolated && row.authMode !== "local_session") continue;
    if (isolated && provider === "antigravity") continue;
    if (!isolated && local.has(provider)) continue;
    if (!isolated) local.add(provider);
    const key = JSON.stringify([provider, row.id, row.authMode, row.createdAt.getTime(), row.updatedAt?.getTime()]);
    sources.set(key, { provider, id: row.id, label: isolated ? row.label : null, isolated });
  }
  return sources;
}

// Snapshots here are display-only. The account allocator reads its own
// accounting tables and must never act on an advisory usage probe.
export class SubscriptionService {
  private entries = new Map<string, Entry>();
  constructor(private readonly collect = collectSubscription) {}

  async read(rows: Account[], force: boolean) {
    const sources = subscriptionAccounts(rows);
    for (const key of this.entries.keys()) {
      if (!sources.has(key)) this.entries.delete(key);
    }
    const reads = Array.from(sources, ([key, source]) => {
      const entry = this.entries.get(key) ?? { checkedAt: 0 };
      this.entries.set(key, entry);
      if (entry.pending) return entry.pending;
      const elapsed = Date.now() - entry.checkedAt;
      const reset = entry.reading?.windows.some((window) =>
        window.resetsAt && window.resetsAt > entry.checkedAt && window.resetsAt <= Date.now());
      if (entry.reading && elapsed < (force || reset ? 10_000 : subscriptionInterval)) return entry.reading;
      entry.pending = this.probe(source, entry.reading).then((reading) => {
        entry.checkedAt = Date.now();
        entry.reading = reading;
        return reading;
      }).finally(() => { entry.pending = undefined; });
      return entry.pending;
    });
    return Promise.all(reads);
  }

  private async probe(source: SubscriptionAccount, last?: SubscriptionReading): Promise<SubscriptionReading> {
    const { provider, id: accountId, label } = source;
    const subject = { accountId, workerType: provider };
    emitNamedEvent({ kind: "subscription.probe_started", ...subject });
    try {
      const { identity, plan, windows } = await this.collect(source);
      if (!windows.length) throw new Error("No recognized quota windows");
      emitNamedEvent({ kind: "subscription.probe_finished", ...subject, status: "available" });
      return { provider, accountId, label, identity, plan, windows, observedAt: Date.now(), problem: null };
    } catch (error) {
      // A child-process error may contain complete provider output. Never
      // forward its message, cause or environment to events or the interface.
      const problem = error instanceof SubscriptionSignInRequired ? "signIn"
        : error instanceof AntigravityDesktopRequired ? "openAntigravity" : "unavailable";
      emitNamedEvent({ kind: "subscription.probe_finished", ...subject, status: problem });
      emitNamedEvent({
        kind: "error.surfaced", code: "subscription.probe_failed", surface: "log",
        accountId, message: "Subscription usage could not be refreshed.",
      });
      if (last && problem !== "signIn") return { ...last, problem };
      return { provider, accountId, label, identity: null, plan: null, windows: [], observedAt: null, problem };
    }
  }
}

export const subscriptions = new SubscriptionService();
