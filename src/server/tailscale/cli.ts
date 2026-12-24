import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const STATUS_TIMEOUT_MS = 5_000;
const EXTRA_BIN_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];
const MAC_APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const DAEMON_SOCKETS = ["/var/run/tailscaled.socket", "/var/run/tailscale/tailscaled.sock"];

export type TailscaleCommand = { bin: string; args: string[] };

export type TailscaleConnection = TailscaleCommand & {
  dnsName: string;
  /** False when the tailnet has not enabled HTTPS certificates. */
  httpsEnabled: boolean;
};

export function tailscaleEnv(): NodeJS.ProcessEnv {
  // Keeps the Mac app's binary in command-line mode.
  return { ...process.env, TAILSCALE_BE_CLI: "1" };
}

function isExecutable(file: string) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinaries(env: NodeJS.ProcessEnv) {
  const explicit = env.OMNIHARNESS_TAILSCALE_BIN?.trim();
  if (explicit) return isExecutable(explicit) ? [explicit] : [];
  const candidates = [
    ...[...(env.PATH ?? "").split(path.delimiter).filter(Boolean), ...EXTRA_BIN_DIRS]
      .map((directory) => path.join(directory, "tailscale")),
    MAC_APP_CLI,
  ].filter(isExecutable);
  return [...new Map(candidates.map((file) => [fs.realpathSync(file), file])).values()];
}

function readStatus(command: TailscaleCommand): Promise<TailscaleConnection | null> {
  return new Promise((resolve) => {
    execFile(
      command.bin,
      [...command.args, "status", "--json"],
      { timeout: STATUS_TIMEOUT_MS, env: tailscaleEnv(), maxBuffer: 16 * 1024 * 1024 },
      (_error, stdout) => {
        try {
          const status = JSON.parse(stdout) as {
            BackendState?: string;
            Self?: { DNSName?: string };
            CertDomains?: string[] | null;
          };
          const dnsName = (status.Self?.DNSName ?? "").replace(/\.$/, "");
          resolve(status.BackendState === "Running" && dnsName
            ? { ...command, dnsName, httpsEnabled: Boolean(status.CertDomains?.includes(dnsName)) }
            : null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/**
 * The first connected Tailscale on this machine.
 *
 * A Mac can run two daemons at once: the app's and Homebrew's `tailscaled`.
 * A bare `tailscale` prefers the app even when that one is logged out, so each
 * binary is also asked about every daemon socket explicitly.
 */
export async function findConnectedTailscale(
  env: NodeJS.ProcessEnv = process.env,
  sockets: string[] = DAEMON_SOCKETS,
): Promise<TailscaleConnection | null> {
  const socketArgs = sockets.filter((socket) => fs.existsSync(socket)).map((socket) => [`--socket=${socket}`]);
  const commands = findBinaries(env).flatMap((bin) => [[], ...socketArgs].map((args) => ({ bin, args })));
  const connections = (await Promise.all(commands.map(readStatus))).filter((entry) => entry !== null);
  return connections.find((entry) => entry.httpsEnabled) ?? connections[0] ?? null;
}
