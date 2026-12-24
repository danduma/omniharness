import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { emitNamedEvent } from "@/server/events/named-events";
import { createHttpForwarder } from "@/server/net/http-forwarder";
import { findConnectedTailscale, tailscaleEnv, type TailscaleConnection } from "./cli";

/**
 * Makes a web server on this machine's localhost reachable from the tailnet.
 *
 * A link like `http://localhost:5173` means nothing on a phone. Sharing the
 * port runs a loopback forwarder in front of the server and a foreground
 * `tailscale serve` in front of that. Foreground routes belong to the CLI
 * process: they never touch the user's saved Serve configuration, and they
 * disappear when that process ends.
 */

const IDLE_CLOSE_MS = 2 * 60 * 60 * 1000;
const IDLE_CHECK_MS = 60 * 1000;
const SERVE_READY_TIMEOUT_MS = 15_000;
const PUBLIC_PORT_ATTEMPTS = 10;
const PUBLIC_PORT_OFFSET = 20_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

export type LocalPortShareErrorCode =
  | "local_port.invalid"
  | "local_port.reserved"
  | "local_port.not_listening"
  | "local_port.tailscale_unavailable"
  | "local_port.https_unavailable"
  | "local_port.share_failed";

export class LocalPortShareError extends Error {
  constructor(readonly status: number, readonly code: LocalPortShareErrorCode, message: string) {
    super(message);
    this.name = "LocalPortShareError";
  }
}

type Share = { port: number; origin: string; close(reason: string): void };

/**
 * Never the app's own port: tailscaled binds the shared port on the tailnet
 * address, which would stop a server listening on all interfaces from
 * restarting on that number.
 */
export function publicPortCandidates(port: number) {
  const first = port + PUBLIC_PORT_OFFSET <= 65_535 ? port + PUBLIC_PORT_OFFSET : port - PUBLIC_PORT_OFFSET;
  return Array.from({ length: PUBLIC_PORT_ATTEMPTS }, (_, index) => first + index)
    .filter((candidate) => candidate <= 65_535);
}

