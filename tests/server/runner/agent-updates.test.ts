import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentUpdatesManager, type AgentUpdatesOptions } from "@/server/runner/agent-updates";
import type { CliCommand } from "@/server/agent-clis/commands";
import { __getRingForTests } from "@/server/events/named-events";
import type { AgentCliId } from "@/shared/agent-clis";

const managers: AgentUpdatesManager[] = [];

/** One fake CLI whose version is a file that the "installer" rewrites. */
function fixture(options: Partial<AgentUpdatesOptions> & { code?: string; root?: string; installed?: string | null } = {}) {
  const root = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), "oh-agent-updates-"));
  const versionFile = path.join(root, "version");
  const installed = options.installed === undefined ? "1.0.0" : options.installed;
  if (!options.root && installed) fs.writeFileSync(versionFile, installed);
  const run: CliCommand = {
    command: process.execPath,
    args: ["-e", options.code ?? `console.log("fetched"); require("fs").writeFileSync(${JSON.stringify(versionFile)}, "1.1.0")`],
    env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
  };
  const manager = new AgentUpdatesManager({
    repositoryRoot: root,
    stateRoot: root,
    timeoutMs: 10_000,
    cliIds: ["opencode"],
    detect: async () => fs.existsSync(versionFile)
      ? { installed: true, version: fs.readFileSync(versionFile, "utf8"), path: versionFile }
      : { installed: false, version: null, path: null },
    latest: async () => ({ version: "1.1.0" }),
    updateCommand: () => run,
    installCommand: async () => run,
    ...options,
  });
  managers.push(manager);
  return { root, manager, versionFile };
}

function events(root: string) {
  return __getRingForTests().flatMap((entry) =>
    "path" in entry.event && entry.event.path === path.join(root, "agent-updates.log") ? [entry.event] : []);
}
const saw = (root: string, kind: string) => events(root).some((event) => event.kind === kind);
const cli = async (manager: AgentUpdatesManager, id: AgentCliId = "opencode") => (await manager.snapshot()).clis.find((entry) => entry.id === id)!;

afterEach(async () => { for (const manager of managers.splice(0)) await manager.stop(); });

describe("automatic updates", () => {
  it("installs a newer version by itself and says what changed", async () => {
    const onCliChanged = vi.fn();
    const { root, manager } = fixture({ onCliChanged });
    expect(manager.start()).toBeUndefined();
    await vi.waitFor(async () => expect((await cli(manager)).lastResult?.outcome).toBe("updated"));
    expect(await cli(manager)).toMatchObject({
      version: "1.1.0", availableVersion: null, lastResult: { previousVersion: "1.0.0", version: "1.1.0", automatic: true },
    });
    expect(onCliChanged).toHaveBeenCalledExactlyOnceWith("opencode");
    expect(fs.readFileSync(path.join(root, "agent-updates.log"), "utf8")).toContain("fetched");
  });

  it("only offers the version when automatic updates are off", async () => {
    const { root, manager } = fixture({ isAutoUpdateEnabled: async () => false });
    await manager.check();
    expect(await cli(manager)).toMatchObject({ version: "1.0.0", availableVersion: "1.1.0", activity: "idle" });
    expect(saw(root, "agent.update_started")).toBe(false);
    await manager.update(["opencode"]);
    expect((await cli(manager)).lastResult).toMatchObject({ outcome: "updated", automatic: false });
  });

  it("waits for a working agent, then updates", async () => {
    let busy = true;
    const { root, manager } = fixture({ isAgentBusy: async () => busy, busyRetryMs: 20 });
    manager.start();
    await vi.waitFor(() => expect(saw(root, "agent.update_skipped")).toBe(true));
    expect(await cli(manager)).toMatchObject({ waitingForIdle: true, version: "1.0.0", lastResult: null });
    busy = false;
    await vi.waitFor(async () => expect((await cli(manager)).version).toBe("1.1.0"));
    expect((await cli(manager)).waitingForIdle).toBe(false);
  });

  it("does not offer a version the CLI's own updater left alone", async () => {
    const { manager } = fixture({ code: "" });
    await manager.check();
    await vi.waitFor(async () => expect((await cli(manager)).activity).toBe("idle"));
    expect(await cli(manager)).toMatchObject({ version: "1.0.0", availableVersion: null });
  });

  it("reports a version it could not look up instead of calling it current", async () => {
    const { manager } = fixture({ latest: async () => { throw new Error("offline"); } });
    await manager.check();
    expect(await manager.snapshot()).toMatchObject({ uncheckedIds: ["opencode"], checkedAt: null });
  });

  it("repairs OmniHarness's own copy when only its adapter is behind", async () => {
    const { root, manager } = fixture({
      cliIds: ["codex"], code: "",
      detect: async () => ({ installed: true, managed: true, version: "1.1.0", adapterVersion: "0.1.0", path: "/x" }),
      latest: async () => ({ version: "1.1.0", adapterVersion: "0.2.0" }),
    });
    await manager.check();
    await vi.waitFor(() => expect(saw(root, "agent.update_completed")).toBe(true));
    expect((await cli(manager, "codex")).lastResult).toBeNull();
  });
});

