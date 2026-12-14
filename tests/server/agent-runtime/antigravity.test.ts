import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentRuntimeManager } from "@/server/agent-runtime/manager";
import { findAntigravityModelOption, parseAntigravityModels, readAntigravityModel } from "@/server/agent-runtime/antigravity";
import { getEventCursor, getNamedEventsSince } from "@/server/events/named-events";
import { isPermissionModeForWorker, resolveNativeSessionMode } from "@/shared/worker-permission-modes";
import { normalizeWorkerType } from "@/shared/worker-types";

const requestedModel = "gemini-4-hydrogen-medium";
const defaultModel = "gemini-4-neon-xhigh";
const directories: string[] = [];

// Stands in for `agy acp`: logs argv and every JSON-RPC frame, exposes the
// model picker under a non-"model" id (the docs do not name it), splits a
// listed id like `gemini-4-neon-xhigh` into base model plus thought_level
// the way agy 1.5 does, and asks for one tool permission during the prompt.
const fixture = `#!/usr/bin/env node
import fs from 'node:fs';
fs.appendFileSync(process.env.PROVIDER_LOG, JSON.stringify({argv: process.argv.slice(2)})+'\\n');
let buffer = '';
const levels = ['low', 'medium', 'high', 'xhigh'];
let current, level;
function select(value) {
  const match = value.match(/^(.*)-(low|medium|high|xhigh)$/);
  current = match ? match[1] : value;
  if (match) level = match[2];
}
select(process.env.PROVIDER_CURRENT_MODEL);
let pendingPrompt = null;
function configOptions() {
  return [{
    id: 'agy_model', name: 'Model', category: 'model', type: 'select', currentValue: current,
    options: ['gemini-4-neon', 'gemini-4-hydrogen'].map(value => ({value, name: value})),
  }, {
    id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: level,
    options: levels.map(value => ({value, name: value})),
  }];
}
function send(message) { process.stdout.write(JSON.stringify({jsonrpc:'2.0', ...message})+'\\n'); }
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split('\\n'); buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    fs.appendFileSync(process.env.PROVIDER_LOG, JSON.stringify(message)+'\\n');
    if (message.id === 'perm-1' && !message.method) {
      send({id: pendingPrompt, result: {stopReason: 'end_turn'}});
      continue;
    }
    if (message.method === 'initialize') send({id: message.id, result: {protocolVersion: 1, agentCapabilities: {loadSession: true}}});
    if (message.method === 'session/new') send({id: message.id, result: {sessionId: 'agy-session', configOptions: configOptions()}});
    if (message.method === 'session/set_config_option') {
      if (message.params.configId === 'agy_model') select(message.params.value);
      send({id: message.id, result: {configOptions: configOptions()}});
    }
    if (message.method === 'session/set_mode') send({id: message.id, error: {code: -32601, message: 'Method not found'}});
    if (message.method === 'session/prompt') {
      pendingPrompt = message.id;
      send({id: 'perm-1', method: 'session/request_permission', params: {
        sessionId: 'agy-session',
        toolCall: {toolCallId: 'tool-1', title: 'Run tests', kind: 'execute', status: 'pending'},
        options: [
          {optionId: 'allow', name: 'Allow', kind: 'allow_once'},
          {optionId: 'reject', name: 'Reject', kind: 'reject_once'},
        ],
      }});
    }
  }
});
`;

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function runWorker(options: { mode: string; model?: string; effort?: string }) {
  const directory = mkdtempSync(join(tmpdir(), "omni-antigravity-"));
  directories.push(directory);
  const executable = join(directory, "provider.mjs");
  writeFileSync(executable, fixture, { mode: 0o755 });
  // Named `agy` on PATH so the default Antigravity launch path is exercised.
  writeFileSync(join(directory, "agy"), `#!/bin/sh\nexec '${process.execPath}' '${executable}' "$@"\n`, { mode: 0o755 });
  const log = join(directory, "requests.jsonl");
  const manager = new AgentRuntimeManager({ env: {
    ...process.env,
    PATH: `${directory}:${dirname(process.execPath)}:/usr/bin:/bin`,
    OMNIHARNESS_RUNTIME_DISABLE_LOGIN_PATH: "1", OMNIHARNESS_RESOURCE_GUARD: "0", OMNIHARNESS_MEMORY_TRACE: "0",
    PROVIDER_LOG: log, PROVIDER_CURRENT_MODEL: defaultModel,
  } });
  const cursor = getEventCursor();
  let status;
  try {
    status = await manager.startAgent({
      type: "antigravity",
      name: "agy-worker",
      cwd: directory,
      mode: options.mode,
      effort: options.effort,
      ...(options.model ? { model: options.model } : {}),
    });
    if (options.mode === "full-access") {
      await manager.askAgent("agy-worker", "Run the tests.");
    }
  } finally {
    await manager.stopAgent("agy-worker");
    manager.shutdownPools();
  }
  const frames = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { status, frames, events: getNamedEventsSince(cursor).events.map((entry) => entry.event) };
}