/** "localhost" reaches servers bound to either 127.0.0.1 or ::1. */
function isListening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host: "localhost", port, autoSelectFamily: true });
    const finish = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(2_000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function rewriteOrigin(value: string | undefined, from: (url: URL) => boolean, to: string) {
  if (!value) return value;
  try {
    const url = new URL(value);
    return from(url) ? `${to}${value.slice(url.origin.length)}` : value;
  } catch {
    return value;
  }
}

/** The server sees an ordinary localhost visit, so its host and origin checks pass. */
function createShareForwarder(port: number, getPublicOrigin: () => string) {
  const target = new URL(`http://localhost:${port}`);
  const isPublic = (url: URL) => url.origin === getPublicOrigin();
  const isTarget = (url: URL) => LOOPBACK_HOSTS.has(url.hostname) && Number(url.port || 80) === port;
  return createHttpForwarder({
    target,
    requestHeaders: (headers) => {
      const next: IncomingHttpHeaders = { ...headers, host: target.host };
      delete next["x-forwarded-host"];
      delete next["x-forwarded-proto"];
      if (next.origin) next.origin = rewriteOrigin(next.origin, isPublic, target.origin);
      if (next.referer) next.referer = rewriteOrigin(next.referer, isPublic, target.origin);
      return next;
    },
    responseHeaders: (headers) => headers.location
      ? { ...headers, location: rewriteOrigin(headers.location, isTarget, getPublicOrigin()) }
      : headers,
    unavailable: (detail) => `Nothing is answering on localhost:${port} (${detail}). Start the server again, then reload.`,
  });
}

/** Resolves with the running CLI, or null when the public port is already taken. */
function startServe(connection: TailscaleConnection, publicPort: number, forwarderPort: number) {
  return new Promise<ChildProcess | null>((resolve, reject) => {
    const child = spawn(
      connection.bin,
      [...connection.args, "serve", `--https=${publicPort}`, `http://127.0.0.1:${forwarderPort}`],
      { stdio: ["ignore", "pipe", "pipe"], env: tailscaleEnv() },
    );
    let output = "";
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      action();
    };
    const fail = (detail: string) => settle(() => {
      child.kill();
      reject(new LocalPortShareError(502, "local_port.share_failed", `Tailscale could not share the port: ${detail}`));
    });
    const timer = setTimeout(() => fail(output.trim() || "timed out"), SERVE_READY_TIMEOUT_MS);
    const read = (chunk: Buffer) => {
      if (settled) return;
      output += chunk.toString("utf8");
      if (/Available within your tailnet/i.test(output)) settle(() => resolve(child));
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("error", (error) => fail(error.message));
    child.once("close", (code) => {
      if (/already exists for port/i.test(output)) settle(() => resolve(null));
      else fail(output.trim() || `exit ${code}`);
    });
  });
}

export class LocalPortShareManager {
  private readonly shares = new Map<number, Share>();
  private readonly pending = new Map<number, Promise<Share>>();
  private getReservedPorts: () => Promise<number[]> | number[] = () => [];
  private stopped = false;

  constructor(private readonly findTailscale: () => Promise<TailscaleConnection | null> = findConnectedTailscale) {}

  /** Ports that belong to OmniHarness itself and must never be shared. */
  configure(options: { getReservedPorts: () => Promise<number[]> | number[] }) {
    this.getReservedPorts = options.getReservedPorts;
  }

  async share(port: number): Promise<{ origin: string }> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new LocalPortShareError(400, "local_port.invalid", "A port from 1 to 65535 is required.");
    }
    if ((await this.getReservedPorts()).includes(port)) {
      throw new LocalPortShareError(403, "local_port.reserved", `Port ${port} belongs to OmniHarness and cannot be shared.`);
    }
    const existing = this.shares.get(port);
    if (existing) return { origin: existing.origin };
    let opening = this.pending.get(port);
    if (!opening) {
      opening = this.open(port).finally(() => this.pending.delete(port));
      this.pending.set(port, opening);
    }
    return { origin: (await opening).origin };
  }

  closeAll(reason = "runner_stopping") {
    this.stopped = true;
    for (const share of [...this.shares.values()]) share.close(reason);
  }

  private async open(port: number): Promise<Share> {
    if (!await isListening(port)) {
      throw new LocalPortShareError(409, "local_port.not_listening", `Nothing is running on localhost:${port}.`);
    }
    const connection = await this.findTailscale();
    if (!connection) {
      throw new LocalPortShareError(503, "local_port.tailscale_unavailable", "No connected Tailscale was found on the runner.");
    }
    if (!connection.httpsEnabled) {
      throw new LocalPortShareError(503, "local_port.https_unavailable", "HTTPS certificates are not enabled for this tailnet.");
    }

    let origin = "";
    const forwarder = createShareForwarder(port, () => origin);
    const server = createServer((request, response) => forwarder.handleRequest(request, response));
    server.on("upgrade", (request, socket, head) => forwarder.handleUpgrade(request, socket, head));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });

    try {
      const forwarderPort = (server.address() as AddressInfo).port;
      for (const publicPort of publicPortCandidates(port)) {
        if (await isListening(publicPort)) continue;
        origin = `https://${connection.dnsName}:${publicPort}`;
        const child = await startServe(connection, publicPort, forwarderPort);
        if (!child) continue;
        return this.track(port, origin, server, child);
      }
      throw new LocalPortShareError(502, "local_port.share_failed", "No free Tailscale port was found.");
    } catch (error) {
      server.close();
      throw error;
    }
  }

  private track(port: number, origin: string, server: Server, child: ChildProcess): Share {
    let connections = 0;
    let lastUsedAt = Date.now();
    let closed = false;
    const sockets = new Set<net.Socket>();
    server.on("connection", (socket) => {
      connections += 1;
      sockets.add(socket);
      socket.once("close", () => {
        connections -= 1;
        sockets.delete(socket);
        lastUsedAt = Date.now();
      });
    });

    const killChild = () => child.kill();
    const close = (reason: string) => {
      if (closed) return;
      closed = true;
      clearInterval(idleTimer);
      process.off("exit", killChild);
      this.shares.delete(port);
      killChild();
      server.close();
      for (const socket of sockets) socket.destroy();
      emitNamedEvent({ kind: "local_port.share_closed", port, reason });
    };
    const idleTimer = setInterval(() => {
      if (connections === 0 && Date.now() - lastUsedAt > IDLE_CLOSE_MS) close("idle");
    }, IDLE_CHECK_MS);
    idleTimer.unref();
    process.once("exit", killChild);
    child.once("close", () => close("tailscale_exited"));

    const share = { port, origin, close };
    this.shares.set(port, share);
    emitNamedEvent({ kind: "local_port.shared", port, origin });
    if (this.stopped || child.exitCode !== null || child.signalCode !== null) {
      close(this.stopped ? "runner_stopping" : "tailscale_exited");
      throw new LocalPortShareError(502, "local_port.share_failed", "Tailscale stopped sharing the port.");
    }
    return share;
  }
}

export const localPortShareManager = new LocalPortShareManager();
