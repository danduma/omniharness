#!/usr/bin/env node
// OmniHarness peer messaging, as a dependency-free stdio MCP server.
//
// OmniHarness adds this server to every agent session it launches (Claude,
// Codex, ...). It lets an agent list the other live sessions in the same
// project and send one of them a message. The runner does the delivery; this
// process only translates MCP tool calls into runner HTTP requests, carrying
// the per-process token the runtime put in its environment.

import { createInterface } from "node:readline";

const SERVER_NAME = "omni-peers";
const SERVER_VERSION = "1.0.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const REQUEST_TIMEOUT_MS = 30_000;

const runnerUrl = (process.env.OMNIHARNESS_PEER_URL ?? "").replace(/\/+$/, "");
const token = process.env.OMNIHARNESS_PEER_TOKEN ?? "";

const INSTRUCTIONS = [
  "Talk to other AI agent sessions (Claude, Codex, and others) working in this same project under OmniHarness.",
  "Call list_peers to see who is running, then send_message with a peer's id.",
  "Messages from other agents arrive in your conversation as <peer-message from_conversation=\"ID\" ...>...</peer-message>.",
  "To answer one, call send_message with to set to its from_conversation id; a plain reply in your own transcript is not delivered to them.",
  "Replies arrive later as a new message, so do not poll or wait for them.",
].join(" ");

const TOOLS = [
  {
    name: "list_peers",
    description: "List the other agent sessions currently running in this project (any CLI: Claude, Codex, ...). Returns each peer's id, conversation title, agent type, model and state (working or idle). Use an id with send_message.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { title: "List peer agents", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "send_message",
    description: "Send a message to another agent session in this project. If the session is idle, the message wakes it with a new turn. If it is busy, the message joins its current turn when possible and otherwise waits for that turn to end. Returns once the message is accepted, not when the peer answers. Any reply comes back to you later as a <peer-message>.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Peer id from list_peers, or the from_conversation id of a <peer-message> you received." },
        message: { type: "string", description: "The message. Make it self-contained: the peer cannot see your conversation." },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
    annotations: { title: "Message a peer agent", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  write({ jsonrpc: "2.0", id, result });
}

function replyError(id, code, message) {
  write({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callRunner(pathname, init = {}) {
  if (!runnerUrl || !token) {
    throw new Error("omni-peers is not configured: this session was not launched by OmniHarness.");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${runnerUrl}${pathname}`, {
      ...init,
      signal: controller.signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
    });
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = payload?.error?.message ?? `OmniHarness returned HTTP ${response.status}.`;
      throw new Error(message);
    }
    return payload;
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("OmniHarness did not respond in time.");
    if (error instanceof TypeError) throw new Error(`Could not reach OmniHarness at ${runnerUrl}: ${error.message}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function describePeer(peer) {
  const title = peer.title ? `"${peer.title}"` : "(untitled)";
  const agent = peer.model ? `${peer.agent} (${peer.model})` : peer.agent;
  return `- id: ${peer.id}\n  title: ${title}\n  agent: ${agent}\n  state: ${peer.state}`;
}

async function callTool(name, args) {
  if (name === "list_peers") {
    const payload = await callRunner("/api/agent-peers");
    const peers = Array.isArray(payload?.peers) ? payload.peers : [];
    const self = payload?.self?.id ? `Your conversation id: ${payload.self.id}\n\n` : "";
    if (peers.length === 0) return textResult(`${self}No other agent sessions are running in this project right now.`);
    return textResult(`${self}${peers.length} peer${peers.length === 1 ? "" : "s"} in this project:\n${peers.map(describePeer).join("\n")}`);
  }
  if (name === "send_message") {
    const payload = await callRunner("/api/agent-peers/messages", {
      method: "POST",
      body: JSON.stringify({ to: args?.to, message: args?.message }),
    });
    const label = payload?.title ? `"${payload.title}" (${payload.to})` : payload?.to ?? String(args?.to);
    return textResult(`Message accepted for ${label}. If that session is busy it may only see it when its current turn ends; any reply will arrive as a <peer-message>.`);
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
}

async function handle(message) {
  const { id, method, params } = message ?? {};
  const isRequest = id !== undefined && id !== null;
  if (typeof method !== "string") {
    if (isRequest) replyError(id, -32600, "Invalid request");
    return;
  }
  if (!isRequest) return; // notifications (initialized, cancelled, ...) need no answer
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      reply(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
      return;
    }
    case "ping":
      reply(id, {});
      return;
    case "tools/list":
      reply(id, { tools: TOOLS });
      return;
    case "tools/call": {
      try {
        reply(id, await callTool(params?.name, params?.arguments ?? {}));
      } catch (error) {
        if (error?.rpcCode) {
          replyError(id, error.rpcCode, error.message);
        } else {
          reply(id, textResult(error instanceof Error ? error.message : String(error), true));
        }
      }
      return;
    }
    case "resources/list":
      reply(id, { resources: [] });
      return;
    case "prompts/list":
      reply(id, { prompts: [] });
      return;
    default:
      replyError(id, -32601, `Method not found: ${method}`);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const batch = Array.isArray(message) ? message : [message];
  for (const item of batch) {
    void handle(item).catch((error) => {
      process.stderr.write(`[omni-peers] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    });
  }
});
lines.on("close", () => process.exit(0));
