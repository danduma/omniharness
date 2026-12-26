import { StateManager } from "@/lib/state-manager";
import type { ElectronNativeBridge, LocalServerStatus } from "@/runtime-api/electron";
import type { RunnerCredentialStore } from "./RunnerCredentialStore";
import type { RunnerProfile } from "./RunnerProfile";
import type { RunnerProfileStore } from "./RunnerProfileStore";
import type { RunnerRegistry } from "./RunnerRegistry";
import { signInNatively } from "./native-sign-in";

export const LOCAL_SERVER_PASSWORD_LENGTH = 8;

type LocalServerSnapshot = LocalServerStatus & {
  /** The password being chosen, kept until the new server accepts it. Never saved. */
  password: string;
};

const initialSnapshot: LocalServerSnapshot = {
  state: "unsupported",
  origin: "",
  needsPassword: false,
  canStop: false,
  detail: null,
  password: "",
};

function loopbackPort(baseUrl: string) {
  const url = new URL(baseUrl);
  return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    ? url.port || (url.protocol === "https:" ? "443" : "80")
    : null;
}

export function isLocalProfile(profile: Pick<RunnerProfile, "baseUrl"> | null) {
  return Boolean(profile && loopbackPort(profile.baseUrl) !== null);
}

/**
 * Sets up, starts and stops the server on this computer from the desktop app.
 *
 * The app's main process does the work; this follows its progress and connects
 * the interface once the server answers. Everywhere but the desktop app there is
 * no `control`, and the state stays `unsupported`.
 */
export class LocalServerManager extends StateManager<LocalServerSnapshot> {
  private readonly control: ElectronNativeBridge["localServer"];
  private readonly registry: Pick<RunnerRegistry, "getConnection" | "switchActive">;
  private readonly profileStore: Pick<
    RunnerProfileStore,
    "getSnapshot" | "getProfile" | "addProfile" | "editProfile" | "attachCredential"
  >;
  private readonly credentialStore: Pick<RunnerCredentialStore, "authorizeNative" | "clear">;
  private readonly profileLabel: () => string;
  private readonly clientLabel: () => string;
  private readonly pollMs: number;
  private watching = false;
  private startedOnce = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: {
    control: ElectronNativeBridge["localServer"];
    registry: Pick<RunnerRegistry, "getConnection" | "switchActive">;
    profileStore: LocalServerManager["profileStore"];
    credentialStore: LocalServerManager["credentialStore"];
    profileLabel: () => string;
    clientLabel: () => string;
    pollMs?: number;
  }) {
    super(initialSnapshot);
    this.control = options.control;
    this.registry = options.registry;
    this.profileStore = options.profileStore;
    this.credentialStore = options.credentialStore;
    this.profileLabel = options.profileLabel;
    this.clientLabel = options.clientLabel;
    this.pollMs = options.pollMs ?? 1_000;
  }

  /** Reads the state once, so the server menu knows whether it can offer to stop it. */
  async refresh() {
    await this.request("status");
  }

  /**
   * Called while the interface has no local server to show. Starts one that was
   * set up before, once per app launch, so stopping it on purpose is respected.
   */
  watch() {
    this.watching = true;
    void (async () => {
      await this.request("status");
      if (!this.watching) return;
      const { state, origin } = this.getSnapshot();
      if (state === "stopped" && !this.startedOnce) await this.start();
      // Already running, but on a port no saved server points at.
      else if (state === "running" && !this.savedProfile(origin)) await this.connect();
      else this.schedule();
    })();
    return () => {
      this.watching = false;
    };
  }

  setPassword(password: string) {
    this.update((current) => ({ ...current, password }));
  }

  async start() {
    this.startedOnce = true;
    const { needsPassword } = this.getSnapshot();
    const password = this.getSnapshot().password.trim();
    if (needsPassword && password.length < LOCAL_SERVER_PASSWORD_LENGTH) return;
    this.update((current) => ({ ...current, state: "starting", detail: null }));
    await this.request("start", needsPassword ? password : undefined);
    this.schedule();
  }

  /** Behind "Retry" on a lost connection: starts this computer's server if it is not running. */
  async recover(profile: Pick<RunnerProfile, "id" | "baseUrl">) {
    if (this.owns(profile)) await this.request("status");
    if (this.canStart(profile)) await this.start();
    else await this.registry.getConnection(profile.id)?.retry();
  }

  async stop() {
    this.startedOnce = true;
    if (!await this.request("stop")) throw { code: "runner.error.generic" };
  }

  /** The app can only stop a server it can identify, and only the one on this computer. */
  canStop(profile: Pick<RunnerProfile, "baseUrl">) {
    return this.getSnapshot().canStop && this.owns(profile);
  }

  canStart(profile: Pick<RunnerProfile, "baseUrl">) {
    return this.getSnapshot().state === "stopped" && this.owns(profile);
  }

  isStarting(profile: Pick<RunnerProfile, "baseUrl">) {
    return this.getSnapshot().state === "starting" && this.owns(profile);
  }

  private owns(profile: Pick<RunnerProfile, "baseUrl">) {
    const { origin } = this.getSnapshot();
    return Boolean(origin) && isLocalProfile(profile) && loopbackPort(profile.baseUrl) === loopbackPort(origin);
  }

  private async request(command: "status" | "start" | "stop", password?: string) {
    if (!this.control) return false;
    const before = this.getSnapshot().state;
    try {
      const status = await this.control(command, password);
      this.update((current) => ({ ...current, ...status }));
    } catch (error) {
      this.update((current) => ({
        ...current,
        state: current.state === "starting" ? "stopped" : current.state,
        detail: error instanceof Error ? error.message : String(error),
      }));
      return false;
    }
    if (before === "starting" && this.getSnapshot().state === "running") await this.connect();
    return true;
  }

  private schedule() {
    if (this.timer || this.getSnapshot().state !== "starting") return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.request("status").then(() => this.schedule());
    }, this.pollMs);
  }

  private async connect() {
    const { origin, password } = this.getSnapshot();
    const profile = await this.profileFor(origin);
    this.registry.switchActive(profile.id);
    if (password.trim()) {
      try {
        await signInNatively({
          registry: this.registry,
          profileStore: this.profileStore,
          credentialStore: this.credentialStore,
        }, { profileId: profile.id, password: password.trim(), clientLabel: this.clientLabel() });
      } catch (error) {
        // The server is up, so the connection below asks for the password itself.
        console.error("Could not sign in to the new local server.", error);
      }
      this.setPassword("");
    }
    await this.registry.getConnection(profile.id)?.retry();
  }

  private savedProfile(origin: string) {
    return this.profileStore.getSnapshot().profiles.find((profile) => (
      isLocalProfile(profile) && loopbackPort(profile.baseUrl) === loopbackPort(origin)
    ));
  }

  private async profileFor(origin: string) {
    const saved = this.savedProfile(origin);
    if (saved) return saved;
    // The app creates a local profile before it knows the port. Point that one
    // at the server instead of leaving a dead entry beside it.
    const { profiles, activeRunnerId } = this.profileStore.getSnapshot();
    const unused = profiles.find((profile) => (
      profile.id === activeRunnerId && isLocalProfile(profile) && !profile.runnerInstanceId
    ));
    return unused
      ? this.profileStore.editProfile(unused.id, { baseUrl: origin })
      : this.profileStore.addProfile({ label: this.profileLabel(), baseUrl: origin });
  }
}
