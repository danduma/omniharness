import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { accounts } from "@/server/db/schema";

const { mockPrewarmWorker } = vi.hoisted(() => ({ mockPrewarmWorker: vi.fn() }));

vi.mock("@/server/bridge-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/bridge-client")>(),
  prewarmWorker: mockPrewarmWorker,
}));

import { handlePrewarmWorkerRequest } from "@/runtime/http/routes/prewarm-worker";

async function prewarm(body: Record<string, unknown>) {
  const response = await handlePrewarmWorkerRequest(new Request("http://localhost/api/agents/prewarm", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "claude", cwd: "/tmp", ...body }),
  }), {} as never);
  expect(response.status).toBe(200);
  return mockPrewarmWorker.mock.calls.at(-1)?.[0];
}

describe("prewarm worker route", () => {
  beforeEach(async () => {
    mockPrewarmWorker.mockReset();
    mockPrewarmWorker.mockResolvedValue({ ok: true, key: "key", size: 1, warmed: true });
    await db.delete(accounts);
    await db.insert(accounts).values({
      id: "claude-sub",
      cliType: "claude",
      provider: "anthropic",
      type: "subscription",
      label: "Claude subscription",
      authMode: "local_session",
      authRef: "local-session:claude",
      status: "available",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it("warms the account an automatic launch would use", async () => {
    // Regression: automatic selection sent no account, so the runtime used a
    // credential command left over from a deleted account and failed every time.
    expect(await prewarm({ accountId: null })).toMatchObject({ accountId: "claude-sub" });
  });

  it("keeps an account or credential profile the caller chose", async () => {
    expect(await prewarm({ accountId: "chosen" })).toMatchObject({ accountId: "chosen" });
    expect(await prewarm({ credentialProfile: "work" })).toMatchObject({ accountId: null, credentialProfile: "work" });
  });
});
