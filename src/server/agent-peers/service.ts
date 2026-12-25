import path from "node:path";
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { runs, workers } from "@/server/db/schema";
import { formatPeerMessageEnvelope } from "@/lib/agent-communication";
import { emitNamedEvent } from "@/server/events/named-events";
import type { AgentPeerRefusalCode } from "@/server/events/agent-peer-events";
import { AGENT_PEER_MESSAGE_MAX_LENGTH, type AgentPeerSender } from "@/shared/agent-peers";

/**
 * Peer messaging between concurrent agent sessions of one project.
 *
 * An agent addresses another session by its conversation id. A message becomes
 * a queued turn in the target conversation, so it wakes an idle worker and goes
 * through the same recovery as a user's message. A busy worker gets it inside
 * its running turn when its adapter can steer, and at the end of it otherwise.
 */

export class AgentPeerError extends Error {
  constructor(readonly status: number, readonly code: AgentPeerRefusalCode, message: string) {
    super(message);
    this.name = "AgentPeerError";
  }
}

export type AgentPeerCaller = {
  workerId: string;
  workerType: string;
  runId: string;
  runTitle: string | null;
  projectKey: string;
};

export type AgentPeer = {
  id: string;
  title: string | null;
  agent: string;
  model: string | null;
  state: string;
};

type Dependencies = {
  resolveToken: (token: string) => Promise<string | null>;
  listLiveAgents: () => Promise<Array<{ name: string; state: string }>>;
  sendConversationMessage: (args: { runId: string; content: string; busyAction: "queue"; peerSender: AgentPeerSender }) => Promise<unknown>;
};

const LIVE_AGENT_STATES = new Set(["starting", "idle", "working"]);
const STATE_PRIORITY: Record<string, number> = { working: 0, starting: 1, idle: 2 };

// The bridge client and conversation send graph load lazily: route tables
// import this module, and many suites mock those graphs partially.
async function listLiveBridgeAgents() {
  const { listAgents } = await import("@/server/bridge-client");
  const agents = await listAgents({ timeoutMs: 5_000 });
  return agents.flatMap((agent) => {
    const record = agent as { name?: unknown; state?: unknown };
    return typeof record.name === "string" && typeof record.state === "string"
      ? [{ name: record.name, state: record.state }]
      : [];
  });
}

const defaultDependencies: Dependencies = {
  resolveToken: async (token) => (await import("@/server/bridge-client")).resolveAgentPeerToken(token),
  listLiveAgents: listLiveBridgeAgents,
  sendConversationMessage: async (args) => {
    const { sendConversationMessage } = await import("@/server/conversations/send-message");
    return sendConversationMessage(args);
  },
};

let dependencies = defaultDependencies;

export function setAgentPeerDependenciesForTests(overrides: Partial<Dependencies> | null) {
  dependencies = overrides ? { ...defaultDependencies, ...overrides } : defaultDependencies;
}

function projectKey(projectPath: string) {
  return path.resolve(projectPath).replace(/[\\/]+$/, "");
}

function refuse(
  caller: Pick<AgentPeerCaller, "runId" | "workerId"> | null,
  targetRunId: string | null,
  status: number,
  code: AgentPeerRefusalCode,
  reason: string,
): never {
  emitNamedEvent({
    kind: "agent_peer.refused",
    runId: caller?.runId ?? null,
    workerId: caller?.workerId ?? null,
    targetRunId,
    code,
    reason,
  });
  throw new AgentPeerError(status, code, reason);
}

export async function resolveAgentPeerCaller(token: string): Promise<AgentPeerCaller> {
  const workerId = token ? await dependencies.resolveToken(token) : null;
  if (!workerId) {
    refuse(null, null, 401, "unknown_token", "This MCP server is not attached to a live OmniHarness agent.");
  }
  const worker = await db.select().from(workers).where(eq(workers.id, workerId)).get();
  const run = worker ? await db.select().from(runs).where(eq(runs.id, worker.runId)).get() : undefined;
  if (!worker || !run) {
    refuse(null, null, 403, "caller_not_found", "This agent is not part of an OmniHarness conversation.");
  }
  return {
    workerId: worker.id,
    workerType: worker.type,
    runId: run.id,
    runTitle: run.title?.trim() || null,
    projectKey: projectKey(run.projectPath ?? worker.cwd),
  };
}

export async function listAgentPeers(caller: AgentPeerCaller): Promise<AgentPeer[]> {
  const liveAgents = (await dependencies.listLiveAgents()).filter((agent) => LIVE_AGENT_STATES.has(agent.state));
  const stateByWorker = new Map(liveAgents.map((agent) => [agent.name, agent.state]));
  if (stateByWorker.size === 0) return [];
  const rows = await db.select({ worker: workers, run: runs })
    .from(workers)
    .innerJoin(runs, eq(workers.runId, runs.id))
    .where(inArray(workers.id, [...stateByWorker.keys()]));
  const byRun = new Map<string, AgentPeer>();
  for (const { worker, run } of rows) {
    if (run.id === caller.runId || run.archivedAt || run.mode !== "direct") continue;
    if (projectKey(run.projectPath ?? worker.cwd) !== caller.projectKey) continue;
    const state = stateByWorker.get(worker.id) ?? "idle";
    const existing = byRun.get(run.id);
    if (existing && (STATE_PRIORITY[existing.state] ?? 9) <= (STATE_PRIORITY[state] ?? 9)) continue;
    byRun.set(run.id, {
      id: run.id,
      title: run.title?.trim() || null,
      agent: worker.type,
      model: worker.effectiveLaunchModel ?? null,
      state,
    });
  }
  const peers = [...byRun.values()].sort((left, right) => (
    (STATE_PRIORITY[left.state] ?? 9) - (STATE_PRIORITY[right.state] ?? 9)
    || (left.title ?? left.id).localeCompare(right.title ?? right.id)
  ));
  emitNamedEvent({ kind: "agent_peer.listed", runId: caller.runId, workerId: caller.workerId, peerCount: peers.length });
  return peers;
}

