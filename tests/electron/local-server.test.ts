import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalServer, loadShellEnvironment, withoutAppImagePaths } from "../../apps/electron/src/local-server";
import { recordLocalServer } from "@/server/runner/local-server-record";

let temp = "";
let stateDir = "";
let healthy = false;
const children: LocalServer[] = [];

/** Packs a stand-in server whose launcher runs `script`. */
function archive(name: string, script: string, extra: Record<string, string> = {}) {
  const source = path.join(temp, `source-${name}`);
  for (const [file, body] of Object.entries({ omniharness: script, "src/index.ts": name, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), body);
  }
  const archivePath = path.join(temp, `${name}.tar.gz`);
  execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);
  return archivePath;
}

function server(archivePath: string, options: { platform?: NodeJS.Platform } = {}) {
  const value = new LocalServer({
    archivePath,
    stateDir,
    platform: options.platform ?? "darwin",
    env: { OMNIHARNESS_RUNNER_PORT: "3999" },
    isHealthy: async () => healthy,
    loadEnvironment: async () => ({ PATH: process.env.PATH }),
  });
  children.push(value);
  return value;
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "omni-local-server-"));
  stateDir = path.join(temp, "state");
  healthy = false;
});

afterEach(async () => {
  healthy = false;
  for (const child of children.splice(0)) await child.stop();
  fs.rmSync(temp, { recursive: true, force: true });
});

const RUNS = "echo \"[omniharness] Installing\"; cp \"$OMNIHARNESS_SETUP_PASSWORD_FILE\" seen-password; sleep 30; true\n";
const FAILS = "echo '[omniharness] Installing'; echo 'Error: disk is full'; echo '    at thing (file.js:1)'; exit 1\n";

