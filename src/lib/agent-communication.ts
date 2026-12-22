import type { AgentPeerSender } from "@/shared/agent-peers";

/** Presentation projections of provider communication; never invent delivery receipts. */
export interface AgentCommunication {
  peer: string | null;
  text: string;
  senderSessionId?: string;
  recipientSessionId?: string;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function outgoingAgentCommunication(raw: unknown): AgentCommunication | undefined {
  const data = record(raw);
  const meta = record(data?._meta);
  const claude = record(meta?.claudeCode);
  const name = string(claude?.toolName) ?? string(data?.toolName) ?? string(data?.title);
  if (!name || !/^(?:SendMessage|(?:.*[.:/]|mcp__omni-peers__)?send_message)$/i.test(name)) return;
  let input = record(data?.rawInput);
  if (!input && typeof data?.rawInput === "string") {
    try { input = record(JSON.parse(data.rawInput)); } catch { return; }
  }
  // Codex reports MCP calls as `{ server, tool, arguments }`.
  input = record(input?.arguments) ?? input;
  const text = string(input?.message) ?? string(input?.content);
  if (!text) return;
  return { peer: string(input?.to) ?? string(input?.recipient) ?? string(input?.target) ?? null, text };
}

export function incomingAgentCommunication(type: string, text: string, raw: unknown): AgentCommunication | undefined {
  const data = record(raw);
  const origin = record(record(data?._meta)?.["_claude/origin"]);
  // Current Claude adapters report cross-session receipt on a completed turn's
  // usage event. Keep usage canonical and project its provider-decoded body.
  if (type === "usage" && origin?.kind === "peer" && string(origin.body)) {
    return { peer: string(origin.name) ?? string(origin.from) ?? null,
      text: origin.body as string, senderSessionId: string(origin.fromSession) };
  }
  if (type === "session_message") {
    return { peer: string(data?.senderSessionId) ?? null, text,
      senderSessionId: string(data?.senderSessionId), recipientSessionId: string(data?.recipientSessionId) };
  }
  if (type === "user_input" || type === "user_message_chunk") {
    const peer = parsePeerMessageEnvelope(text);
    if (peer) {
      return { peer: peer.fromTitle ?? peer.fromAgent ?? peer.fromConversation,
        text: peer.body, senderSessionId: peer.fromConversation };
    }
  }
  if (type !== "user_message_chunk") return;
  // Only a complete provider envelope at the start of the entry is evidence.
  const match = text.trim().match(/^<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>$/);
  if (!match) return;
  const peer = match[1].match(/\bteammate_id=["']([^"']+)["']/)?.[1] ?? null;
  return { peer, text: match[2].trim() };
}

/**
 * OmniHarness peer messages: one agent session's `send_message` call lands in
 * another session's conversation as this envelope, so both the receiving agent
 * and the transcript can tell who sent it and where to reply.
 */
export interface PeerMessageEnvelope {
  fromConversation: string;
  fromAgent?: string;
  fromTitle?: string;
  body: string;
}

function escapeAttribute(value: string) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/[\r\n]+/g, " ");
}
function unescapeAttribute(value: string) {
  return value.replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function formatPeerMessageEnvelope(envelope: PeerMessageEnvelope): string {
  const attributes = [
    `from_conversation="${escapeAttribute(envelope.fromConversation)}"`,
    ...(envelope.fromAgent ? [`from_agent="${escapeAttribute(envelope.fromAgent)}"`] : []),
    ...(envelope.fromTitle ? [`from_title="${escapeAttribute(envelope.fromTitle)}"`] : []),
  ];
  return `<peer-message ${attributes.join(" ")}>\n${envelope.body.trim()}\n</peer-message>`;
}

/** Only a complete envelope spanning the whole entry is a peer message. */
export function parsePeerMessageEnvelope(text: string): PeerMessageEnvelope | undefined {
  const match = text.trim().match(/^<peer-message\b([^>]*)>([\s\S]*)<\/peer-message>$/);
  if (!match) return;
  const attribute = (key: string) => {
    const value = match[1].match(new RegExp(`\\b${key}="([^"]*)"`))?.[1];
    return value ? unescapeAttribute(value) : undefined;
  };
  const fromConversation = attribute("from_conversation");
  if (!fromConversation) return;
  return { fromConversation, fromAgent: attribute("from_agent"), fromTitle: attribute("from_title"), body: match[2].trim() };
}

/** Recovers the sender of a message whose row did not record it. */
export function peerSenderFromEnvelope(text: string): AgentPeerSender | null {
  const envelope = parsePeerMessageEnvelope(text);
  return envelope
    ? { conversationId: envelope.fromConversation, agent: envelope.fromAgent, title: envelope.fromTitle }
    : null;
}
