import { getBrowserLocalStorage, safeSetBrowserStorageItem } from "@/lib/browser-storage";
import { StateManager } from "@/lib/state-manager";
import { subscriptionInterval, type SubscriptionReading, type QuotaWindow } from "@/shared/subscription-usage";
import type { RunnerRegistry } from "./RunnerRegistry";
import type { RunnerConnectionSnapshot } from "./RunnerConnection";

type Preferences = {
  display: "rings" | "bars" | "hidden";
  scope: "all" | "active";
  links: Record<string, string>;
};
const storageKey = "omni.subscription.preferences.v1";

function loadPreferences(): Preferences {
  const defaults: Preferences = { display: "rings", scope: "all", links: {} };
  try {
    const saved = JSON.parse(getBrowserLocalStorage()?.getItem(storageKey) ?? "{}");
    return {
      display: saved.display === "bars" || saved.display === "hidden" ? saved.display : "rings",
      scope: saved.scope === "active" ? "active" : "all",
      links: saved.links && typeof saved.links === "object" ? saved.links : {},
    };
  } catch {
    return defaults;
  }
}

export type SubscriptionSource = SubscriptionReading & {
  key: string;
  machine: string;
  active: boolean;
  online: boolean;
  failed: boolean;
};

export type SubscriptionGroup = {
  key: string;
  sources: SubscriptionSource[];
  windows: (QuotaWindow & { stale: boolean; observedAt: number })[];
  /** Machines that cannot use this provider until someone signs in there. */
  signedOut: SubscriptionSource[];
};

export function groupSubscriptions(sources: SubscriptionSource[], links: Preferences["links"], now: number) {
  const groups = new Map<string, SubscriptionGroup>();
  const ordered = [...sources].sort((a, b) => Number(b.active) - Number(a.active));
  const blanks: SubscriptionSource[] = [];
  for (const source of ordered) {
    if (!source.identity && !source.label && !source.windows.length && !links[source.key]) {
      blanks.push(source);
      continue;
    }
    // An explicit link applies only while a provider cannot attest identity.
    const key = JSON.stringify([source.provider, source.identity ?? links[source.key] ?? source.key]);
    const group: SubscriptionGroup = groups.get(key) ?? { key, sources: [], windows: [], signedOut: [] };
    group.sources.push(source);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const windows = new Map<string, SubscriptionGroup["windows"][number]>();
    for (const source of group.sources) {
      if (!source.observedAt) continue;
      for (const window of source.windows) {
        const stale = !source.online || source.failed || !!source.problem || now - source.observedAt > subscriptionInterval * 2
          || (window.resetsAt !== null && window.resetsAt <= now);
        const previous = windows.get(window.id);
        if (!previous || (previous.stale && !stale) || (previous.stale === stale && previous.observedAt < source.observedAt)) {
          windows.set(window.id, { ...window, observedAt: source.observedAt, stale });
        }
      }
    }
    group.windows = [...windows.values()];
  }
  // Without a reading there is no telling whose subscription a machine would
  // use, so it never gets an icon next to one that has usage to show.
  const result = [...groups.values()];
  for (const provider of new Set(blanks.map((source) => source.provider))) {
    const unread = blanks.filter((source) => source.provider === provider);
    const available = result.filter((group) => group.sources[0].provider === provider && group.windows.length);
    for (const group of available) group.signedOut = unread.filter((source) => source.problem === "signIn");
    if (!available.length) result.push({ key: JSON.stringify([provider]), sources: unread, windows: [], signedOut: [] });
  }
  return result;
}

type IndicatorPreferences = Pick<Preferences, "display" | "scope">;
type State = Preferences & {
  draft: IndicatorPreferences | null;
  groups: SubscriptionGroup[];
  busy: boolean;
  failed: boolean;
  now: number;
};
type Machine = {
  instance: string;
  version: string;
  readings: SubscriptionReading[];
  failed: boolean;
  request?: AbortController;
  due: number;
};

function accountVersion(connection: RunnerConnectionSnapshot) {
  const accounts = connection.snapshot?.accounts;
  return Array.isArray(accounts) ? JSON.stringify(accounts.map((a) => [a.id, a.enabled, a.updatedAt, a.status])) : "";
}

export class SubscriptionUsageManager extends StateManager<State> {
  private machines = new Map<string, Machine>();
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private signature = "";

  constructor(private registry: RunnerRegistry) {
    super({ ...loadPreferences(), draft: null, groups: [], busy: false, failed: false, now: Date.now() });
  }

  start() {
    this.unsubscribe = this.registry.subscribe(this.onRegistry);
    this.timer = setInterval(this.tick, 30_000);
    document.addEventListener("visibilitychange", this.tick);
    this.tick();
  }

