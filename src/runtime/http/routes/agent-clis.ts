import { errorResponse } from "@/server/api-errors";
import { getAgentCliService, type AgentCliService } from "@/server/agent-clis/service";
import { AgentSignInError } from "@/server/agent-clis/sign-in";
import { requireApiSession } from "@/server/auth/guards";
import type { OmniHttpHandler } from "@/runtime/http/registry";
import { isAgentCliId, type AgentCliAction, type AgentSignInType } from "@/shared/agent-clis";

const NO_STORE = { "cache-control": "no-store" };

function isSignInType(value: unknown): value is AgentSignInType {
  return value === "codex" || value === "antigravity";
}

function readAction(body: unknown): AgentCliAction | null {
  if (!body || typeof body !== "object") return null;
  const input = body as Record<string, unknown>;
  switch (input.action) {
    case "check":
      return { action: "check" };
    case "update":
      return Array.isArray(input.ids) && input.ids.length > 0 && input.ids.every(isAgentCliId) ? { action: "update", ids: input.ids } : null;
    case "install":
      return isAgentCliId(input.id) ? { action: "install", id: input.id } : null;
    case "sign_in":
      return isSignInType(input.workerType) && (input.method === "browser" || input.method === "code")
        ? { action: "sign_in", workerType: input.workerType, method: input.method }
        : null;
    case "sign_in_code":
      return isSignInType(input.workerType) && typeof input.code === "string"
        ? { action: "sign_in_code", workerType: input.workerType, code: input.code }
        : null;
    case "sign_in_cancel":
      return isSignInType(input.workerType) ? { action: "sign_in_cancel", workerType: input.workerType } : null;
    default:
      return null;
  }
}

/** Starts the work without waiting: installs take minutes, and the caller polls the snapshot. */
function perform(service: AgentCliService, action: AgentCliAction) {
  switch (action.action) {
    case "check": void service.updates.check(); return;
    case "update": void service.updates.update(action.ids); return;
    case "install": void service.updates.install(action.id); return;
    case "sign_in": service.signIns.start(action.workerType, action.method); return;
    case "sign_in_code": service.signIns.submitCode(action.workerType, action.code); return;
    case "sign_in_cancel": service.signIns.cancel(action.workerType); return;
  }
}

/** GET /api/agent-clis → versions and progress. POST runs one AgentCliAction. */
export const handleAgentClisRequest: OmniHttpHandler = async (request) => {
  const label = request.method === "GET" ? "Load agent versions" : "Update agents";
  try {
    const auth = await requireApiSession(request, { source: "Agents", action: label, enforceSameOrigin: request.method === "POST" });
    if (auth.response) return auth.response;
    const service = getAgentCliService();
    if (!service) {
      return Response.json({ error: { code: "agent_clis.unavailable", message: "This server doesn't manage agent CLIs." } }, { status: 503, headers: NO_STORE });
    }
    if (request.method === "POST") {
      const action = readAction(await request.json().catch(() => null));
      if (!action) {
        return Response.json({ error: { code: "agent_clis.invalid_action", message: "Unknown agent action." } }, { status: 400, headers: NO_STORE });
      }
      perform(service, action);
    }
    return Response.json(await service.snapshot(), { headers: NO_STORE });
  } catch (error) {
    if (error instanceof AgentSignInError) {
      return Response.json({ error: { code: "agent.sign_in_failed", message: error.message } }, { status: 409, headers: NO_STORE });
    }
    return errorResponse(error, { status: 500, source: "Agents", action: label });
  }
};
