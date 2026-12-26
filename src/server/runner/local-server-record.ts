import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunnerConfig } from "./config";

const ANY_ADDRESS = new Set(["0.0.0.0", "[::]", "localhost"]);

/**
 * Notes which server this computer last ran, in `~/.omniharness/server.json`.
 *
 * The desktop app reads it to start that server again, instead of installing a
 * second, empty one next to a checkout that already holds the user's
 * conversations. A server with its own data root or a development interface is
 * not one the app should pick up.
 */
export function recordLocalServer(
  config: Pick<RunnerConfig, "instanceRoot" | "repositoryRoot" | "interfaceDevUrl">,
  origin: string,
  stateDir = path.join(os.homedir(), ".omniharness"),
) {
  if (config.instanceRoot !== config.repositoryRoot || config.interfaceDevUrl) return;
  const url = new URL(origin);
  if (ANY_ADDRESS.has(url.hostname)) url.hostname = "127.0.0.1";
  const recordPath = path.join(stateDir, "server.json");
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      `${recordPath}.tmp`,
      `${JSON.stringify({ root: config.repositoryRoot, origin: url.origin }, null, 2)}\n`,
      { mode: 0o600 },
    );
    fs.renameSync(`${recordPath}.tmp`, recordPath);
  } catch (error) {
    // The server works without the record; only the desktop app misses it.
    process.stderr.write(
      `[runner] Could not record this server for the desktop app: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}
