import { StateManager } from "@/lib/state-manager";
import type { RuntimeAPIs } from "@/runtime-api/types";
import type { AgentCliId, AgentCliInfo, AgentCliAction, AgentCliSnapshot, AgentSignIn, AgentSignInType } from "@/shared/agent-clis";

const SEEN_STORAGE_KEY = "omni.agent-updates.seen";
const BUSY_POLL_MS = 1_500;
const IDLE_POLL_MS = 5 * 60_000;
// Older news isn't news to a browser that opens OmniHarness for the first time.
const NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export type AgentCliState = {
  /** Null until loaded, and for servers too old to manage their CLIs. */
  snapshot: AgentCliSnapshot | null;
  error: unknown;
  /** CLI id → time of the result the person has already seen. */
  seen: Record<string, string>;
  /** The agent whose sign-in window is open. */
  signInType: AgentSignInType | null;
  codeDraft: string;
  copied: "link" | "code" | null;
};

export type AgentCliNotice = { kind: "updating" | "failed" | "available" | "updated"; cli: AgentCliInfo };

type Connection = {
  /** Identifies the server; changing it starts over. */
  scope: string;
  api: RuntimeAPIs["agentClis"];
  /** A CLI appeared or changed version, so the worker and model lists are out of date. */
  onCliChanged: () => void;
  onSignedIn: (workerType: AgentSignInType) => void;
};

function readSeen(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(SEEN_STORAGE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed as Record<string, string> : {};
  } catch {
    // Unreadable or blocked storage only means a notice may show twice.
    return {};
  }
}

const initialState = (): AgentCliState => ({ snapshot: null, error: null, seen: {}, signInType: null, codeDraft: "", copied: null });

export function isBusy(cli: AgentCliInfo) {
  return cli.activity !== "idle";
}

/** What is worth telling the person about, most urgent first. */
export function agentCliNotices({ snapshot, seen }: Pick<AgentCliState, "snapshot" | "seen">, now = Date.now()): AgentCliNotice[] {
  const notices = (snapshot?.clis ?? []).flatMap((cli): AgentCliNotice[] => {
    if (cli.activity === "updating") return [{ kind: "updating", cli }];
    const result = cli.lastResult;
    const news = result && seen[cli.id] !== result.at && now - Date.parse(result.at) < NOTICE_MAX_AGE_MS ? result : null;
    if (news?.outcome === "failed" && cli.installed) return [{ kind: "failed", cli }];
    // With automatic updates on it installs by itself; there is nothing to ask.
    if (cli.availableVersion && !snapshot?.autoUpdate) return [{ kind: "available", cli }];
    return news?.outcome === "updated" ? [{ kind: "updated", cli }] : [];
  });
  const order = { failed: 0, updating: 1, available: 2, updated: 3 };
  return notices.sort((left, right) => order[left.kind] - order[right.kind]);
}

/** Versions, updates and sign-ins of the agent CLIs on the server being viewed. */
export class AgentCliManager extends StateManager<AgentCliState> {
  private connection: Connection | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private generation = 0;
  private sent = 0;
  private applied = 0;

  constructor() {
    super(initialState());
  }

  /** Safe to call while rendering: a new server's state replaces the old one without notifying. */
  configure(connection: Connection) {
    const changed = this.connection?.scope !== connection.scope;
    this.connection = connection;
    if (!changed) return;
    this.generation += 1;
    this.update({ ...initialState(), seen: this.seenForScope() }, false);
  }

  /** Follows the server until the returned function is called. */
  start(): () => void {
    this.polling = true;
    void this.refresh();
    const onVisible = () => { if (document.visibilityState === "visible") void this.refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      this.polling = false;
      document.removeEventListener("visibilitychange", onVisible);
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    };
  }

  refresh() {
    return this.request((api) => api.load());
  }

  check() {
    return this.act({ action: "check" });
  }

  updateClis(ids: AgentCliId[]) {
    return this.act({ action: "update", ids });
  }

  install(id: AgentCliId) {
    return this.act({ action: "install", id });
  }

