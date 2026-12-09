import { afterEach, describe, expect, it } from "vitest";
import * as acp from "@agentclientprotocol/sdk";
import {
  agentPeersLoopbackOrigin,
  configureAgentPeersEndpoint,
  resetAgentPeersEndpointForTests,
  withAgentPeersMcpServer,
} from "@/server/agent-peers/mcp-config";
import { attachAgentPeerToken } from "@/server/agent-runtime/agent-peer-token";
import { computeWorkerPoolKey } from "@/server/agent-runtime/worker-pool";

describe("omni-peers MCP launch config", () => {
  afterEach(() => resetAgentPeersEndpointForTests());

  it("adds nothing until the runner knows its endpoint", () => {
    expect(withAgentPeersMcpServer(undefined)).toBeUndefined();
  });

  it("adds one worker-agnostic stdio entry pointing back at the runner", () => {
    configureAgentPeersEndpoint({ host: "0.0.0.0", port: 3050, repositoryRoot: "/repo", command: "/usr/bin/node" });
    const servers = withAgentPeersMcpServer([{ type: "http", name: "docs", url: "http://docs", headers: [] }]);
    expect(servers).toEqual([
      { type: "http", name: "docs", url: "http://docs", headers: [] },
      {
        type: "stdio",
        name: "omni-peers",
        command: "/usr/bin/node",
        args: ["/repo/scripts/omni-peers-mcp.mjs"],
        env: [{ name: "OMNIHARNESS_PEER_URL", value: "http://127.0.0.1:3050" }],
      },
    ]);
    expect(withAgentPeersMcpServer(servers)).toBe(servers);
  });

  it("uses a loopback origin for wildcard binds and keeps explicit hosts", () => {
    expect(agentPeersLoopbackOrigin("::", 1)).toBe("http://127.0.0.1:1");
    expect(agentPeersLoopbackOrigin("localhost", 2)).toBe("http://127.0.0.1:2");
    expect(agentPeersLoopbackOrigin("10.0.0.5", 3)).toBe("http://10.0.0.5:3");
  });

  it("mints a fresh token per process without changing the pool key", () => {
    configureAgentPeersEndpoint({ host: "127.0.0.1", port: 3050, repositoryRoot: "/repo", command: "node" });
    const servers = withAgentPeersMcpServer([]) as acp.McpServer[];
    const first = attachAgentPeerToken(servers);
    const second = attachAgentPeerToken(servers);
    expect(first.peerToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(second.peerToken).not.toBe(first.peerToken);
    expect(first.mcpServers[0]).toMatchObject({
      env: [
        { name: "OMNIHARNESS_PEER_URL", value: "http://127.0.0.1:3050" },
        { name: "OMNIHARNESS_PEER_TOKEN", value: first.peerToken },
      ],
    });
    // The pool keys on the untokenized list, so prewarm and spawn still match.
    const key = (mcpServers: acp.McpServer[]) => computeWorkerPoolKey({
      type: "claude", cwd: "/repo", model: null, mode: null, mcpServers, skillRoots: [], envFingerprint: "x",
    });
    expect(key(servers)).toBe(key(withAgentPeersMcpServer([]) as acp.McpServer[]));
    expect(servers[0]).not.toHaveProperty("env.1");
  });

  it("leaves launches without the peers server untouched", () => {
    expect(attachAgentPeerToken([])).toEqual({ mcpServers: [], peerToken: null });
  });
});
