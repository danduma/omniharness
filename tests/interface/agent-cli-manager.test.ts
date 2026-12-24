import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliStatus } from "@/components/agent-clis/copy";
import { AgentCliManager, agentCliNotices } from "@/interface/home/AgentCliManager";
import type { AgentCliAction, AgentCliInfo, AgentCliResult, AgentCliSnapshot, AgentSignIn } from "@/shared/agent-clis";

const codex: AgentCliInfo = {
  id: "codex", workerType: "codex", terminalCopy: false, installed: true, version: "1.0.0", availableVersion: null,
  canInstall: true, activity: "idle", waitingForIdle: false, lastResult: null,
};
const result = (patch: Partial<AgentCliResult> = {}): AgentCliResult =>
  ({ outcome: "updated", previousVersion: "1.0.0", version: "1.1.0", automatic: true, at: new Date().toISOString(), ...patch });
const snapshot = (patch: Partial<AgentCliInfo> = {}, rest: Partial<AgentCliSnapshot> = {}): AgentCliSnapshot =>
  ({ autoUpdate: true, checking: false, checkedAt: null, uncheckedIds: [], clis: [{ ...codex, ...patch }], signIns: [], ...rest });
const signIn = (patch: Partial<AgentSignIn>): AgentSignIn =>
  ({ workerType: "codex", method: "code", phase: "waiting", url: "https://auth.openai.com/x", userCode: "AAAA-BBBB", acceptsCode: false, ...patch });

function connect(scope = "server-a", manager = new AgentCliManager()) {
  const api = { load: vi.fn(async () => snapshot()), act: vi.fn(async (_action: AgentCliAction) => snapshot()) };
  const onCliChanged = vi.fn();
  const onSignedIn = vi.fn();
  manager.configure({ scope, api, onCliChanged, onSignedIn });
  return { manager, api, onCliChanged, onSignedIn };
}

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
});
afterEach(() => vi.unstubAllGlobals());

describe("what the person is told", () => {
  const notices = (patch: Partial<AgentCliInfo>, rest: Partial<AgentCliSnapshot> = {}, seen = {}) =>
    agentCliNotices({ snapshot: snapshot(patch, rest), seen }).map((notice) => notice.kind);

  it("says nothing when everything is current", () => expect(notices({})).toEqual([]));
  it("offers a version only when it won't install by itself", () => {
    expect(notices({ availableVersion: "1.1.0" })).toEqual([]);
    expect(notices({ availableVersion: "1.1.0" }, { autoUpdate: false })).toEqual(["available"]);
  });
  it("reports an update once, and not when it is old news", () => {
    const lastResult = result();
    expect(notices({ lastResult })).toEqual(["updated"]);
    expect(notices({ lastResult }, {}, { codex: lastResult.at })).toEqual([]);
    expect(notices({ lastResult: result({ at: "2020-01-01T00:00:00.000Z" }) })).toEqual([]);
  });
  it("puts failures first", () => {
    const failed = { ...codex, id: "claude" as const, lastResult: result({ outcome: "failed", failure: "network" }) };
    expect(notices({}, { clis: [{ ...codex, activity: "updating" }, failed] })).toEqual(["failed", "updating"]);
  });
  it("never calls a CLI current when the check didn't get through", () => {
    const unchecked = cliStatus(codex, { unchecked: true, autoUpdate: true }).text;
    expect(unchecked).not.toBe(cliStatus(codex, { unchecked: false, autoUpdate: true }).text);
  });
});

describe("AgentCliManager", () => {
  it("refreshes the models only when a version changes", async () => {
    const { manager, api, onCliChanged } = connect();
    await manager.refresh();
    await manager.refresh();
    expect(onCliChanged).not.toHaveBeenCalled();
    api.load.mockResolvedValueOnce(snapshot({ version: "1.1.0" }));
    await manager.refresh();
    expect(onCliChanged).toHaveBeenCalledOnce();
  });

  it("does not let a slow poll undo a newer answer", async () => {
    const { manager, api } = connect();
    let answer = (_value: AgentCliSnapshot) => {};
    api.load.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const slow = manager.refresh();
    api.act.mockResolvedValueOnce(snapshot({ activity: "updating" }));
    await manager.updateClis(["codex"]);
    answer(snapshot());
    await slow;
    expect(manager.getSnapshot().snapshot?.clis[0].activity).toBe("updating");
  });

  it("drops an answer from a server the person has left", async () => {
    const { manager, api } = connect();
    let answer = (_value: AgentCliSnapshot) => {};
    api.load.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const slow = manager.refresh();
    connect("server-b", manager);
    answer(snapshot());
    await slow;
    expect(manager.getSnapshot().snapshot).toBeNull();
  });

  it("remembers what was seen per server", async () => {
    const { manager, api } = connect();
    api.load.mockResolvedValue(snapshot({ lastResult: result() }));
    await manager.refresh();
    manager.markSeen();
    expect(agentCliNotices(manager.getSnapshot())).toEqual([]);
    const reopened = connect();
    reopened.api.load.mockResolvedValue(api.load.mock.results.length ? await api.load() : snapshot());
    await reopened.manager.refresh();
    expect(agentCliNotices(reopened.manager.getSnapshot())).toEqual([]);
    const other = connect("server-b");
    other.api.load.mockResolvedValue(await api.load());
    await other.manager.refresh();
    expect(agentCliNotices(other.manager.getSnapshot())).toHaveLength(1);
  });

  it("announces a finished sign-in once and cancels one that is closed early", async () => {
    const { manager, api, onSignedIn } = connect();
    api.act.mockResolvedValueOnce(snapshot({}, { signIns: [signIn({})] }));
    await manager.startSignIn("codex", "code");
    api.load.mockResolvedValue(snapshot({}, { signIns: [signIn({ phase: "completed" })] }));
    await manager.refresh();
    await manager.refresh();
    expect(onSignedIn).toHaveBeenCalledExactlyOnceWith("codex");
    manager.closeSignIn();
    expect(api.act).toHaveBeenCalledTimes(1);

    api.act.mockResolvedValueOnce(snapshot({}, { signIns: [signIn({})] }));
    await manager.startSignIn("codex", "code");
    manager.closeSignIn();
    expect(api.act).toHaveBeenLastCalledWith({ action: "sign_in_cancel", workerType: "codex" });
  });

  it("waits for a missing CLI to finish installing", async () => {
    const { manager, api } = connect();
    api.load.mockResolvedValueOnce(snapshot({ installed: false }));
    await manager.refresh();
    api.act.mockResolvedValueOnce(snapshot({ installed: false, activity: "installing" }));
    expect(await manager.ensureInstalled("codex", async () => {})).toBe(true);
    expect(api.act).toHaveBeenCalledWith({ action: "install", id: "codex" });
  });
});