describe("requested installs and updates", () => {
  it("tells the person when the CLI is being used", async () => {
    const { manager } = fixture({ isAutoUpdateEnabled: async () => false, isAgentBusy: async () => true });
    await manager.update(["opencode"]);
    expect((await cli(manager)).lastResult).toMatchObject({ outcome: "failed", failure: "in_use", automatic: false });
  });

  it("installs a missing CLI", async () => {
    const { manager } = fixture({ installed: null });
    expect(await manager.install("opencode")).toMatchObject({ outcome: "installed", version: "1.1.0" });
    expect(await manager.isInstalled("opencode")).toBe(true);
  });

  it("keeps the installer's own error for the person to read", async () => {
    const { root, manager } = fixture({ code: "console.error('npm error ENOSPC: disk full'); process.exit(17)" });
    await manager.update(["opencode"]);
    expect((await cli(manager)).lastResult).toMatchObject({ outcome: "failed", failure: "disk_full", detail: "npm error ENOSPC: disk full" });
    expect(events(root).some((event) => event.kind === "error.surfaced" && event.code === "agent.update_failed")).toBe(true);
  });

  it("remembers results across restarts", async () => {
    const { root, manager } = fixture();
    await manager.update(["opencode"]);
    const { manager: next } = fixture({ root });
    expect((await cli(next)).lastResult).toMatchObject({ outcome: "updated", version: "1.1.0" });
  });
});

describe("process safety", () => {
  const HANG = "setInterval(() => {}, 1000)";

  it("starts without waiting for a hung download and stops its owned child", async () => {
    const { root, manager } = fixture({ code: HANG });
    expect(manager.start()).toBeUndefined();
    await vi.waitFor(() => expect(saw(root, "agent.update_started")).toBe(true));
    await manager.stop();
    expect(saw(root, "agent.update_cancelled")).toBe(true);
    expect(saw(root, "agent.update_failed")).toBe(false);
  });

  it("bounds a stuck update and releases its lock", async () => {
    const { root, manager } = fixture({ code: HANG, timeoutMs: 100 });
    await manager.update(["opencode"]);
    expect((await cli(manager)).lastResult).toMatchObject({ failure: "timeout" });
    expect(fs.existsSync(path.join(root, "agent-updates.lock"))).toBe(false);
  });

  it("reports a missing installer as a failure and releases its lock", async () => {
    const { root, manager } = fixture({ updateCommand: () => ({ command: "/absent/installer", args: [], env: process.env }) });
    await manager.update(["opencode"]);
    expect(saw(root, "agent.update_failed")).toBe(true);
    expect(fs.existsSync(path.join(root, "agent-updates.lock"))).toBe(false);
  });

  it("retries on its schedule after a failed attempt", async () => {
    const { root, manager } = fixture({ code: "process.exit(17)", intervalMs: 30 });
    manager.start();
    await vi.waitFor(() => expect(events(root).filter((event) => event.kind === "agent.update_failed").length).toBeGreaterThanOrEqual(2));
  });

  it("does not let two runners update the same installation at once", async () => {
    const { root, manager } = fixture({ code: HANG });
    manager.start();
    await vi.waitFor(() => expect(saw(root, "agent.update_started")).toBe(true));
    const { manager: other } = fixture({ root });
    other.start();
    await vi.waitFor(() => expect(saw(root, "agent.update_skipped")).toBe(true));
    expect(events(root).filter((event) => event.kind === "agent.update_started")).toHaveLength(1);
  });
});
