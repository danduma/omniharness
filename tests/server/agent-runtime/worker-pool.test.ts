import { EventEmitter } from "events";
import { describe, expect, it, vi } from "vitest";
import { computeEnvFingerprint, computeWorkerPoolKey, WorkerPool, type WorkerPoolMember } from "@/server/agent-runtime/worker-pool";

type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: string | null;
  kill: ReturnType<typeof vi.fn>;
  simulateExit: (code?: number | null, signal?: string | null) => void;
};

function fakeChild(pid = Math.floor(Math.random() * 100000)): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.kill = vi.fn((signal?: string) => {
    if (emitter.exitCode === null && emitter.signalCode === null) {
      emitter.signalCode = signal ?? "SIGTERM";
      queueMicrotask(() => emitter.emit("exit", null, emitter.signalCode));
    }
    return true;
  });
  emitter.simulateExit = (code = 0, signal = null) => {
    emitter.exitCode = code;
    emitter.signalCode = signal;
    emitter.emit("exit", code, signal);
  };
  return emitter;
}

function makeMember(key: string, opts: { warmedAt?: number; child?: FakeChild; accountId?: string | null } = {}): WorkerPoolMember {
  return {
    key,
    type: "gemini",
    cwd: "/tmp",
    accountId: opts.accountId ?? null,
    recordRef: {},
    client: {} as WorkerPoolMember["client"],
    stderrBuffer: [],
    child: (opts.child ?? fakeChild()) as unknown as WorkerPoolMember["child"],
    connection: {} as WorkerPoolMember["connection"],
    init: null,
    session: null,
    sessionId: `s-${key}-${opts.warmedAt ?? Date.now()}`,
    protocolVersion: 1,
    peerToken: null,
    warmedAt: opts.warmedAt ?? Date.now(),
  };
}

describe("computeEnvFingerprint", () => {
  it("does not hand a prewarmed agent to a launch with prompt suggestions switched the other way", () => {
    expect(computeEnvFingerprint({ PROMPT_SUGGESTIONS: "false" })).not.toBe(computeEnvFingerprint({ PROMPT_SUGGESTIONS: "true" }));
  });

  it("separates prewarmed workers by account-specific CLI homes", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: "/usr/bin",
      HOME: "/Users/tester",
      CODEX_HOME: "/Users/tester/.omniharness/accounts/codex/work",
      CODEX_SQLITE_HOME: "/Users/tester/.omniharness/accounts/codex/work-sqlite",
      CLAUDE_CONFIG_DIR: "/Users/tester/.omniharness/accounts/claude/work",
      GEMINI_CLI_HOME: "/Users/tester/.omniharness/accounts/gemini/work",
      OPENCODE_CONFIG_DIR: "/Users/tester/.omniharness/accounts/opencode/work/config",
      XDG_DATA_HOME: "/Users/tester/.omniharness/accounts/opencode/work/data",
      XDG_STATE_HOME: "/Users/tester/.omniharness/accounts/opencode/work/state",
      XDG_CACHE_HOME: "/Users/tester/.omniharness/accounts/opencode/work/cache",
    };

    expect(computeEnvFingerprint(baseEnv)).not.toBe(computeEnvFingerprint({
      ...baseEnv,
      CODEX_HOME: "/Users/tester/.omniharness/accounts/codex/personal",
    }));
    expect(computeEnvFingerprint(baseEnv)).not.toBe(computeEnvFingerprint({
      ...baseEnv,
      CLAUDE_CONFIG_DIR: "/Users/tester/.omniharness/accounts/claude/personal",
    }));
    expect(computeEnvFingerprint(baseEnv)).not.toBe(computeEnvFingerprint({
      ...baseEnv,
      GEMINI_CLI_HOME: "/Users/tester/.omniharness/accounts/gemini/personal",
    }));
    expect(computeEnvFingerprint(baseEnv)).not.toBe(computeEnvFingerprint({
      ...baseEnv,
      XDG_DATA_HOME: "/Users/tester/.omniharness/accounts/opencode/personal/data",
    }));
  });

  it("keeps otherwise identical prewarms separate by account id", () => {
    const common = {
      type: "claude",
      cwd: "/tmp/project",
      model: null,
      mode: null,
      mcpServers: [],
      skillRoots: [],
      envFingerprint: "same-env",
    };
    expect(computeWorkerPoolKey({ ...common, accountId: "account-a" }))
      .not.toBe(computeWorkerPoolKey({ ...common, accountId: "account-b" }));
  });
});

describe("WorkerPool atomic warm reservation", () => {
  it("tryBeginWarm returns true once per slot and false thereafter under maxPerKey=1", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(1);
    expect(pool.tryBeginWarm("k1")).toBe(true);
    // Second concurrent call must NOT pass even though no member has been added yet.
    expect(pool.tryBeginWarm("k1")).toBe(false);
    pool.endInFlight("k1");
    expect(pool.tryBeginWarm("k1")).toBe(true);
  });

  it("tryBeginWarm respects the global maxTotal across keys", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(2);
    pool.setMaxTotal(2);
    expect(pool.tryBeginWarm("k1")).toBe(true);
    expect(pool.tryBeginWarm("k2")).toBe(true);
    // Third reservation across any key exceeds the global cap.
    expect(pool.tryBeginWarm("k3")).toBe(false);
    pool.endInFlight("k1");
    expect(pool.tryBeginWarm("k3")).toBe(true);
  });
});

