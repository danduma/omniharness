import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  RunnerConnection,
  BoundedRunnerPreviewCache,
  calculateRunnerReconnectDelay,
  type RunnerConnectionRuntime,
  type RunnerStreamHandlers,
} from "@/interface/runners/RunnerConnection";
import type { RunnerIdentityLearningResult } from "@/interface/runners/RunnerProfile";
import type { RunnerProfile } from "@/interface/runners/RunnerProfile";
import type { RuntimeAPIs } from "@/runtime-api/types";

function profile(overrides: Partial<RunnerProfile> = {}): RunnerProfile {
  return {
    id: "profile-1",
    runnerInstanceId: "runner-1",
    label: "Runner",
    baseUrl: "https://runner.example",
    savedPassword: null,
    authTransport: "bearer",
    credentialRef: "credential-1",
    schemaVersion: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
    lastConnectedAt: null,
    isSameOrigin: false,
    ...overrides,
  };
}

function bootstrap(overrides: Record<string, unknown> = {}) {
  return {
    runner: {
      runnerInstanceId: "runner-1",
      name: "Runner",
      version: "0.1.0",
      apiRevision: { minimum: 1, current: 1 },
      capabilities: [],
      bridgeState: "ready",
      readinessState: "ready",
      streamEpoch: "epoch",
    },
    initialEventState: { runs: [{ id: "run-1" }] },
    initialLastEventId: "epoch:1",
    ...overrides,
  };
}

function runtime(options: {
  bootstrap?: () => Promise<unknown>;
  apis?: RuntimeAPIs;
  onOpen?: (handlers: {
    onOpen?(): void;
    onEvent?(event: unknown): void;
    onError?(error: { code: string; message: string }): void;
  }) => void;
} = {}) {
  const closeMain = vi.fn();
  const closeTerminal = vi.fn();
  const api: RunnerConnectionRuntime = {
    ...(options.apis ? { apis: options.apis } : {}),
    bootstrap: {
      load: options.bootstrap ?? (async () => bootstrap()),
    },
    events: {
      snapshot: async () => ({ data: { runs: [{ id: "run-1" }] }, lastEventId: "epoch:2" }),
      open(_input, handlers) {
        options.onOpen?.(handlers);
        return { close: closeMain };
      },
    },
    terminals: {
      openStream() {
        return { close: closeTerminal };
      },
    },
  };
  return { api, closeMain, closeTerminal };
}

function persistence(initial = profile()) {
  let current = initial;
  let scoped = {
    preferences: {},
    drafts: {},
    cursors: {},
  } as {
    preferences: Record<string, unknown>;
    drafts: Record<string, string>;
    cursors: Record<string, string>;
  };
  const learnIdentity = vi.fn(async (
    _id: string,
    identity: string,
  ): Promise<RunnerIdentityLearningResult> => {
    current = { ...current, runnerInstanceId: identity };
    return { status: "accepted", profileId: current.id };
  });
  return {
    setProfile(next: RunnerProfile) { current = next; },
    getProfile: () => current,
    scopeKey: () => current.runnerInstanceId ?? current.id,
    getScopedState: () => scoped,
    updateScopedState: vi.fn(async (_id: string, patch: Partial<typeof scoped>) => {
      scoped = {
        preferences: { ...scoped.preferences, ...patch.preferences },
        drafts: { ...scoped.drafts, ...patch.drafts },
        cursors: { ...scoped.cursors, ...patch.cursors },
      };
    }),
    learnIdentity,
  };
}