export async function sendAgentPeerMessage(caller: AgentPeerCaller, input: { to?: unknown; message?: unknown }) {
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const body = typeof input.message === "string" ? input.message.trim() : "";
  if (!to || !body) {
    refuse(caller, to || null, 400, "invalid_request", "Both `to` (a peer id from list_peers) and a non-empty `message` are required.");
  }
  if (body.length > AGENT_PEER_MESSAGE_MAX_LENGTH) {
    refuse(caller, to, 400, "invalid_request", `Message is too long (${body.length} characters; the limit is ${AGENT_PEER_MESSAGE_MAX_LENGTH}).`);
  }
  // Accept a worker id as well, since that is what some transcripts show.
  let target = await db.select().from(runs).where(eq(runs.id, to)).get();
  if (!target) {
    const worker = await db.select({ runId: workers.runId }).from(workers).where(eq(workers.id, to)).get();
    target = worker ? await db.select().from(runs).where(eq(runs.id, worker.runId)).get() : undefined;
  }
  if (!target || target.archivedAt || target.mode !== "direct") {
    refuse(caller, to, 404, "target_not_found", `No active conversation "${to}" in this project. Call list_peers for valid ids.`);
  }
  if (target.id === caller.runId) {
    refuse(caller, target.id, 400, "target_is_self", "That id is your own conversation.");
  }
  const targetWorkerCwd = target.projectPath
    ? null
    : (await db.select({ cwd: workers.cwd }).from(workers).where(eq(workers.runId, target.id)).get())?.cwd ?? null;
  const targetProject = target.projectPath ?? targetWorkerCwd;
  if (!targetProject || projectKey(targetProject) !== caller.projectKey) {
    refuse(caller, target.id, 403, "target_other_project", "Peers can only message sessions in the same project.");
  }

  const content = formatPeerMessageEnvelope({
    fromConversation: caller.runId,
    fromAgent: caller.workerType,
    fromTitle: caller.runTitle ?? undefined,
    body,
  });
  let result: unknown;
  try {
    result = await dependencies.sendConversationMessage({
      runId: target.id,
      content,
      busyAction: "queue",
      peerSender: { conversationId: caller.runId, agent: caller.workerType, title: caller.runTitle ?? undefined },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    emitNamedEvent({ kind: "agent_peer.delivery_failed", runId: caller.runId, workerId: caller.workerId, targetRunId: target.id, reason });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "agent_peer.delivery_failed",
      message: `Agent message to conversation ${target.id} failed: ${reason}`,
      surface: "log",
      runId: target.id,
      workerId: caller.workerId,
      conversationId: target.id,
      cause: error instanceof Error ? { name: error.name, message: error.message } : null,
    });
    throw new AgentPeerError(502, "target_unavailable", `Could not deliver the message: ${reason}`);
  }
  const queuedMessageId = (result as { queuedMessage?: { id?: unknown } } | null)?.queuedMessage?.id;
  emitNamedEvent({
    kind: "agent_peer.message_sent",
    runId: caller.runId,
    workerId: caller.workerId,
    targetRunId: target.id,
    queuedMessageId: typeof queuedMessageId === "string" ? queuedMessageId : null,
    length: body.length,
  });
  return { to: target.id, title: target.title?.trim() || null };
}

/** Tells the sending session that the user dismissed its message unread. */
export async function notifyAgentPeerMessageDismissed(args: {
  sender: AgentPeerSender;
  targetRunId: string;
  queuedMessageId: string;
}) {
  const { sender, targetRunId, queuedMessageId } = args;
  const skip = (reason: string) => emitNamedEvent({
    kind: "agent_peer.dismissal_notice_skipped",
    runId: sender.conversationId,
    targetRunId,
    queuedMessageId,
    reason,
  });
  const senderRun = await db.select().from(runs).where(eq(runs.id, sender.conversationId)).get();
  if (!senderRun || senderRun.archivedAt) return skip("sender_gone");
  // A session the user stopped, or that failed, must not be restarted by this.
  if (["cancelled", "canceled", "failed"].includes(senderRun.status)) return skip("sender_stopped");

  const target = await db.select().from(runs).where(eq(runs.id, targetRunId)).get();
  const title = target?.title?.trim() || undefined;
  try {
    await dependencies.sendConversationMessage({
      runId: senderRun.id,
      content: formatPeerMessageEnvelope({
        fromConversation: targetRunId,
        fromTitle: title,
        body: "The user dismissed your message to this conversation before its agent received it, so no reply is coming.",
      }),
      busyAction: "queue",
      peerSender: { conversationId: targetRunId, title, notice: "dismissed" },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    skip(reason);
    emitNamedEvent({
      kind: "error.surfaced",
      code: "agent_peer.delivery_failed",
      message: `Could not tell conversation ${senderRun.id} that its message was dismissed: ${reason}`,
      surface: "log",
      runId: senderRun.id,
      conversationId: senderRun.id,
      cause: error instanceof Error ? { name: error.name, message: error.message } : null,
    });
    return;
  }
  emitNamedEvent({ kind: "agent_peer.dismissal_notified", runId: senderRun.id, targetRunId, queuedMessageId });
}
