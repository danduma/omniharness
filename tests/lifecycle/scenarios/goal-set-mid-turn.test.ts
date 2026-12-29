/**
 * Reproduces session 9c64c414ea49: the user set a goal while Claude was still
 * answering, went away, and came back 13 hours later to find it never started.
 *
 * The runtime opens the ask stream before it checks whether the agent is busy,
 * so the refusal arrived after the runner had already recorded the goal as
 * delivered. Nothing sent it again: not the end of the turn, not the sweep,
 * and not the resumed session.
 *
 * Runs the real bridge client against a real runtime and a fake agent process,
 * because the bug lived in the order of events on that stream.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import type { Server } from "http";
import { tmpdir } from "os";
import { join } from "path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runtimePort } = await vi.hoisted(async () => {
  const { createServer } = await import("net");
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
  process.env.OMNIHARNESS_BRIDGE_URL = `http://127.0.0.1:${port}`;
  return { runtimePort: port };
});

import { db } from "@/server/db";
import { artifactStreams, executionEvents, runGoalOperations, runGoalOutbox, runGoals, runs, workers } from "@/server/db/schema";
import { createAgentRuntimeServer } from "@/server/agent-runtime/http";
import { askAgent, getAgent } from "@/server/bridge-client";
import { __resetNamedEventsForTests } from "@/server/events/named-events";
import { deliverPendingGoalControls } from "@/server/runs/goal-control-delivery";
import { __resetGoalContinuationForTests } from "@/server/runs/goal-worker-continuation";
import { goalRouteModule } from "@/../tests/helpers/runtime-routes";
import { startLifecycleHarness, type LifecycleServer } from "../harness/server";
import { clearLifecycleSchema, seedDirectRun } from "../harness/fixtures";

const OBJECTIVE = "make this a full professional app";

/** Holds its first turn open until `release` exists, and logs every prompt. */
const fakeAgentScript = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const dir = __dirname;
process.stdin.setEncoding('utf8');
let buffer = '';
function write(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function update(update) { write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-1', update } }); }
function finish(message, text) {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  write({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
}
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\\r?\\n/g);
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      write({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (message.method === 'session/new') {
      write({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-1' } });
      setTimeout(() => update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'goal', description: 'Set a goal' }] }), 10);
    } else if (message.method === 'session/prompt') {
      const text = message.params.prompt.map((block) => block.text ?? '').join('');
      fs.appendFileSync(path.join(dir, 'prompts.log'), text + '\\n');
      if (text.startsWith('/goal')) { finish(message, 'Goal set.'); continue; }
      const timer = setInterval(() => {
        if (!fs.existsSync(path.join(dir, 'release'))) return;
        clearInterval(timer);
        finish(message, 'Built.');
      }, 20);
    }
  }
});
`;

let dir: string;
let runtime: Server;
let server: LifecycleServer;

async function clearState() {
  await db.delete(runGoalOutbox);
  await db.delete(runGoalOperations);
  await db.delete(runGoals);
  await db.delete(executionEvents);
  await db.delete(artifactStreams);
  await clearLifecycleSchema();
}

beforeEach(async () => {
  __resetNamedEventsForTests();
  __resetGoalContinuationForTests();
  await clearState();
  dir = mkdtempSync(join(tmpdir(), "omni-goal-mid-turn-"));
  writeFileSync(join(dir, "agent.js"), fakeAgentScript, { mode: 0o755 });
  runtime = createAgentRuntimeServer({
    env: { ...process.env, HOME: dir, OMNIHARNESS_RUNTIME_DISABLE_LOGIN_PATH: "1" } as Record<string, string>,
  });
  await new Promise<void>((resolve) => { runtime.listen(runtimePort, "127.0.0.1", () => resolve()); });
  server = await startLifecycleHarness({ routes: [{ pattern: "/api/runs/:id/goal", module: goalRouteModule }] });
});

afterEach(async () => {
  await server.stop();
  runtime.closeAllConnections();
  await new Promise<void>((resolve) => { runtime.close(() => resolve()); });
  await clearState();
  rmSync(dir, { recursive: true, force: true });
});

function goalPrompts() {
  const log = join(dir, "prompts.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("/goal")) : [];
}

describe("lifecycle — a goal set while the agent is mid-turn", () => {
  it("starts once the turn ends, without the user pressing retry", async () => {
    const { runId } = await seedDirectRun();
    const workerId = `${runId}-worker-1`;
    const spawned = await fetch(`http://127.0.0.1:${runtimePort}/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "custom", command: join(dir, "agent.js"), cwd: dir, name: workerId }),
    });
    expect(spawned.status).toBe(201);
    const now = new Date();
    await db.insert(workers).values({
      id: workerId, runId, type: "claude", status: "working", cwd: dir, workerNumber: 1,
      bridgeSessionId: "session-1", createdAt: now, updatedAt: now,
    });
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, runId));

    const turn = askAgent(workerId, "build everything");
    await vi.waitFor(async () => expect((await getAgent(workerId)).state).toBe("working"));

    const put = await fetch(`${server.baseUrl}/api/runs/${runId}/goal`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goalId: "goal-1", expectedRevision: 0, operationId: "op-1", objective: OBJECTIVE }),
    });
    expect(put.status).toBe(200);
    expect(goalPrompts()).toEqual([]);
    // The agent refused it, so it must not be recorded as delivered.
    const refused = await db.select().from(runGoals).where(eq(runGoals.runId, runId)).get();
    expect(refused?.controlMethod).toBeNull();

    // While the turn runs there is nothing to do yet.
    await deliverPendingGoalControls();
    expect(goalPrompts()).toEqual([]);

    // The turn ends the ordinary way: its sender settles the run as done.
    writeFileSync(join(dir, "release"), "");
    await turn;
    await db.update(workers).set({ status: "idle" }).where(eq(workers.id, workerId));
    await db.update(runs).set({ status: "done" }).where(eq(runs.id, runId));

    await deliverPendingGoalControls();
    await vi.waitFor(() => expect(goalPrompts()).toEqual([`/goal ${OBJECTIVE}`]));
    const delivered = await db.select().from(runGoals).where(eq(runGoals.runId, runId)).get();
    expect(delivered?.controlMethod).toContain("slash");

    // Delivered once, not on every sweep.
    await vi.waitFor(async () => expect((await getAgent(workerId)).state).toBe("idle"));
    await deliverPendingGoalControls();
    expect(goalPrompts()).toHaveLength(1);
  });
});
