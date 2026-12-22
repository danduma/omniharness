/** Name agents see the peer-messaging MCP server under (`mcp__omni-peers__*` in Claude). */
export const AGENT_PEERS_MCP_SERVER_NAME = "omni-peers";
/** Per-process secret the runtime adds to the MCP server's environment. */
export const AGENT_PEERS_TOKEN_ENV = "OMNIHARNESS_PEER_TOKEN";
/** Runner origin the MCP server calls back into. */
export const AGENT_PEERS_URL_ENV = "OMNIHARNESS_PEER_URL";
/**
 * Who sent a queued or delivered message when it was another agent session.
 * Rows without a sender were written by the user.
 */
export interface AgentPeerSender {
  conversationId: string;
  agent?: string;
  title?: string;
  /** Set on the automatic notice telling a sender its message was dismissed. */
  notice?: "dismissed";
}

export function parseAgentPeerSender(json: string | null | undefined): AgentPeerSender | null {
  return json ? JSON.parse(json) as AgentPeerSender : null;
}

/** Upper bound on one peer message body, in characters. */
export const AGENT_PEER_MESSAGE_MAX_LENGTH = 100_000;
