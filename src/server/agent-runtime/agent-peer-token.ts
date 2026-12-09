import { randomBytes } from "crypto";
import type * as acp from "@agentclientprotocol/sdk";
import {
  AGENT_PEERS_MCP_SERVER_NAME,
  AGENT_PEERS_TOKEN_ENV,
} from "@/shared/agent-peers";

/**
 * Give one agent process its own identity on the peer-messaging MCP server.
 *
 * The runner sends the same worker-agnostic `omni-peers` entry for every
 * launch, so pool keys still match between a prewarm and the spawn that adopts
 * it. The token is minted here, per process, after the key is computed; the
 * runner later resolves it back to the agent name that owns the process.
 */
export function attachAgentPeerToken(mcpServers: acp.McpServer[]): {
  mcpServers: acp.McpServer[];
  peerToken: string | null;
} {
  const index = mcpServers.findIndex((server) => (
    server.name === AGENT_PEERS_MCP_SERVER_NAME && "command" in server
  ));
  if (index < 0) return { mcpServers, peerToken: null };
  const server = mcpServers[index] as acp.McpServer & { env?: acp.EnvVariable[] };
  const peerToken = randomBytes(24).toString("base64url");
  const env = [
    ...(server.env ?? []).filter((variable) => variable.name !== AGENT_PEERS_TOKEN_ENV),
    { name: AGENT_PEERS_TOKEN_ENV, value: peerToken },
  ];
  const next = [...mcpServers];
  next[index] = { ...server, env } as acp.McpServer;
  return { mcpServers: next, peerToken };
}