describe("Antigravity worker type", () => {
  it("normalizes agy aliases and enforces both permission modes in OmniHarness", () => {
    expect(normalizeWorkerType("agy")).toBe("antigravity");
    expect(normalizeWorkerType("Google-Antigravity")).toBe("antigravity");
    expect(isPermissionModeForWorker("antigravity", "full-access")).toBe(true);
    expect(isPermissionModeForWorker("antigravity", "default")).toBe(true);
    expect(isPermissionModeForWorker("antigravity", "plan")).toBe(false);
    expect(resolveNativeSessionMode("antigravity", "full-access")).toBeNull();
    expect(resolveNativeSessionMode("antigravity", "default")).toBeNull();
  });

  it("finds the model picker by id or by ACP category", () => {
    expect(findAntigravityModelOption([{ id: "model", currentValue: "a" }])?.currentValue).toBe("a");
    expect(findAntigravityModelOption([{ id: "thinking" }, { id: "x", category: "model", currentValue: "b" }])?.currentValue).toBe("b");
    expect(findAntigravityModelOption([{ id: "thinking", category: "thought_level" }])).toBeNull();
  });

  it("reads a split model and thought_level back as the listed id", () => {
    const options = [
      { id: "model", category: "model", currentValue: "gemini-4-neon" },
      { id: "thought_level", category: "thought_level", currentValue: "xhigh" },
    ];
    expect(readAntigravityModel(options)).toBe("gemini-4-neon-xhigh");
    expect(readAntigravityModel(options, "gemini-4-neon-xhigh")).toBe("gemini-4-neon-xhigh");
    expect(readAntigravityModel(options, "gemini-4-neon")).toBe("gemini-4-neon");
    expect(readAntigravityModel(options, "gemini-4-neon-high")).toBe("gemini-4-neon-xhigh");
    expect(readAntigravityModel([{ id: "model", currentValue: "gemini-pro-orchestrator" }])).toBe("gemini-pro-orchestrator");
  });

  it("parses `agy models` output as JSON or one identifier per line", () => {
    expect(parseAntigravityModels("Available models:\n  gemini-4-neon-xhigh   Gemini 4 Neon\n- gemini-3.1-pro\n\u001b[2mclaude-opus-5-5\u001b[0m\n")
      .map((model) => model.value)).toEqual(["gemini-4-neon-xhigh", "gemini-3.1-pro", "claude-opus-5-5"]);
    expect(parseAntigravityModels(JSON.stringify([{ id: "gemini-4-argon-low", displayName: "Gemini 4 Argon" }, "gemini-3-flash"])))
      .toEqual([
        { value: "gemini-4-argon-low", label: "Gemini 4 Argon" },
        { value: "gemini-3-flash", label: "gemini-3-flash" },
      ]);
  });

  it("launches `agy acp`, pins the requested model, and auto-approves permissions in full access", async () => {
    const result = await runWorker({ mode: "full-access", model: requestedModel });
    expect(result.frames[0].argv.slice(0, 2)).toEqual(["acp", "--add-dir"]);
    expect(result.status).toMatchObject({ requestedModel, effectiveModel: requestedModel });
    const change = result.frames.findIndex((frame) => frame.method === "session/set_config_option");
    const prompt = result.frames.findIndex((frame) => frame.method === "session/prompt");
    expect(result.frames[change].params).toMatchObject({ configId: "agy_model", value: requestedModel });
    expect(prompt).toBeGreaterThan(change);
    expect(result.frames.some((frame) => frame.method === "session/set_mode")).toBe(false);
    const permissionReply = result.frames.find((frame) => frame.id === "perm-1" && !frame.method);
    expect(permissionReply?.result?.outcome).toMatchObject({ outcome: "selected", optionId: "allow" });
    expect(result.events).toContainEqual(expect.objectContaining({ kind: "worker.model_pinned", selectedModel: requestedModel }));
  });

  it("changes only the thinking level on an already selected model before prompting", async () => {
    const result = await runWorker({ mode: "full-access", model: "gemini-4-neon", effort: "Low" });
    const change = result.frames.findIndex(frame => frame.method === "session/set_config_option");
    expect(result.frames[change].params).toMatchObject({ configId: "agy_model", value: "gemini-4-neon-low" });
    expect(result.frames.findIndex(frame => frame.method === "session/prompt")).toBeGreaterThan(change);
    expect(result.status).toMatchObject({ effectiveModel: "gemini-4-neon", effectiveEffort: "low" });
  });

  it("starts in manual mode without sending session/set_mode or switching models", async () => {
    const result = await runWorker({ mode: "default" });
    expect(result.frames.some((frame) => frame.method === "session/set_mode")).toBe(false);
    expect(result.frames.some((frame) => frame.method === "session/set_config_option")).toBe(false);
  });
});
