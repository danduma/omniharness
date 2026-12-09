import type { OmniHttpHandler } from "@/runtime/http/registry";
import {
  AgentPeerError,
  listAgentPeers,
  resolveAgentPeerCaller,
  sendAgentPeerMessage,
} from "@/server/agent-peers/service";

/**
 * Called by the `omni-peers` MCP server inside an agent process, never by a
 * browser. The bearer token is the runtime-minted identity of that process,
 * so these routes take no user session.
 */
function bearerToken(request: Request) {
  const header = request.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? "";
}

function peerErrorResponse(error: unknown) {
  if (error instanceof AgentPeerError) {
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
  }
  const message = error instanceof Error ? error.message : String(error);
  return Response.json({ error: { code: "agent_peer.failed", message } }, { status: 500 });
}

export const handleAgentPeersListRequest: OmniHttpHandler = async (request) => {
  try {
    const caller = await resolveAgentPeerCaller(bearerToken(request));
    return Response.json({ self: { id: caller.runId, title: caller.runTitle }, peers: await listAgentPeers(caller) });
  } catch (error) {
    return peerErrorResponse(error);
  }
};

export const handleAgentPeersMessageRequest: OmniHttpHandler = async (request) => {
  try {
    const caller = await resolveAgentPeerCaller(bearerToken(request));
    let body: { to?: unknown; message?: unknown } = {};
    try {
      body = await request.json() as typeof body;
    } catch {
      body = {};
    }
    return Response.json({ ok: true, ...(await sendAgentPeerMessage(caller, body)) });
  } catch (error) {
    return peerErrorResponse(error);
  }
};
