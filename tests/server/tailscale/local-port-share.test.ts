import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findConnectedTailscale } from "@/server/tailscale/cli";
import { LocalPortShareManager, publicPortCandidates } from "@/server/tailscale/local-port-share";

const DNS_NAME = "studio.example.ts.net";
let root: string;
let bin: string;
let socket: string;
let log: string;
const cleanups: Array<() => void> = [];

/** A CLI whose default daemon is logged out, like a Mac with both the app and Homebrew installs. */
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "omni-port-share-"));
  bin = path.join(root, "tailscale");
  socket = path.join(root, "daemon.socket");
  log = path.join(root, "serve.log");
  fs.writeFileSync(socket, "");
  fs.writeFileSync(bin, `#!/bin/sh
case "$1" in --socket=*) connected=1; shift;; esac
if [ "$1" = status ]; then
  if [ -n "$connected" ]; then
    echo '{"BackendState":"Running","Self":{"DNSName":"${DNS_NAME}."},"CertDomains":["${DNS_NAME}"]}'
  else
    echo '{"BackendState":"NeedsLogin","Self":{"DNSName":""}}'
  fi
  exit 0
fi
echo "$connected $@" >> "${log}"
if [ -f "${root}/taken" ]; then rm "${root}/taken"; echo "listener already exists for port" >&2; exit 1; fi
if [ -f "${root}/denied" ]; then echo "Access denied" >&2; exit 1; fi
echo "Available within your tailnet:"
exec sleep 60
`);
  fs.chmodSync(bin, 0o755);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  fs.rmSync(root, { recursive: true, force: true });
});

const find = (sockets = [socket]) =>
  findConnectedTailscale({ OMNIHARNESS_TAILSCALE_BIN: bin, PATH: "" }, sockets);

function createManager(sockets?: string[]) {
  const manager = new LocalPortShareManager(() => find(sockets));
  cleanups.push(() => manager.closeAll());
  return manager;
}

async function startApp(host = "127.0.0.1", handler?: http.RequestListener) {
  const server = http.createServer(handler ?? ((request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ url: request.url, headers: request.headers }));
  }));
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  cleanups.push(() => { server.close(); server.closeAllConnections(); });
  return { server, port: (server.address() as AddressInfo).port };
}

const serveCalls = () => fs.readFileSync(log, "utf8").trim().split("\n");
const forwarderPort = () => Number(serveCalls().at(-1)!.match(/127\.0\.0\.1:(\d+)$/)![1]);

function request(port: number, requestPath: string, headers: Record<string, string>) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: requestPath, headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body }));
    }).on("error", reject);
  });
}

describe("finding Tailscale", () => {
  it("finds the connected daemon when the default one is logged out", async () => {
    await expect(find()).resolves.toMatchObject({ dnsName: DNS_NAME, httpsEnabled: true, args: [`--socket=${socket}`] });
    await expect(find([])).resolves.toBeNull();
  });
});