describe("WorkerPool global cap + LRU eviction", () => {
  it("does not evict when the caller's own in-flight reservation still occupies a slot", () => {
    // Reproduces the live-run bug where the eviction loop in add() included
    // the caller's still-open inFlight counter and unnecessarily killed an
    // existing member to make room for a slot that was already reserved.
    const pool = new WorkerPool();
    pool.setMaxPerKey(5);
    pool.setMaxTotal(4);

    const existingChild = fakeChild();
    pool.add(makeMember("k-existing", { warmedAt: 1_000, child: existingChild }));

    // Simulate three concurrent warm reservations (matching the live repro
    // where six requests arrived and three passed tryBeginWarm).
    expect(pool.tryBeginWarm("k-a")).toBe(true);
    expect(pool.tryBeginWarm("k-b")).toBe(true);
    expect(pool.tryBeginWarm("k-c")).toBe(true);

    // Now the first concurrent caller resolves and adds its member. The
    // existing prewarm must NOT be evicted: pool is countAll=1, inFlight=3,
    // maxTotal=4, the slot for this caller is already accounted for.
    const aChild = fakeChild();
    pool.add(makeMember("k-a", { warmedAt: 2_000, child: aChild }));

    expect(existingChild.kill).not.toHaveBeenCalled();
    expect(pool.countAll()).toBe(2);
  });

  it("add() evicts the oldest member when maxTotal would be exceeded", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(5);
    pool.setMaxTotal(2);

    const oldChild = fakeChild();
    const midChild = fakeChild();
    const newChild = fakeChild();

    const oldMember = makeMember("k-old", { warmedAt: 1_000, child: oldChild });
    const midMember = makeMember("k-mid", { warmedAt: 2_000, child: midChild });
    const newMember = makeMember("k-new", { warmedAt: 3_000, child: newChild });

    pool.add(oldMember);
    pool.add(midMember);
    expect(pool.countAll()).toBe(2);

    pool.add(newMember);

    // Oldest evicted; new member admitted.
    expect(pool.countAll()).toBe(2);
    expect(oldChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(midChild.kill).not.toHaveBeenCalled();
    expect(newChild.kill).not.toHaveBeenCalled();
  });
});

describe("WorkerPool periodic sweep", () => {
  it("sweepExpired disposes members past maxAgeMs even when never checked out", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(5);

    const oldChild = fakeChild();
    const youngChild = fakeChild();
    const oldMember = makeMember("k-old", { warmedAt: Date.now() - 60_000, child: oldChild });
    const youngMember = makeMember("k-young", { warmedAt: Date.now(), child: youngChild });

    pool.add(oldMember);
    pool.add(youngMember);
    expect(pool.countAll()).toBe(2);

    const evicted = pool.sweepExpired(30_000);
    expect(evicted).toBe(1);
    expect(oldChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(youngChild.kill).not.toHaveBeenCalled();
    expect(pool.countAll()).toBe(1);
  });

  it("sweepExpired also evicts already-exited members", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(5);
    const child = fakeChild();
    const member = makeMember("k", { child });
    pool.add(member);
    expect(pool.countAll()).toBe(1);

    // Mark exited without firing the "exit" event so the add()-registered
    // handler doesn't remove the member. sweepExpired must still notice that
    // it is dead and dispose it, independent of age.
    child.exitCode = 1;
    const evicted = pool.sweepExpired(Number.MAX_SAFE_INTEGER);
    expect(evicted).toBe(1);
    expect(pool.countAll()).toBe(0);
  });
});

describe("WorkerPool account fencing", () => {
  it("reports when a fenced account refuses ownership of a warmed member", () => {
    const pool = new WorkerPool();
    const child = fakeChild();
    pool.quiesceAccount("account-a");

    expect(pool.add(makeMember("a", { accountId: "account-a", child }))).toBe(false);
    expect(pool.countAll()).toBe(0);
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("atomically fences new warm reservations and evicts only that account's prewarms", () => {
    const pool = new WorkerPool();
    pool.setMaxPerKey(5);
    const accountAChild = fakeChild();
    const accountBChild = fakeChild();
    pool.add(makeMember("a", { accountId: "account-a", child: accountAChild }));
    pool.add(makeMember("b", { accountId: "account-b", child: accountBChild }));
    expect(pool.tryBeginWarm("a-starting", "account-a")).toBe(true);

    const result = pool.quiesceAccount("account-a");

    expect(result).toEqual({ prewarmedEvicted: 1, startingCount: 1 });
    expect(accountAChild.kill).toHaveBeenCalledWith("SIGTERM");
    expect(accountBChild.kill).not.toHaveBeenCalled();
    expect(pool.tryBeginWarm("a-next", "account-a")).toBe(false);
    expect(pool.checkout("a")).toBeNull();
  });

  it("allows the account again only after an explicit resume", () => {
    const pool = new WorkerPool();
    pool.quiesceAccount("account-a");
    expect(pool.isAccountFenced("account-a")).toBe(true);
    expect(pool.tryBeginWarm("a", "account-a")).toBe(false);

    pool.resumeAccount("account-a");

    expect(pool.isAccountFenced("account-a")).toBe(false);
    expect(pool.tryBeginWarm("a", "account-a")).toBe(true);
  });
});