describe("local server", () => {
  it("installs the shipped source, hands the password over privately and reports progress", async () => {
    const local = server(archive("one", RUNS));
    expect(await local.status()).toMatchObject({
      state: "not-installed",
      needsPassword: true,
      origin: "http://127.0.0.1:3999",
    });
    expect(await local.start("a long password")).toMatchObject({ state: "starting" });

    const root = path.join(stateDir, "server");
    await vi.waitFor(async () => {
      expect(await local.status()).toMatchObject({ state: "starting", canStop: true, detail: "Installing" });
      expect(fs.readFileSync(path.join(root, "seen-password"), "utf8")).toBe("a long password");
    });
    expect(fs.statSync(path.join(root, ".setup-password")).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toContain("OMNIHARNESS_RUNNER_HOST=127.0.0.1");

    // A second copy of the app follows the same launch instead of starting another.
    const pid = JSON.parse(fs.readFileSync(path.join(stateDir, "server-launch.json"), "utf8")).pid;
    expect(await server(archive("one", RUNS)).start("another password")).toMatchObject({ state: "starting" });
    expect(JSON.parse(fs.readFileSync(path.join(stateDir, "server-launch.json"), "utf8")).pid).toBe(pid);

    expect(await local.stop()).toMatchObject({ state: "not-installed", detail: null });
    expect(fs.existsSync(path.join(root, ".setup-password"))).toBe(false);
  });

  it("explains a failed launch and leaves no password behind", async () => {
    const local = server(archive("fails", FAILS));
    await local.start("a long password");
    await vi.waitFor(async () => {
      expect(await local.status()).toMatchObject({ state: "not-installed", detail: "Error: disk is full" });
    });
    expect(fs.existsSync(path.join(stateDir, "server", ".setup-password"))).toBe(false);
  });

  it("refuses to install without a password", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await server(archive("one", RUNS)).start()).toMatchObject({
      state: "not-installed",
      detail: "A password is required.",
    });
    expect(fs.existsSync(path.join(stateDir, "server"))).toBe(false);
    error.mockRestore();
  });

  it("updates the source on the next start and keeps the user's data", async () => {
    const root = path.join(stateDir, "server");
    const first = server(archive("one", FAILS, { "src/removed.ts": "old" }));
    await first.start("a long password");
    fs.writeFileSync(path.join(root, ".env"), "OMNIHARNESS_AUTH_PASSWORD_HASH=hash\n");
    fs.writeFileSync(path.join(root, "sqlite.db"), "conversations");
    await vi.waitFor(async () => expect((await first.status()).state).toBe("stopped"));

    // What the running server recorded, by its real path. macOS temp folders are links.
    const realRoot = fs.realpathSync(root);
    recordLocalServer(
      { instanceRoot: realRoot, repositoryRoot: realRoot, interfaceDevUrl: null },
      "http://127.0.0.1:3999",
      stateDir,
    );
    await server(archive("two", FAILS)).start();
    expect(fs.readFileSync(path.join(root, "src/index.ts"), "utf8")).toBe("two");
    expect(fs.existsSync(path.join(root, "src/removed.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "sqlite.db"), "utf8")).toBe("conversations");
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toBe("OMNIHARNESS_AUTH_PASSWORD_HASH=hash\n");
  });

  it("starts the checkout this computer already uses and never changes it", async () => {
    const checkout = path.join(temp, "checkout");
    fs.mkdirSync(checkout);
    fs.writeFileSync(path.join(checkout, "omniharness"), "touch started; sleep 30; true\n");
    recordLocalServer(
      { instanceRoot: checkout, repositoryRoot: checkout, interfaceDevUrl: null },
      "http://0.0.0.0:4100",
      stateDir,
    );
    const local = server(archive("one", RUNS));
    expect(await local.status()).toMatchObject({
      state: "stopped",
      needsPassword: false,
      origin: "http://127.0.0.1:4100",
    });
    await local.start();
    await vi.waitFor(() => expect(fs.existsSync(path.join(checkout, "started"))).toBe(true));
    expect(fs.readdirSync(checkout).sort()).toEqual(["omniharness", "started"]);
    expect(fs.existsSync(path.join(stateDir, "server"))).toBe(false);
  });

  it("connects to a running server anywhere, but only offers setup where the launcher works", async () => {
    const local = server(archive("one", RUNS), { platform: "win32" });
    expect((await local.start("a long password")).state).toBe("unsupported");
    healthy = true;
    expect(await local.status()).toMatchObject({ state: "running", canStop: false });
  });

  it("only records servers the app could start again", () => {
    recordLocalServer({ instanceRoot: "/data", repositoryRoot: "/repo", interfaceDevUrl: null }, "http://127.0.0.1:1", stateDir);
    recordLocalServer({ instanceRoot: "/repo", repositoryRoot: "/repo", interfaceDevUrl: "http://localhost:5173" }, "http://127.0.0.1:1", stateDir);
    expect(fs.existsSync(stateDir)).toBe(false);
  });
});

describe("local server environment", () => {
  it("reads what the login shell sets up, past anything it prints", async () => {
    const shell = path.join(temp, "shell");
    fs.writeFileSync(shell, "#!/bin/bash\necho welcome\nexport PATH=/from/shell:$PATH KEY='two\nlines'\neval \"$2\"\n", { mode: 0o755 });
    const env = await loadShellEnvironment({ SHELL: shell, PATH: "/usr/bin:/bin" });
    expect(env.PATH).toBe("/from/shell:/usr/bin:/bin");
    expect(env.KEY).toBe("two\nlines");
  });

  it("still finds common tools when the login shell is broken", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const env = await loadShellEnvironment({ SHELL: "/does/not/exist", PATH: "/usr/bin" });
    expect(env.PATH?.split(":")).toContain("/usr/local/bin");
    error.mockRestore();
  });

  it("removes an AppImage's own paths", () => {
    expect(withoutAppImagePaths({
      APPDIR: "/tmp/.mount_x",
      PATH: "/tmp/.mount_x/usr/bin:/usr/bin",
      LD_LIBRARY_PATH: "/tmp/.mount_x/usr/lib",
      HOME: "/home/me",
    })).toEqual({ PATH: "/usr/bin", HOME: "/home/me" });
  });
});

describe("shipped server source", () => {
  it("holds what the launcher needs and nothing private", async () => {
    const { packServer } = await import(
      pathToFileURL(path.resolve("apps/electron/scripts/pack-server.mjs")).href
    ) as { packServer(root: string, archive: string): string[] };
    const files = packServer(process.cwd(), path.join(temp, "server.tar.gz"));
    expect(files).toEqual(expect.arrayContaining(["omniharness", "pnpm-lock.yaml", "scripts/runner.ts", "LICENSE"]));
    expect(files.filter((file) => /^\.env$|\.db$|\.key$|^tests\/|^docs\/|^apps\/electron/.test(file))).toEqual([]);
  });
});