  /** Installs a CLI if it is missing and waits until it is usable. */
  async ensureInstalled(id: AgentCliId, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<boolean> {
    const generation = this.generation;
    const find = () => this.getSnapshot().snapshot?.clis.find((cli) => cli.id === id);
    if (find()?.installed) return true;
    if (!await this.install(id)) return false;
    while (generation === this.generation && find() && isBusy(find()!)) {
      await wait(BUSY_POLL_MS);
      await this.refresh();
    }
    return generation === this.generation && Boolean(find()?.installed);
  }

  markSeen() {
    const current = this.getSnapshot();
    const seen = { ...current.seen };
    for (const cli of current.snapshot?.clis ?? []) {
      if (cli.lastResult) seen[cli.id] = cli.lastResult.at;
    }
    if (Object.entries(seen).every(([id, at]) => current.seen[id] === at)) return;
    this.setKey("seen", seen);
    try {
      const scoped = Object.fromEntries(Object.entries(seen).map(([id, at]) => [`${this.connection?.scope}:${id}`, at]));
      globalThis.localStorage?.setItem(SEEN_STORAGE_KEY, JSON.stringify({ ...readSeen(), ...scoped }));
    } catch {
      // Blocked storage only means a notice may show again after a reload.
    }
  }

  startSignIn(workerType: AgentSignInType, method: "browser" | "code") {
    this.patch({ signInType: workerType, codeDraft: "", copied: null, error: null });
    return this.act({ action: "sign_in", workerType, method });
  }

  signIn(): AgentSignIn | null {
    const { snapshot, signInType } = this.getSnapshot();
    return snapshot?.signIns.find((entry) => entry.workerType === signInType) ?? null;
  }

  setCodeDraft(codeDraft: string) {
    this.setKey("codeDraft", codeDraft);
  }

  async submitCode() {
    const { signInType, codeDraft } = this.getSnapshot();
    if (!signInType || !codeDraft.trim()) return;
    if (await this.act({ action: "sign_in_code", workerType: signInType, code: codeDraft.trim() })) this.setCodeDraft("");
  }

  async copy(what: "link" | "code", write: (text: string) => Promise<void>) {
    const text = what === "link" ? this.signIn()?.url : this.signIn()?.userCode;
    if (!text) return;
    try {
      await write(text);
      this.setKey("copied", what);
    } catch (error) {
      this.setKey("error", error);
    }
  }

  /** Closing the window ends a sign-in that is still waiting. */
  closeSignIn() {
    const signIn = this.signIn();
    const running = signIn && !["completed", "failed", "cancelled"].includes(signIn.phase);
    this.patch({ signInType: null, codeDraft: "", copied: null, error: null });
    if (running) void this.act({ action: "sign_in_cancel", workerType: signIn.workerType });
  }

  private act(action: AgentCliAction) {
    return this.request((api) => api.act(action));
  }

  private async request(run: (api: Connection["api"]) => Promise<AgentCliSnapshot>): Promise<boolean> {
    const { connection } = this;
    if (!connection) return false;
    const generation = this.generation;
    const order = ++this.sent;
    try {
      const snapshot = await run(connection.api);
      if (generation !== this.generation) return false;
      // A slow poll must not undo what a later action already showed.
      if (order > this.applied) {
        this.applied = order;
        this.apply(snapshot);
      }
      return true;
    } catch (error) {
      if (generation === this.generation) this.setKey("error", error);
      return false;
    } finally {
      if (generation === this.generation) this.schedule();
    }
  }

  private apply(snapshot: AgentCliSnapshot) {
    const previous = this.getSnapshot().snapshot;
    this.patch({ snapshot, error: null });
    if (!previous) return;
    const versions = (value: AgentCliSnapshot) => value.clis.map((cli) => `${cli.id}:${cli.installed}:${cli.version}`).join();
    if (versions(previous) !== versions(snapshot)) this.connection?.onCliChanged();
    for (const signIn of snapshot.signIns) {
      const before = previous.signIns.find((entry) => entry.workerType === signIn.workerType);
      if (signIn.phase === "completed" && before && before.phase !== "completed") this.connection?.onSignedIn(signIn.workerType);
    }
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.polling) return;
    const { snapshot } = this.getSnapshot();
    const busy = snapshot && (snapshot.checking || snapshot.clis.some(isBusy)
      || snapshot.signIns.some((signIn) => ["installing", "starting", "waiting"].includes(signIn.phase)));
    this.timer = setTimeout(() => void this.refresh(), busy ? BUSY_POLL_MS : IDLE_POLL_MS);
  }

  private seenForScope() {
    const prefix = `${this.connection?.scope}:`;
    return Object.fromEntries(Object.entries(readSeen()).flatMap(([key, at]) => key.startsWith(prefix) ? [[key.slice(prefix.length), at]] : []));
  }
}

export const agentCliManager = new AgentCliManager();
