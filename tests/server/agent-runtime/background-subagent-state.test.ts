/**
 * A background sub-agent keeps calling tools after Claude's own turn ended.
 * Those calls used to mark the session as working, with no turn result left to
 * end it. Every later message was refused with "Agent is busy", and
 * interrupting did not help (session 8e83b7b41a40 was stuck for 34 minutes).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AgentRuntimeManager } from "@/server/agent-runtime/manager";
import { __resetNamedEventsForTests } from "@/server/events/named-events";

const tempDirs: string[] = [];
const managers: AgentRuntimeManager[] = [];

afterEach(() => {
  for (const manager of managers.splice(0)) {
    for (const record of manager.agents.values()) record.child.kill("SIGTERM");
    manager.shutdownPools();
  }
  __resetNamedEventsForTests();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const prelude = `#!/usr/bin/env node
process.stdin.setEncoding('utf8');
let buffer = '';
let prompts = 0;
function write(message) { process.stdout.write(JSON.stringify(message) + '\\n'); }
function update(update) {
  write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-1', update } });
}
function toolCall(id, parentToolUseId) {
  update({
    sessionUpdate: 'tool_call', toolCallId: id, title: 'Terminal', kind: 'execute', status: 'pending',
    _meta: { claudeCode: { toolName: 'Bash', ...(parentToolUseId ? { parentToolUseId } : {}) } },
  });
}
function say(text) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }
function result() { update({ sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.01, currency: 'USD' } }); }
function respond(message, value) { write({ jsonrpc: '2.0', id: message.id, result: value }); }
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\\r?\\n/g);
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      respond(message, { protocolVersion: 1, agentCapabilities: { _meta: { claudeCode: { promptQueueing: true } } } });
    } else if (message.method === 'session/new') {
      respond(message, { sessionId: 'session-1' });
    } else {
      handle(message);
    }
  }
});
`;

// The turn ends, then `afterTurn` runs with no prompt in flight.
function afterTurnScript(afterTurn: string) {
  return `${prelude}
function handle(message) {
  if (message.method !== 'session/prompt') return;
  prompts += 1;
  say('Answer ' + prompts + '.');
  result();
  respond(message, { stopReason: 'end_turn' });
  if (prompts === 1) setTimeout(() => { ${afterTurn} }, 30);
}
`;
}

// A notification turn absorbs the prompt while a sub-agent keeps working.
const absorbedWithSubagentScript = `${prelude}
function handle(message) {
  if (message.method !== 'session/prompt') return;
  setTimeout(() => { say('Absorbed answer.'); result(); }, 20);
  setTimeout(() => toolCall('sub-1', 'agent-tool-1'), 60);
}
`;

async function startFakeAgent(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "omni-background-subagent-"));
  tempDirs.push(dir);
  const command = join(dir, "acp.js");
  writeFileSync(command, script, { mode: 0o755 });
  const manager = new AgentRuntimeManager({
    env: {
      ...process.env,
      // Keep the launch away from the real OpenCode logins on this machine.
      HOME: dir,
      OMNIHARNESS_RUNTIME_SWEEP_INTERVAL_MS: "10000",
      OMNIHARNESS_AGENT_IDLE_TIMEOUT_MS: "999999",
      OMNIHARNESS_MEMORY_TRACE: "0",
      OMNIHARNESS_ABSORBED_PROMPT_QUIET_MS: "200",
    } as Record<string, string>,
  });
  managers.push(manager);
  await manager.startAgent({ type: "opencode", name: "worker", cwd: dir, command, args: [] });
  return { manager, record: manager.agents.get("worker")! };
}

function sawToolCall(record: { outputEntries: Array<{ toolCallId?: string | null }> }, id: string) {
  return vi.waitFor(() => {
    expect(record.outputEntries.some((entry) => entry.toolCallId === id)).toBe(true);
  }, { timeout: 5_000 });
}

describe("background sub-agent activity", () => {
  it("leaves the session idle and ready for the next message", async () => {
    const { manager, record } = await startFakeAgent(afterTurnScript("toolCall('sub-1', 'agent-tool-1')"));
    await manager.askAgent("worker", "Start a background sub-agent");
    await sawToolCall(record, "sub-1");

    expect(record.state).toBe("idle");
    const reply = await manager.askAgent("worker", "I approve the plan");
    expect(reply.response).toContain("Answer 2.");
  });

  // 9c64c414ea49: Claude compacted the idle conversation an hour after its turn.
  // The session then read as busy until the stuck-worker reaper killed it.
  it("stays idle while Claude compacts an idle conversation", async () => {
    const { manager, record } = await startFakeAgent(afterTurnScript(`
      update({ sessionUpdate: 'tool_call', toolCallId: 'compact-1', title: 'Compact conversation', kind: 'think',
        status: 'in_progress', _meta: { claudeCode: { toolName: 'compact' } } });
    `));
    await manager.askAgent("worker", "Go");
    await sawToolCall(record, "compact-1");

    expect(record.state).toBe("idle");
    const reply = await manager.askAgent("worker", "Hello");
    expect(reply.response).toContain("Answer 2.");
  });

  it("still reads a turn Claude starts itself as working", async () => {
    const { manager, record } = await startFakeAgent(afterTurnScript("toolCall('main-1')"));
    await manager.askAgent("worker", "Go");
    await sawToolCall(record, "main-1");

    expect(record.state).toBe("working");
    await expect(manager.askAgent("worker", "Hello")).rejects.toThrow(/agent is busy/i);
  });

  it("accepts a message after an interrupt that no turn result follows", async () => {
    const { manager, record } = await startFakeAgent(afterTurnScript("toolCall('main-1')"));
    await manager.askAgent("worker", "Go");
    await sawToolCall(record, "main-1");

    await manager.cancelAgentTurn("worker");

    expect(record.state).toBe("idle");
    const reply = await manager.askAgent("worker", "Hello");
    expect(reply.response).toContain("Answer 2.");
  });

  it("settles an absorbed prompt while a sub-agent keeps working", async () => {
    const { manager, record } = await startFakeAgent(absorbedWithSubagentScript);
    const reply = await Promise.race([
      manager.askAgent("worker", "What is 2 + 2?"),
      new Promise<null>((resolve) => { setTimeout(() => resolve(null), 3_000); }),
    ]);
    expect(reply?.response).toContain("Absorbed answer.");
    expect(record.promptInFlight).toBe(false);
  });
});
