import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentRuntimeManager } from "@/server/agent-runtime/manager";
import { getEventCursor, getNamedEventsSince } from "@/server/events/named-events";

const requestedModel = "refuseless/kimi-k3.1-pro-abliterated";
const defaultModel = "opencode/subq-savant-1.4-free";
const directories: string[] = [];
const fixture = `#!/usr/bin/env node
import fs from 'node:fs';
let buffer = '';
let current = process.env.PROVIDER_CURRENT_MODEL;
function configOptions() {
  return process.env.PROVIDER_BEHAVIOR === 'missing' ? [] : [{
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current,
    options: [current, '${requestedModel}'].map(value => ({value, name: value})),
  }];
}
function reply(id, result) { process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, result})+'\\n'); }
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  const lines = buffer.split('\\n'); buffer = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    fs.appendFileSync(process.env.PROVIDER_LOG, JSON.stringify(request)+'\\n');
    if (request.method === 'initialize') reply(request.id, {protocolVersion:1, agentCapabilities:{loadSession:true}});
    if (request.method === 'session/new' || request.method === 'session/load' || request.method === 'session/resume') reply(request.id, {sessionId:'fixture-session', configOptions:configOptions()});
    if (request.method === 'session/set_config_option') {
      if (process.env.PROVIDER_BEHAVIOR === 'error') {
        process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:request.id,error:{code:-32602,message:'Model unavailable'}})+'\\n');
      } else {
        if (process.env.PROVIDER_BEHAVIOR !== 'ignore') current = request.params.value;
        reply(request.id, process.env.PROVIDER_BEHAVIOR === 'unconfirmed' ? {} : {configOptions:configOptions()});
      }
    }
    if (request.method === 'session/prompt') reply(request.id, {stopReason:'end_turn'});
  }
});
`;

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function runWorker(behavior = "confirm", options: { current?: string; resume?: boolean; prewarm?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "omni-opencode-model-"));
  directories.push(directory);
  const command = join(directory, "opencode");
  // .mjs keeps this executable fixture on ES module imports.
  const executable = join(directory, "provider.mjs");
  writeFileSync(executable, fixture, { mode: 0o755 });
  writeFileSync(command, `#!/bin/sh\nexec '${process.execPath}' '${executable}' "$@"\n`, { mode: 0o755 });
  const log = join(directory, "requests.jsonl");
  const manager = new AgentRuntimeManager({ env: {
    ...process.env,
    PATH: `${directory}:${dirname(process.execPath)}:/usr/bin:/bin`,
    OMNIHARNESS_RUNTIME_DISABLE_LOGIN_PATH: "1", OMNIHARNESS_RESOURCE_GUARD: "0", OMNIHARNESS_MEMORY_TRACE: "0",
    PROVIDER_LOG: log, PROVIDER_CURRENT_MODEL: options.current ?? defaultModel, PROVIDER_BEHAVIOR: behavior,
  } });
  const cursor = getEventCursor();
  let status;
  let error: unknown;
  try {
    if (options.prewarm) await manager.prewarmWorker({ type: "opencode", cwd: directory, model: requestedModel });
    status = await manager.startAgent({ type: "opencode", name: "model-pin-worker", cwd: directory, model: requestedModel,
      ...(options.prewarm ? {} : {command}),
      ...(options.resume ? { resumeSessionId: "fixture-session" } : {}),
    });
    await manager.askAgent("model-pin-worker", "Reply OK.");
  } catch (caught) { error = caught; }
  finally {
    await manager.stopAgent("model-pin-worker");
    if (options.prewarm && status) {
      await vi.waitFor(async () => {
        expect((await manager.prewarmWorker({ type: "opencode", cwd: directory, model: requestedModel })).size).toBe(1);
      });
    }
    manager.shutdownPools();
  }
  return { status, error, requests: readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    events: getNamedEventsSince(cursor).events.map(entry => entry.event) };
}

describe("OpenCode exact model selection", () => {
  for (const mode of ["fresh", "resume", "prewarm"]) {
    it(`applies and verifies Kimi before prompting a ${mode} session`, async () => {
      const result = await runWorker("confirm", { resume: mode === "resume", prewarm: mode === "prewarm" });
      expect(result.error).toBeUndefined();
      expect(result.status).toMatchObject({ requestedModel, effectiveModel: requestedModel, modelStatus: "effective" });
      const change = result.requests.findIndex(request => request.method === "session/set_config_option" && request.params.value === requestedModel);
      const prompt = result.requests.findIndex(request => request.method === "session/prompt");
      expect(change).toBeGreaterThan(-1);
      expect(prompt).toBeGreaterThan(change);
      expect(result.events).toContainEqual(expect.objectContaining({kind:"worker.model_pinned",selectedModel:requestedModel}));
    });
  }

  for (const behavior of ["ignore", "unconfirmed", "missing", "error"]) {
    it(`refuses to prompt when the provider model selection is ${behavior}`, async () => {
      const result = await runWorker(behavior);
      expect(result.error).toBeDefined();
      expect(result.status).toBeUndefined();
      expect(result.requests.some(request => request.method === "session/prompt")).toBe(false);
      expect(result.events).toContainEqual(expect.objectContaining({kind:"worker.model_pin_failed",requestedModel}));
      expect(result.events).toContainEqual(expect.objectContaining({kind:"error.surfaced",workerId:"model-pin-worker"}));
    });
  }

  it("keeps an already confirmed exact model without switching", async () => {
    const result = await runWorker("confirm", {current:requestedModel});
    expect(result.error).toBeUndefined();
    expect(result.status?.effectiveModel).toBe(requestedModel);
    expect(result.requests.some(request => request.method === "session/set_config_option")).toBe(false);
  });
});