describe("RunnerConnection", () => {
  it("rebuilds the runtime with the identity its credential was re-bound to", async () => {
    const runtimeFactory = vi.fn(async (_profile: RunnerProfile) => runtime().api);
    const initial = { ...profile(), runnerInstanceId: null, credentialRef: "credential" };
    const store = persistence();
    store.setProfile(initial);
    const connection = new RunnerConnection({ profile: initial, runtimeFactory, persistence: store });
    await connection.start();
    expect(runtimeFactory.mock.calls.map(([item]) => item.runnerInstanceId)).toEqual([null, "runner-1"]);
    connection.stop();
  });

  it("opens a pinned session with the latest background catalog before the selected-run poll returns", async () => {
    let stream!: RunnerStreamHandlers;
    const transport = runtime({
      bootstrap: async () => bootstrap({
        id: "original",
        initialEventState: { runs: [{ id: "resolved", status: "awaiting_user" }] },
      }),
      onOpen: (handlers) => { stream = handlers; },
    });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
    });
    await connection.start();
    const latest = {
      snapshotScope: { catalog: { complete: true } },
      runs: [
        { id: "resolved", status: "done" },
        { id: "new-pin", status: "done" },
        { id: "waiting", status: "awaiting_user" },
      ],
      readMarkers: { resolved: "2026-01-01T10:00:00.000Z" },
    };
    stream.onEvent!({ kind: "update", lastEventId: "epoch:8", payload: latest });
    await vi.waitFor(() => expect(connection.getSnapshot().snapshot).toBe(latest));
    stream.onEvent!({ kind: "worker.entry_appended", lastEventId: "epoch:9" });
    connection.setActive(true);
    const firstMount = connection.getSnapshot().bootstrap;
    expect(firstMount?.initialEventState).toBe(latest);
    expect(firstMount?.initialLastEventId).toBe("epoch:8");

    // A background frame must not restart the mounted session's own stream.
    const next = { ...latest, runs: latest.runs.slice(1) };
    stream.onEvent!({ kind: "update", lastEventId: "epoch:10", payload: next });
    await vi.waitFor(() => expect(connection.getSnapshot().snapshot).toBe(next));
    connection.setActive(true);
    expect(connection.getSnapshot().bootstrap).toBe(firstMount);
    connection.setActive(false);
    connection.setActive(true);
    expect(connection.getSnapshot().bootstrap?.initialEventState).toBe(next);
    expect(connection.getSnapshot().bootstrap?.initialLastEventId).toBe("epoch:10");
    connection.stop();
  });

  function settingsConnection(settings: { load: () => Promise<unknown>; save: (input: unknown) => Promise<unknown> }) {
    const transport = runtime({
      apis: { settings } as unknown as RuntimeAPIs,
      bootstrap: async () => bootstrap({
        id: "original",
        initialQueries: { session: null, settings: { values: { PROJECTS: '["/a"]', THEME: "dark" }, secrets: {} } },
      }),
    });
    return new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
    });
  }

  it("keeps a project added after connecting when the user switches away and back", async () => {
    const connection = settingsConnection({ load: vi.fn(), save: async () => ({ ok: true }) });
    await connection.start();
    connection.setActive(true);
    await connection.getRuntimeAPIs()!.settings.save({ PROJECTS: '["/a","/b"]', OPENAI_API_KEY: "secret" });
    connection.setActive(false);
    connection.setActive(true);

    expect(connection.getSnapshot().bootstrap?.initialQueries.settings?.values).toEqual({
      PROJECTS: '["/a","/b"]',
      THEME: "dark",
    });
    connection.stop();
  });

  it("does not remember a project list the server failed to save", async () => {
    const connection = settingsConnection({ load: vi.fn(), save: async () => { throw new Error("offline"); } });
    await connection.start();
    await expect(connection.getRuntimeAPIs()!.settings.save({ PROJECTS: '["/a","/b"]' })).rejects.toThrow("offline");
    expect(connection.getSnapshot().bootstrap?.initialQueries.settings?.values.PROJECTS).toBe('["/a"]');
    connection.stop();
  });

  it("remembers reloaded settings, and never returns ones read before an overlapping save", async () => {
    let stored = '["/a"]';
    let releaseFirstLoad!: () => void;
    const firstLoad = new Promise<void>((resolve) => { releaseFirstLoad = resolve; });
    const load = vi.fn(async () => {
      const values = { PROJECTS: stored };
      if (load.mock.calls.length === 1) await firstLoad;
      return { values, secrets: {} };
    });
    const connection = settingsConnection({
      load,
      save: async (input) => { stored = (input as { PROJECTS: string }).PROJECTS; },
    });
    await connection.start();
    const settings = connection.getRuntimeAPIs()!.settings;
    const loading = settings.load();
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    await settings.save({ PROJECTS: '["/a","/b"]' });
    releaseFirstLoad();

    expect(await loading).toMatchObject({ values: { PROJECTS: '["/a","/b"]' } });
    expect(connection.getSnapshot().bootstrap?.initialQueries.settings?.values.PROJECTS).toBe('["/a","/b"]');
    connection.stop();
  });

  it("connects, owns one main stream, and detaches only terminal streams when inactive", async () => {
    const transport = runtime({
      onOpen: (handlers) => handlers.onOpen?.(),
    });
    const saved = persistence();
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: saved,
    });

    await connection.start();
    expect(connection.getSnapshot()).toEqual(expect.objectContaining({
      status: "online",
      runnerInstanceId: "runner-1",
    }));
    connection.setActive(true);
    connection.openTerminalStream("terminal-1", {});
    connection.setActive(false);
    expect(transport.closeTerminal).toHaveBeenCalledOnce();
    expect(transport.closeMain).not.toHaveBeenCalled();

    await connection.start();
    expect(transport.closeMain).not.toHaveBeenCalled();
  });

  it("retries queries that failed while the runner was unreachable", async () => {
    let streamHandlers: RunnerStreamHandlers | null = null;
    const transport = runtime({
      onOpen: (handlers) => {
        streamHandlers = handlers as RunnerStreamHandlers;
        handlers.onOpen?.();
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryFn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce({ values: {} });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
      queryClient,
      schedule: () => 1,
      cancelSchedule: () => {},
    });

    await connection.start();
    expect(connection.getSnapshot().status).toBe("online");

    const observer = new QueryObserver(queryClient, {
      queryKey: ["settings"],
      queryFn,
      retry: false,
    });
    const unsubscribe = observer.subscribe(() => {});
    await observer.refetch();
    expect(observer.getCurrentResult().status).toBe("error");

    streamHandlers!.onError?.({
      code: "runtime.events_reconnecting",
      message: "Event stream is reconnecting.",
      surface: "web",
    });
    // A drop short enough to stay inside the grace period never shows as
    // visible, but the requests it killed still have to be retried.
    expect(connection.getSnapshot().status).toBe("online");

    streamHandlers!.onOpen?.();
    await vi.waitFor(() => {
      expect(observer.getCurrentResult().status).toBe("success");
    });
    expect(queryFn).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it.each([
    ["runtime.http_401", "needs-reauth"],
    ["tls.untrusted", "tls-untrusted"],
    ["runner.deferred", "deferred"],
  ] as const)("maps %s bootstrap failures to %s", async (code, status) => {
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => runtime({
        bootstrap: async () => {
          throw { code, message: code };
        },
      }).api,
      persistence: persistence(),
      schedule: () => 1,
      cancelSchedule: () => {},
    });

    await connection.start();
    expect(connection.getSnapshot().status).toBe(status);
  });

  it("automatically unlocks its same-origin server with the saved password", async () => {
    let authenticated = false;
    const login = vi.fn(async () => {
      authenticated = true;
      return { ok: true as const };
    });
    const loadBootstrap = vi.fn(async () => bootstrap({
      initialQueries: {
        session: { enabled: true, authenticated },
      },
    }));
    const savedProfile = profile({
      savedPassword: "saved-password",
      authTransport: "cookie",
      credentialRef: null,
      isSameOrigin: true,
    });
    const connection = new RunnerConnection({
      profile: savedProfile,
      runtimeFactory: async () => runtime({
        apis: { auth: { login } } as unknown as RuntimeAPIs,
        bootstrap: loadBootstrap,
      }).api,
      persistence: persistence(savedProfile),
    });

    await connection.start();

    expect(login).toHaveBeenCalledOnce();
    expect(login).toHaveBeenCalledWith({
      password: "saved-password",
      label: "Browser session",
    });
    expect(loadBootstrap).toHaveBeenCalledTimes(2);
    expect(connection.getSnapshot().status).toBe("online");
  });

  it("authenticates while its runtime is still starting, then reconnects", async () => {
    let authenticated = false;
    const login = vi.fn(async () => {
      authenticated = true;
      return { ok: true as const };
    });
    const loadBootstrap = vi.fn(async () => bootstrap({
      initialQueries: {
        session: { enabled: true, authenticated },
      },
    }));
    const sameOriginProfile = profile({
      savedPassword: null,
      authTransport: "cookie",
      credentialRef: null,
      isSameOrigin: true,
    });
    const connection = new RunnerConnection({
      profile: sameOriginProfile,
      runtimeFactory: async () => runtime({
        apis: { auth: { login } } as unknown as RuntimeAPIs,
        bootstrap: loadBootstrap,
      }).api,
      persistence: persistence(sameOriginProfile),
    });

    expect(connection.getRuntimeAPIs()).toBeNull();

    await connection.authenticateWithPassword({
      password: "correct-password",
      label: "Browser session",
    });

    expect(login).toHaveBeenCalledOnce();
    expect(login).toHaveBeenCalledWith({
      password: "correct-password",
      label: "Browser session",
    });
    expect(connection.getSnapshot().status).toBe("online");
  });

  it("keeps explicit authentication authoritative over a scheduled offline retry", async () => {
    let runtimeCall = 0;
    let authenticated = false;
    const retrySchedule: { callback: (() => void) | null } = { callback: null };
    let releaseLogin!: () => void;
    let markLoginStarted!: () => void;
    const loginGate = new Promise<void>((resolve) => { releaseLogin = resolve; });
    const loginStarted = new Promise<void>((resolve) => { markLoginStarted = resolve; });
    const sameOriginProfile = profile({
      savedPassword: null,
      authTransport: "cookie",
      credentialRef: null,
      isSameOrigin: true,
    });
    const connection = new RunnerConnection({
      profile: sameOriginProfile,
      runtimeFactory: async () => {
        runtimeCall += 1;
        if (runtimeCall === 1) {
          return runtime({
            bootstrap: async () => {
              throw { code: "runtime.connection_failed", message: "Offline" };
            },
          }).api;
        }
        if (runtimeCall === 2) {
          return runtime({
            apis: {
              auth: {
                login: async () => {
                  markLoginStarted();
                  await loginGate;
                  authenticated = true;
                  return { ok: true as const };
                },
              },
            } as unknown as RuntimeAPIs,
            bootstrap: async () => bootstrap(),
          }).api;
        }
        return runtime({
          bootstrap: async () => bootstrap({
            initialQueries: {
              session: { enabled: true, authenticated },
            },
          }),
        }).api;
      },
      persistence: persistence(sameOriginProfile),
      schedule: (callback) => {
        retrySchedule.callback = callback;
        return 1;
      },
      cancelSchedule: () => {
        retrySchedule.callback = null;
      },
    });

    await connection.start();
    expect(connection.getSnapshot().status).toBe("offline");

    const authorization = connection.authenticateWithPassword({
      password: "correct-password",
      label: "Browser session",
    });
    await loginStarted;
    retrySchedule.callback?.();
    await Promise.resolve();
    releaseLogin();

    await expect(authorization).resolves.toBeUndefined();
    expect(connection.getSnapshot().status).toBe("online");
  });

  it("stops automatic login after one rejected saved-password attempt", async () => {
    const login = vi.fn(async () => {
      throw { code: "runtime.login_failed", message: "Incorrect password." };
    });
    const loadBootstrap = vi.fn(async () => bootstrap({
      initialQueries: {
        session: { enabled: true, authenticated: false },
      },
    }));
    const savedProfile = profile({
      savedPassword: "stale-password",
      authTransport: "cookie",
      credentialRef: null,
      isSameOrigin: true,
    });
    const connection = new RunnerConnection({
      profile: savedProfile,
      runtimeFactory: async () => runtime({
        apis: { auth: { login } } as unknown as RuntimeAPIs,
        bootstrap: loadBootstrap,
      }).api,
      persistence: persistence(savedProfile),
    });

    await connection.start();

    expect(login).toHaveBeenCalledOnce();
    expect(loadBootstrap).toHaveBeenCalledOnce();
    expect(connection.getSnapshot()).toEqual(expect.objectContaining({
      status: "needs-reauth",
      lastError: expect.objectContaining({ code: "runtime.login_failed" }),
    }));
  });

  it("blocks an incompatible revision and an unexpected trusted identity", async () => {
    const incompatible = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => runtime({
        bootstrap: async () => bootstrap({
          runner: {
            ...bootstrap().runner,
            apiRevision: { minimum: 999, current: 999 },
          },
        }),
      }).api,
      persistence: persistence(),
    });
    await incompatible.start();
    expect(incompatible.getSnapshot().status).toBe("incompatible");

    const mismatchPersistence = persistence();
    mismatchPersistence.learnIdentity.mockResolvedValueOnce({
      status: "identity_mismatch",
      profileId: "profile-1",
      expectedRunnerInstanceId: "runner-1",
      observedRunnerInstanceId: "runner-other",
    });
    const mismatch = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => runtime({
        bootstrap: async () => bootstrap({
          runner: { ...bootstrap().runner, runnerInstanceId: "runner-other" },
        }),
      }).api,
      persistence: mismatchPersistence,
    });
    await mismatch.start();
    expect(mismatch.getSnapshot()).toEqual(expect.objectContaining({
      status: "identity-mismatch",
      observedRunnerInstanceId: "runner-other",
    }));
  });

  it("ignores a delayed bootstrap after stop or generation replacement", async () => {
    let resolveBootstrap!: (value: unknown) => void;
    const delayed = new Promise<unknown>((resolve) => {
      resolveBootstrap = resolve;
    });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => runtime({ bootstrap: () => delayed }).api,
      persistence: persistence(),
    });
    const starting = connection.start();
    connection.stop();
    resolveBootstrap(bootstrap());
    await starting;

    expect(connection.getSnapshot().status).toBe("offline");
  });

  it("persists cursors, clears them on resync, and backs off as a reconnect after four resyncs", async () => {
    vi.useFakeTimers();
    let handlers: RunnerStreamHandlers | null = null;
    const saved = persistence();
    const transport = runtime({ onOpen: (next) => { handlers = next; next.onOpen?.(); } });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: saved,
      now: () => Date.now(),
      schedule: (callback, delay) => Number(setTimeout(callback, delay)),
      cancelSchedule: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
      random: () => 0.5,
    });
    await connection.start();
    handlers!.onEvent!({ kind: "update", lastEventId: "epoch:3", payload: { runs: [] } });
    await Promise.resolve();
    expect(saved.updateScopedState).toHaveBeenCalledWith("profile-1", {
      cursors: { events: "epoch:3" },
    });

    for (let index = 0; index < 4; index += 1) {
      handlers!.onEvent!({ kind: "stream.resync_required", payload: { reason: "epoch_mismatch" } });
      await Promise.resolve();
      await Promise.resolve();
    }
    expect(connection.getSnapshot().status).toBe("connecting");
    expect(connection.getSnapshot().retryAt).not.toBeNull();
    expect(connection.getSnapshot().resyncCount).toBe(4);
    expect(saved.updateScopedState).toHaveBeenCalledWith("profile-1", {
      cursors: { events: "" },
    });
    vi.useRealTimers();
  });

  it("uses jittered exponential retry capped at five minutes", () => {
    expect(calculateRunnerReconnectDelay(0, 0.5)).toBe(1_000);
    expect(calculateRunnerReconnectDelay(20, 1)).toBe(300_000);
  });

  it("gives EventSource time to reconnect before falling back to a fresh connection", async () => {
    let handlers: RunnerStreamHandlers | null = null;
    const schedule = vi.fn((_callback: () => void, _delay: number) => 1);
    const cancelSchedule = vi.fn();
    const transport = runtime({
      onOpen: (next) => {
        handlers = next;
        next.onOpen?.();
      },
    });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
      schedule,
      cancelSchedule,
      streamReconnectGraceMs: 4_000,
    });

    await connection.start();
    handlers!.onError!({
      code: "runtime.events_reconnecting",
      message: "Event stream is reconnecting.",
    });

    // The browser is still retrying on its own, so the runner is still online.
    expect(connection.getSnapshot().status).toBe("online");
    expect(transport.closeMain).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledOnce();
    expect(schedule.mock.calls[0]![1]).toBe(4_000);

    handlers!.onOpen!();
    expect(connection.getSnapshot().status).toBe("online");
    expect(cancelSchedule).toHaveBeenCalledWith(1);
  });

  it("reconnects as 'connecting' only once the grace period passes without a reopen", async () => {
    let handlers: RunnerStreamHandlers | null = null;
    const pending: Array<() => void> = [];
    const schedule = vi.fn((callback: () => void) => {
      pending.push(callback);
      return pending.length;
    });
    const transport = runtime({
      onOpen: (next) => {
        handlers = next;
        next.onOpen?.();
      },
    });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
      schedule,
      cancelSchedule: () => {},
      streamReconnectGraceMs: 4_000,
    });

    await connection.start();
    handlers!.onError!({
      code: "runtime.events_reconnecting",
      message: "Event stream is reconnecting.",
    });
    expect(connection.getSnapshot().status).toBe("online");

    // A second blip inside the window must not stack a second countdown.
    handlers!.onError!({
      code: "runtime.events_reconnecting",
      message: "Event stream is reconnecting.",
    });
    expect(schedule).toHaveBeenCalledOnce();

    pending[0]!();

    expect(connection.getSnapshot().status).toBe("connecting");
    expect(connection.getSnapshot().retryAt).not.toBeNull();
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it("surfaces runner stopping frames without reconnecting", async () => {
    let handlers: RunnerStreamHandlers | null = null;
    const transport = runtime({ onOpen: (next) => { handlers = next; } });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
    });
    await connection.start();

    handlers!.onEvent!({ kind: "runner.stopping", payload: { reason: "shutdown" } });

    expect(connection.getSnapshot().status).toBe("runner-stopping");
  });

  it("requires authorization again when its authenticated stream is revoked", async () => {
    let handlers: RunnerStreamHandlers | null = null;
    const transport = runtime({ onOpen: (next) => { handlers = next; } });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
    });
    await connection.start();

    handlers!.onEvent!({
      kind: "auth.session_revoked",
      reason: "revoked",
    });

    expect(connection.getSnapshot()).toEqual(expect.objectContaining({
      status: "needs-reauth",
      lastError: expect.objectContaining({ code: "runtime.http_401" }),
    }));
    expect(transport.closeMain).toHaveBeenCalledOnce();
  });

  it("applies runner rename events and requires confirmation after a rekey", async () => {
    let handlers: RunnerStreamHandlers | null = null;
    const transport = runtime({ onOpen: (next) => { handlers = next; } });
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => transport.api,
      persistence: persistence(),
    });
    await connection.start();

    handlers!.onEvent!({ kind: "runner.renamed", name: "Studio Runner" });
    expect(connection.getSnapshot().runnerName).toBe("Studio Runner");

    handlers!.onEvent!({
      kind: "runner.rekeyed",
      runnerInstanceId: "runner-2",
    });
    expect(connection.getSnapshot()).toEqual(expect.objectContaining({
      status: "identity-mismatch",
      observedRunnerInstanceId: "runner-2",
    }));
  });

  it("ignores stale authentication responses after credential replacement", async () => {
    let resolveOld!: (value: unknown) => void;
    const oldBootstrap = new Promise<unknown>((resolve) => { resolveOld = resolve; });
    const saved = persistence();
    let factoryCalls = 0;
    const connection = new RunnerConnection({
      profile: profile(),
      persistence: saved,
      runtimeFactory: async () => {
        factoryCalls += 1;
        return factoryCalls === 1
          ? runtime({ bootstrap: () => oldBootstrap }).api
          : runtime({ bootstrap: async () => bootstrap() }).api;
      },
    });
    const oldStart = connection.start();
    const replacement = profile({ credentialRef: "credential-2" });
    saved.setProfile(replacement);
    connection.updateProfile(replacement);
    await Promise.resolve();
    await Promise.resolve();
    resolveOld(bootstrap({
      runner: { ...bootstrap().runner, runnerInstanceId: "stale-runner" },
    }));
    await oldStart;
    await Promise.resolve();

    expect(factoryCalls).toBe(2);
    expect(connection.getSnapshot().runnerInstanceId).toBe("runner-1");
    expect(connection.getSnapshot().observedRunnerInstanceId).toBeNull();
  });

  it("cancels reconnect timers when stopped", async () => {
    let retry: (() => void) | null = null;
    const cancel = vi.fn();
    let factoryCalls = 0;
    const connection = new RunnerConnection({
      profile: profile(),
      persistence: persistence(),
      runtimeFactory: async () => {
        factoryCalls += 1;
        return runtime({
          bootstrap: async () => {
            throw new TypeError("Failed to fetch");
          },
        }).api;
      },
      schedule: (callback) => {
        retry = callback;
        return 1;
      },
      cancelSchedule: cancel,
    });
    await connection.start();
    connection.stop();
    const scheduledRetry = retry as (() => void) | null;
    scheduledRetry?.();
    await Promise.resolve();

    expect(cancel).toHaveBeenCalledWith(1);
    expect(factoryCalls).toBe(1);
  });

  it("bounds preview caches with least-recently-used eviction", () => {
    const cache = new BoundedRunnerPreviewCache<number>(2);
    cache.set("one", 1);
    cache.set("two", 2);
    expect(cache.get("one")).toBe(1);
    cache.set("three", 3);

    expect(cache.get("two")).toBeUndefined();
    expect(cache.get("one")).toBe(1);
    expect(cache.size).toBe(2);
  });

  it("keeps runner mutations and query data isolated after active switching", async () => {
    const queryClient = new QueryClient();
    const connection = new RunnerConnection({
      profile: profile(),
      runtimeFactory: async () => runtime().api,
      persistence: persistence(),
      queryClient,
    });
    const pending = Promise.resolve("finished");
    queryClient.setQueryData(["runner-1", "mutation"], pending);
    connection.setActive(false);

    await expect(pending).resolves.toBe("finished");
    expect(queryClient.getQueryData(["runner-1", "mutation"])).toBe(pending);
  });
});
