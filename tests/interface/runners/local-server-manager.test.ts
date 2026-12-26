import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalServerManager } from "@/interface/runners/LocalServerManager";
import { RunnerProfileStore } from "@/interface/runners/RunnerProfileStore";
import type { LocalServerStatus } from "@/runtime-api/electron";

function status(state: LocalServerStatus["state"], patch: Partial<LocalServerStatus> = {}): LocalServerStatus {
  return { state, origin: "http://127.0.0.1:3050", needsPassword: false, canStop: false, detail: null, ...patch };
}

async function setup(replies: LocalServerStatus[], savedUrl: string | null = "http://127.0.0.1:3050") {
  const control = vi.fn(async (..._args: unknown[]) => replies.length > 1 ? replies.shift()! : replies[0]!);
  const credentialStore = {
    authorizeNative: vi.fn(async () => "handle"),
    clear: vi.fn(async () => undefined),
    clearForProfile: vi.fn(async () => undefined),
    rebind: vi.fn(async () => undefined),
    getRecoveryNoticeCode: () => null,
  };
  const profileStore = new RunnerProfileStore({
    storage: null,
    credentialStore: credentialStore as never,
    locationOrigin: "http://127.0.0.1:3050",
    servedByServer: false,
  });
  await profileStore.hydrate();
  if (savedUrl) {
    const profile = await profileStore.addProfile({ label: "Saved", baseUrl: savedUrl });
    await profileStore.setActiveRunner(profile.id);
  }
  const retry = vi.fn(async () => undefined);
  const registry = { switchActive: vi.fn(() => true), getConnection: vi.fn(() => ({ retry })) };
  const manager = new LocalServerManager({
    control: control as never,
    registry: registry as never,
    profileStore,
    credentialStore: credentialStore as never,
    profileLabel: () => "This computer",
    clientLabel: () => "Desktop",
    pollMs: 1,
  });
  return { control, credentialStore, manager, profileStore, registry, retry };
}

let stopWatching: (() => void) | undefined;
afterEach(() => stopWatching?.());

describe("LocalServerManager", () => {
  it("waits for a password, then installs, signs in and forgets it", async () => {
    const test = await setup([
      status("not-installed", { needsPassword: true }),
      status("starting", { needsPassword: true }),
      status("starting", { detail: "Installing" }),
      status("running", { canStop: true }),
    ], null);
    stopWatching = test.manager.watch();
    await vi.waitFor(() => expect(test.manager.getSnapshot().state).toBe("not-installed"));
    test.manager.setPassword("short");
    await test.manager.start();
    expect(test.control).toHaveBeenCalledTimes(1);

    test.manager.setPassword(" long enough ");
    await test.manager.start();
    expect(test.control).toHaveBeenLastCalledWith("start", "long enough");
    await vi.waitFor(() => expect(test.retry).toHaveBeenCalled());
    expect(test.credentialStore.authorizeNative).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "http://127.0.0.1:3050", password: "long enough" }),
    );
    expect(test.manager.getSnapshot().password).toBe("");
    const [profile] = test.profileStore.getSnapshot().profiles;
    expect(profile).toMatchObject({ label: "This computer", credentialRef: "handle", savedPassword: null });
    expect(test.manager.canStop(profile!)).toBe(true);
    expect(test.manager.canStop({ baseUrl: "https://elsewhere.example" })).toBe(false);
  });

  it("starts a server that was set up before, but not again after it was stopped", async () => {
    const test = await setup([status("stopped")]);
    test.manager.watch()();
    stopWatching = test.manager.watch();
    await vi.waitFor(() => expect(test.control).toHaveBeenCalledWith("start", undefined));
    stopWatching();
    test.control.mockClear();
    stopWatching = test.manager.watch();
    await vi.waitFor(() => expect(test.control).toHaveBeenCalledWith("status", undefined));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(test.control).not.toHaveBeenCalledWith("start", undefined);
  });

  it("points the untouched default entry at the port the server really uses", async () => {
    const test = await setup([status("running", { origin: "http://127.0.0.1:4100" })]);
    stopWatching = test.manager.watch();
    await vi.waitFor(() => expect(test.retry).toHaveBeenCalled());
    expect(test.profileStore.getSnapshot().profiles.map((profile) => profile.baseUrl))
      .toEqual(["http://127.0.0.1:4100"]);
  });

  it("starts a stopped server from the lost-connection banner", async () => {
    const test = await setup([
      status("stopped"),
      status("starting"),
      status("running", { canStop: true }),
    ]);
    const [profile] = test.profileStore.getSnapshot().profiles;
    await test.manager.refresh();
    expect(test.manager.canStart(profile!)).toBe(true);
    test.control.mockResolvedValueOnce(status("stopped"));
    await test.manager.recover(profile!);
    expect(test.control).toHaveBeenCalledWith("start", undefined);
    await vi.waitFor(() => expect(test.retry).toHaveBeenCalled());
  });

  it("does nothing outside the desktop app", async () => {
    const test = await setup([status("stopped")]);
    const manager = new LocalServerManager({ ...test as never as object, control: undefined } as never);
    stopWatching = manager.watch();
    await manager.refresh();
    expect(manager.getSnapshot().state).toBe("unsupported");
  });
});
