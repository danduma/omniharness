import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OmniHttpHandler } from "@/runtime/http/registry";

const mocks = vi.hoisted(() => ({
  session: vi.fn(async (_request: Request, _options: { enforceSameOrigin?: boolean }): Promise<{ response: Response | null }> => ({ response: null })),
  service: {
    updates: { check: vi.fn(async () => {}), update: vi.fn(async () => {}), install: vi.fn(async () => {}) },
    signIns: { start: vi.fn(), submitCode: vi.fn(), cancel: vi.fn() },
    snapshot: vi.fn(async () => ({ clis: [] })),
  },
  available: true,
}));
vi.mock("@/server/auth/guards", () => ({ requireApiSession: mocks.session }));
vi.mock("@/server/agent-clis/service", () => ({ getAgentCliService: () => mocks.available ? mocks.service : null }));

import { AgentSignInError } from "@/server/agent-clis/sign-in";
import { handleAgentClisRequest } from "@/runtime/http/routes/agent-clis";

const context = {} as Parameters<OmniHttpHandler>[1];
const post = (body: unknown) => handleAgentClisRequest(new Request("http://localhost/api/agent-clis", { method: "POST", body: JSON.stringify(body) }), context);

beforeEach(() => { vi.clearAllMocks(); mocks.available = true; });

describe("/api/agent-clis", () => {
  it("needs a session, and the same origin for changes", async () => {
    mocks.session.mockResolvedValueOnce({ response: new Response(null, { status: 401 }) });
    expect((await post({ action: "check" })).status).toBe(401);
    expect(mocks.service.updates.check).not.toHaveBeenCalled();
    expect(mocks.session.mock.calls[0][1]).toMatchObject({ enforceSameOrigin: true });
  });

  it("starts work without waiting for it", async () => {
    mocks.service.updates.update.mockReturnValueOnce(new Promise(() => {}));
    expect((await post({ action: "update", ids: ["codex", "claude-terminal"] })).status).toBe(200);
    expect(mocks.service.updates.update).toHaveBeenCalledWith(["codex", "claude-terminal"]);
  });

  it.each([
    null, { action: "update", ids: [] }, { action: "update", ids: ["rm"] }, { action: "install", id: "../x" },
    { action: "sign_in", workerType: "claude", method: "code" }, { action: "sign_in", workerType: "codex", method: "x" }, { action: "nope" },
  ])("refuses %j", async (body) => expect((await post(body)).status).toBe(400));

  it("explains a code nobody asked for, and a server without CLI management", async () => {
    mocks.service.signIns.submitCode.mockImplementationOnce(() => { throw new AgentSignInError("There is no sign-in waiting for a code"); });
    expect((await post({ action: "sign_in_code", workerType: "codex", code: "x" })).status).toBe(409);
    mocks.available = false;
    expect((await handleAgentClisRequest(new Request("http://localhost/api/agent-clis"), context)).status).toBe(503);
  });
});