describe("sharing a localhost port", () => {
  it("serves the page and its root-relative assets as an ordinary localhost visit", async () => {
    const { port } = await startApp();
    const { origin } = await createManager().share(port);
    expect(origin).toMatch(new RegExp(`^https://${DNS_NAME.replaceAll(".", "\\.")}:\\d+$`));
    expect(new URL(origin).port).not.toBe(String(port));
    expect(serveCalls().at(-1)).toMatch(/^1 serve --https=/);

    const result = await request(forwarderPort(), "/assets/app.js?v=1", {
      host: new URL(origin).host,
      origin,
      referer: `${origin}/index.html`,
      "x-forwarded-host": new URL(origin).host,
      "x-forwarded-proto": "https",
    });
    const seen = JSON.parse(result.body);
    expect(seen.url).toBe("/assets/app.js?v=1");
    expect(seen.headers).toMatchObject({
      host: `localhost:${port}`,
      origin: `http://localhost:${port}`,
      referer: `http://localhost:${port}/index.html`,
    });
    expect(seen.headers).not.toHaveProperty("x-forwarded-host");
    expect(seen.headers).not.toHaveProperty("x-forwarded-proto");
  });

  it("reaches servers bound only to IPv6 localhost", async () => {
    const { port } = await startApp("::1");
    await createManager().share(port);
    expect((await request(forwarderPort(), "/", {})).status).toBe(200);
  });

  it("keeps the server's own redirects on the shared address", async () => {
    const { port } = await startApp("127.0.0.1", (request, response) => {
      const target = request.url === "/other" ? "http://localhost:1/x" : `http://localhost:${port}/login?next=1`;
      response.writeHead(302, { location: target }).end();
    });
    const { origin } = await createManager().share(port);
    expect((await request(forwarderPort(), "/", {})).headers.location).toBe(`${origin}/login?next=1`);
    expect((await request(forwarderPort(), "/other", {})).headers.location).toBe("http://localhost:1/x");
  });

  it("passes websocket frames sent together with the handshake to the browser", async () => {
    const { server, port } = await startApp();
    server.on("upgrade", (_request, upgraded) => {
      upgraded.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\nhello");
      upgraded.on("data", (chunk: Buffer) => upgraded.write(`echo:${chunk}`));
      upgraded.on("error", () => undefined);
    });
    await createManager().share(port);
    const client = net.connect(forwarderPort(), "127.0.0.1");
    cleanups.push(() => client.destroy());
    let received = "";
    const until = (text: string) => new Promise<void>((resolve) => {
      const check = () => { if (received.includes(text)) resolve(); };
      client.on("data", check);
      check();
    });
    client.on("data", (chunk) => { received += chunk; });
    client.write("GET /hmr HTTP/1.1\r\nhost: x\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n");
    await until("hello");
    client.write("ping");
    await until("echo:ping");
  });

  it("opens one share for repeated and simultaneous clicks, and stops it with the runner", async () => {
    const { port } = await startApp();
    const manager = createManager();
    const [first, second] = await Promise.all([manager.share(port), manager.share(port)]);
    expect(await manager.share(port)).toEqual(first);
    expect(second).toEqual(first);
    expect(serveCalls()).toHaveLength(1);
    const shared = forwarderPort();
    manager.closeAll();
    await expect(request(shared, "/", {})).rejects.toThrow();
  });

  it("moves to the next port when Tailscale already uses the first", async () => {
    const { port } = await startApp();
    fs.writeFileSync(path.join(root, "taken"), "");
    await createManager().share(port);
    const ports = serveCalls().map((line) => Number(line.match(/--https=(\d+)/)![1]));
    expect(ports).toHaveLength(2);
    expect(ports[1]).toBeGreaterThan(ports[0]);
  });

  it("explains each reason a port cannot be shared", async () => {
    const { server, port } = await startApp();
    await expect(createManager([]).share(port)).rejects.toMatchObject({ code: "local_port.tailscale_unavailable" });
    await expect(createManager().share(0)).rejects.toMatchObject({ code: "local_port.invalid" });

    const guarded = createManager();
    guarded.configure({ getReservedPorts: () => [port] });
    await expect(guarded.share(port)).rejects.toMatchObject({ code: "local_port.reserved" });

    fs.writeFileSync(path.join(root, "denied"), "");
    await expect(createManager().share(port)).rejects.toMatchObject({
      code: "local_port.share_failed",
      message: expect.stringContaining("Access denied"),
    });

    await new Promise((resolve) => server.close(resolve));
    await expect(createManager().share(port)).rejects.toMatchObject({ code: "local_port.not_listening" });
  });

  it("never publishes on the server's own port number", () => {
    expect(publicPortCandidates(5173)[0]).toBe(25173);
    for (const port of [80, 5173, 45_535, 45_536, 65_535]) {
      const candidates = publicPortCandidates(port);
      expect(candidates).not.toContain(port);
      expect(candidates.every((candidate) => candidate > 1024 && candidate <= 65_535)).toBe(true);
    }
  });
});
