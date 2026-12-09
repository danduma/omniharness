import path from "node:path";
import {
  AGENT_PEERS_MCP_SERVER_NAME,
  AGENT_PEERS_URL_ENV,
} from "@/shared/agent-peers";
import type { BridgeMcpServer } from "@/server/bridge-client";

type AgentPeersEndpoint = {
  /** Loopback origin of this runner's HTTP server. */
  runnerOrigin: string;
  /** Node binary that runs the MCP server script. */
  command: string;
  scriptPath: string;
};

let endpoint: AgentPeersEndpoint | null = null;

/** Origin a local child process can reach this runner on. */
export function agentPeersLoopbackOrigin(host: string, port: number) {
  const normalized = host.trim().replace(/^\[|\]$/g, "");
  const loopback = !normalized
    || normalized === "0.0.0.0"
    || normalized === "::"
    || normalized === "localhost"
    || normalized === "::1"
    || normalized.startsWith("127.");
  const hostname = loopback ? "127.0.0.1" : normalized.includes(":") ? `[${normalized}]` : normalized;
  return `http://${hostname}:${port}`;
}

export function configureAgentPeersEndpoint(options: {
  host: string;
  port: number;
  repositoryRoot: string;
  command?: string;
}) {
  if (!Number.isInteger(options.port) || options.port <= 0) return;
  endpoint = {
    runnerOrigin: agentPeersLoopbackOrigin(options.host, options.port),
    command: options.command ?? process.execPath,
    scriptPath: path.join(options.repositoryRoot, "scripts", "omni-peers-mcp.mjs"),
  };
}

export function resetAgentPeersEndpointForTests() {
  endpoint = null;
}

/**
 * Add the peer-messaging MCP server to a launch. The entry is the same for
 * every worker; the runtime adds the per-process identity token itself.
 */
export function withAgentPeersMcpServer(mcpServers: BridgeMcpServer[] | undefined): BridgeMcpServer[] | undefined {
  if (!endpoint) return mcpServers;
  const existing = mcpServers ?? [];
  if (existing.some((server) => server.name === AGENT_PEERS_MCP_SERVER_NAME)) return mcpServers;
  return [...existing, {
    type: "stdio",
    name: AGENT_PEERS_MCP_SERVER_NAME,
    command: endpoint.command,
    args: [endpoint.scriptPath],
    env: [{ name: AGENT_PEERS_URL_ENV, value: endpoint.runnerOrigin }],
  }];
}