  stop() {
    this.unsubscribe?.();
    clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.tick);
    for (const machine of this.machines.values()) machine.request?.abort();
    this.machines.clear();
    this.signature = "";
  }

  editDraft(change: Partial<IndicatorPreferences>) {
    const { display, scope, draft } = this.getSnapshot();
    const next = { ...(draft ?? { display, scope }), ...change };
    this.setKey("draft", next.display === display && next.scope === scope ? null : next);
  }

  discardDraft() {
    this.setKey("draft", null);
  }

  saveDraft() {
    const { draft } = this.getSnapshot();
    if (!draft) return;
    this.setKey("draft", null, false);
    this.configure(draft);
  }

  configure(change: Partial<Preferences>) {
    const { display, scope, links } = this.patch(change, false);
    safeSetBrowserStorageItem(getBrowserLocalStorage(), storageKey, JSON.stringify({ display, scope, links }));
    this.tick();
  }

  link(group: SubscriptionGroup, target?: SubscriptionGroup) {
    const links = { ...this.getSnapshot().links };
    for (const source of group.sources) {
      if (target) links[source.key] = links[target.sources[0].key] ?? target.sources[0].key;
      else delete links[source.key];
    }
    this.configure({ links });
  }

  refresh = () => this.updateMachines(true);
  private tick = () => this.updateMachines(false);
  private onRegistry = () => {
    const { connections, activeRunnerId } = this.registry.getSnapshot();
    const signature = JSON.stringify([activeRunnerId, ...connections.map((c) =>
      [c.profileId, c.runnerInstanceId, c.runnerName, c.status, accountVersion(c)])]);
    if (signature === this.signature) return;
    this.signature = signature;
    this.tick();
  };

  private updateMachines(force: boolean) {
    const { connections, activeRunnerId } = this.registry.getSnapshot();
    const { scope, display } = this.getSnapshot();
    const keep = new Set<string>();
    for (const connection of connections) {
      const { profileId, runnerInstanceId, status, bootstrap } = connection;
      const session = bootstrap?.initialQueries?.session;
      if (!runnerInstanceId || ["identity-mismatch", "needs-reauth", "tls-untrusted", "incompatible"].includes(status)
        || (session?.enabled && !session.authenticated)) continue;
      if (status === "online" && !bootstrap?.runner.capabilities?.includes("subscription_usage")) continue;
      keep.add(profileId);
      let machine = this.machines.get(profileId);
      const version = accountVersion(connection);
      if (!machine || machine.instance !== runnerInstanceId || (status === "online" && version !== machine.version)) {
        machine?.request?.abort();
        machine = { instance: runnerInstanceId, version, readings: [], failed: false, due: 0 };
        this.machines.set(profileId, machine);
      }
      if (status !== "online" || display === "hidden" || (scope === "active" && profileId !== activeRunnerId)) {
        machine.request?.abort();
        machine.request = undefined;
        machine.due = 0;
      } else if (!document.hidden && !machine.request && (force || machine.due <= Date.now())) {
        void this.read(profileId, machine, force);
      }
    }
    for (const [profileId, machine] of this.machines) {
      if (!keep.has(profileId)) {
        machine.request?.abort();
        this.machines.delete(profileId);
      }
    }
    this.publish();
  }

  private async read(profileId: string, machine: Machine, force: boolean) {
    const api = this.registry.getConnection(profileId)?.getRuntimeAPIs();
    if (!api) return;
    const controller = new AbortController();
    machine.request = controller;
    const timeout = setTimeout(() => controller.abort(), 32_000);
    try {
      const result = await api.accounts.subscriptions(force, { signal: controller.signal });
      if (controller.signal.aborted || machine.request !== controller) return;
      if (result.runnerInstanceId !== machine.instance || !Array.isArray(result.readings)) throw new Error();
      machine.readings = result.readings;
      machine.failed = false;
    } catch {
      if (machine.request === controller) machine.failed = true;
    } finally {
      clearTimeout(timeout);
      if (machine.request === controller && this.machines.get(profileId) === machine) {
        machine.request = undefined;
        const now = Date.now();
        machine.due = now + (machine.failed ? 60_000 : subscriptionInterval);
        for (const reading of machine.readings) {
          for (const window of reading.windows) {
            if (window.resetsAt && window.resetsAt > now) machine.due = Math.min(machine.due, window.resetsAt);
          }
        }
        this.publish();
      }
    }
  }

  private publish() {
    const { scope, links } = this.getSnapshot();
    const { activeRunnerId, connections } = this.registry.getSnapshot();
    const sources = new Map<string, SubscriptionSource>();
    let busy = false;
    let failed = false;
    for (const connection of connections) {
      const active = connection.profileId === activeRunnerId;
      if (!active && scope === "active") continue;
      const machine = this.machines.get(connection.profileId);
      if (!machine) continue;
      busy ||= !!machine.request;
      failed ||= machine.failed;
      for (const reading of machine.readings) {
        const key = JSON.stringify([machine.instance, reading.provider, reading.accountId]);
        const previous = sources.get(key);
        const online = connection.status === "online";
        if (previous && (previous.online && !online || previous.online === online && !active)) continue;
        sources.set(key, {
          ...reading, key, active: active || !!previous?.active, online, failed: machine.failed,
          machine: connection.runnerName,
        });
      }
    }
    const now = Date.now();
    this.patch({ groups: groupSubscriptions([...sources.values()], links, now), busy, failed, now });
  }
}
