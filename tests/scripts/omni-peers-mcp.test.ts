import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";

const scriptPath = path.resolve(__dirname, "../../scripts/omni-peers-mcp.mjs");

type Recorded = { method: string; url: string; authorization: string | undefined; body: string };

async function startFakeRunner(handler: (request: Recorded) => { status: number; body: unknown }) {
  const recorded: Recorded[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = { method: req.method ?? "", url: req.url ?? "", authorization: req.headers.authorization, body };
      recorded.push(request);
      const response = handler(request);
      res.statusCode = response.status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(response.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, recorded, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function startMcp(env: Record<string, string>) {
  const child = spawn(process.execPath, [scriptPath], { env: { PATH: process.env.PATH ?? "", ...env } });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as { id: number };
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  });
  let nextId = 1;
  const request = (method: string, params?: unknown) => new Promise<Record<string, unknown>>((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return { child, request };
}

describe("omni-peers MCP server", () => {
  let server: Server | null = null;
  let child: ChildProcessWithoutNullStreams | null = null;

  afterEach(async () => {
    child?.kill();
    child = null;
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = null;
  });

  it("speaks MCP and forwards tool calls to the runner with its token", async () => {
    const runner = await startFakeRunner((request) => request.url === "/api/agent-peers"
      ? { status: 200, body: { self: { id: "run-a" }, peers: [{ id: "run-b", title: "Codex side", agent: "codex", model: "gpt-5.5", state: "idle" }] } }
      : { status: 200, body: { ok: true, to: "run-b", title: "Codex side" } });
    server = runner.server;
    const mcp = startMcp({ OMNIHARNESS_PEER_URL: runner.origin, OMNIHARNESS_PEER_TOKEN: "secret" });
    child = mcp.child;

    const init = await mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "omni-peers" } });
    mcp.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const tools = await mcp.request("tools/list");
    expect((tools.result as { tools: Array<{ name: string }> }).tools.map((tool) => tool.name)).toEqual(["list_peers", "send_message"]);

    const list = await mcp.request("tools/call", { name: "list_peers", arguments: {} });
    const listText = (list.result as { content: Array<{ text: string }> }).content[0].text;
    expect(listText).toContain("id: run-b");
    expect(listText).toContain("codex (gpt-5.5)");

    const send = await mcp.request("tools/call", { name: "send_message", arguments: { to: "run-b", message: "Run the tests" } });
    expect(send.result).toMatchObject({ content: [{ type: "text", text: expect.stringContaining("Message accepted") }] });
    expect(send.result).not.toHaveProperty("isError");

    expect(runner.recorded.map((request) => [request.method, request.url, request.authorization])).toEqual([
      ["GET", "/api/agent-peers", "Bearer secret"],
      ["POST", "/api/agent-peers/messages", "Bearer secret"],
    ]);
    expect(JSON.parse(runner.recorded[1].body)).toEqual({ to: "run-b", message: "Run the tests" });
  });

  it("reports runner refusals as tool errors the agent can read", async () => {
    const runner = await startFakeRunner(() => ({ status: 403, body: { error: { code: "target_other_project", message: "Peers can only message sessions in the same project." } } }));
    server = runner.server;
    const mcp = startMcp({ OMNIHARNESS_PEER_URL: runner.origin, OMNIHARNESS_PEER_TOKEN: "secret" });
    child = mcp.child;
    const result = await mcp.request("tools/call", { name: "send_message", arguments: { to: "x", message: "hi" } });
    expect(result.result).toEqual({
      content: [{ type: "text", text: "Peers can only message sessions in the same project." }],
      isError: true,
    });
  });

  it("explains itself when launched outside OmniHarness", async () => {
    const mcp = startMcp({});
    child = mcp.child;
    const result = await mcp.request("tools/call", { name: "list_peers", arguments: {} });
    expect(result.result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("not launched by OmniHarness") }] });
    const unknown = await mcp.request("resources/read", {});
    expect(unknown.error).toMatchObject({ code: -32601 });
  });
});
