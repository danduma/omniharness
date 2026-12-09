import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { plans, runs, workers } from "@/server/db/schema";
import {
  AgentPeerError,
  listAgentPeers,
  resolveAgentPeerCaller,
  sendAgentPeerMessage,
  setAgentPeerDependenciesForTests,
} from "@/server/agent-peers/service";
import { parsePeerMessageEnvelope } from "@/lib/agent-communication";
import { __resetNamedEventsForTests, getNamedEventsSince } from "@/server/events/named-events";

const planId = randomUUID();
const createdRunIds: string[] = [];

async function createConversation(options: {
  projectPath: string;
  type?: string;
  title?: string;
  mode?: string;
  archived?: boolean;
}) {
  const runId = randomUUID();
  const workerId = `${runId}-worker-1`;
  createdRunIds.push(runId);
  const now = new Date();
  await db.insert(runs).values({
    id: runId,
    planId,
    mode: options.mode ?? "direct",
    projectPath: options.projectPath,
    title: options.title ?? null,
    status: "running",
    archivedAt: options.archived ? now : null,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(workers).values({
    id: workerId,
    runId,
    type: options.type ?? "claude",
    status: "idle",
    cwd: options.projectPath,
    effectiveLaunchModel: options.type === "codex" ? "gpt-5.5" : "claude-opus-5-5",
    createdAt: now,
    updatedAt: now,
  });
  return { runId, workerId };
}

describe("agent peer messaging", () => {
  const sent: Array<{ runId: string; content: string; busyAction: string }> = [];
  let liveAgents: Array<{ name: string; state: string }> = [];
  let tokens: Record<string, string> = {};

  beforeEach(async () => {
    __resetNamedEventsForTests();
    sent.length = 0;
    liveAgents = [];
    tokens = {};
    await db.insert(plans).values({
      id: planId,
      path: "vibes/ad-hoc/peers.md",
      status: "running",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }).onConflictDoNothing();
    setAgentPeerDependenciesForTests({
      resolveToken: async (token) => tokens[token] ?? null,
      listLiveAgents: async () => liveAgents,
      sendConversationMessage: vi.fn(async (args) => {
        sent.push(args);
        return { ok: true, queuedMessage: { id: "queued-1" } };
      }),
    });
  });

  afterEach(async () => {
    setAgentPeerDependenciesForTests(null);
    if (createdRunIds.length > 0) {
      await db.delete(workers).where(inArray(workers.runId, createdRunIds));
      await db.delete(runs).where(inArray(runs.id, createdRunIds));
      createdRunIds.length = 0;
    }
  });

  it("lists live sessions of the same project from any CLI, excluding itself", async () => {
    const self = await createConversation({ projectPath: "/work/app", title: "Claude side" });
    const codex = await createConversation({ projectPath: "/work/app/", type: "codex", title: "Codex side" });
    const otherProject = await createConversation({ projectPath: "/work/other" });
    const archived = await createConversation({ projectPath: "/work/app", archived: true });
    const notRunning = await createConversation({ projectPath: "/work/app" });
    const commitHelper = await createConversation({ projectPath: "/work/app", mode: "commit" });
    void notRunning;
    tokens.self = self.workerId;
    liveAgents = [
      { name: self.workerId, state: "working" },
      { name: codex.workerId, state: "idle" },
      { name: otherProject.workerId, state: "idle" },
      { name: archived.workerId, state: "idle" },
      { name: commitHelper.workerId, state: "idle" },
    ];

    const caller = await resolveAgentPeerCaller("self");
    expect(caller).toMatchObject({ runId: self.runId, workerType: "claude", runTitle: "Claude side" });
    await expect(listAgentPeers(caller)).resolves.toEqual([
      { id: codex.runId, title: "Codex side", agent: "codex", model: "gpt-5.5", state: "idle" },
    ]);
  });

  it("queues a message in the target conversation inside a peer envelope", async () => {
    const self = await createConversation({ projectPath: "/work/app", title: "Claude side" });
    const codex = await createConversation({ projectPath: "/work/app", type: "codex" });
    tokens.self = self.workerId;

    const caller = await resolveAgentPeerCaller("self");
    await expect(sendAgentPeerMessage(caller, { to: codex.runId, message: "  Can you run the API tests?  " }))
      .resolves.toEqual({ to: codex.runId, title: null });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ runId: codex.runId, busyAction: "queue" });
    expect(parsePeerMessageEnvelope(sent[0].content)).toEqual({
      fromConversation: self.runId,
      fromAgent: "claude",
      fromTitle: "Claude side",
      body: "Can you run the API tests?",
    });
    expect(getNamedEventsSince(0).events.map((entry) => entry.event)).toContainEqual(expect.objectContaining({
      kind: "agent_peer.message_sent",
      runId: self.runId,
      targetRunId: codex.runId,
      queuedMessageId: "queued-1",
    }));
  });

  it("accepts a worker id as the address", async () => {
    const self = await createConversation({ projectPath: "/work/app" });
    const codex = await createConversation({ projectPath: "/work/app", type: "codex" });
    tokens.self = self.workerId;
    await sendAgentPeerMessage(await resolveAgentPeerCaller("self"), { to: codex.workerId, message: "hi" });
    expect(sent[0].runId).toBe(codex.runId);
  });

  it("refuses unknown tokens, self, other projects and missing targets", async () => {
    const self = await createConversation({ projectPath: "/work/app" });
    const otherProject = await createConversation({ projectPath: "/work/other" });
    tokens.self = self.workerId;

    await expect(resolveAgentPeerCaller("nope")).rejects.toMatchObject({ status: 401, code: "unknown_token" });
    const caller = await resolveAgentPeerCaller("self");
    await expect(sendAgentPeerMessage(caller, { to: self.runId, message: "hi" })).rejects.toMatchObject({ code: "target_is_self" });
    await expect(sendAgentPeerMessage(caller, { to: otherProject.runId, message: "hi" })).rejects.toMatchObject({ code: "target_other_project" });
    await expect(sendAgentPeerMessage(caller, { to: "missing", message: "hi" })).rejects.toMatchObject({ code: "target_not_found" });
    await expect(sendAgentPeerMessage(caller, { to: otherProject.runId, message: " " })).rejects.toBeInstanceOf(AgentPeerError);
    expect(sent).toHaveLength(0);
    const refusals = getNamedEventsSince(0).events
      .map((entry) => entry.event)
      .filter((event) => event.kind === "agent_peer.refused");
    expect(refusals.map((event) => "code" in event ? event.code : null)).toEqual([
      "unknown_token", "target_is_self", "target_other_project", "target_not_found", "invalid_request",
    ]);
  });

  it("surfaces a delivery failure to the sender and the event log", async () => {
    const self = await createConversation({ projectPath: "/work/app" });
    const codex = await createConversation({ projectPath: "/work/app", type: "codex" });
    tokens.self = self.workerId;
    setAgentPeerDependenciesForTests({
      resolveToken: async (token) => tokens[token] ?? null,
      listLiveAgents: async () => liveAgents,
      sendConversationMessage: async () => { throw new Error("Conversation worker not found"); },
    });
    await expect(sendAgentPeerMessage(await resolveAgentPeerCaller("self"), { to: codex.runId, message: "hi" }))
      .rejects.toMatchObject({ status: 502, code: "target_unavailable" });
    expect(getNamedEventsSince(0).events.map((entry) => entry.event)).toContainEqual(expect.objectContaining({
      kind: "error.surfaced",
      code: "agent_peer.delivery_failed",
      conversationId: codex.runId,
    }));
  });
});
