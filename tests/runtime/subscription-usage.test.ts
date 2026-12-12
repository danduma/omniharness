import { expect, it, vi } from "vitest";
import { db } from "@/server/db";
import { accounts } from "@/server/db/schema";
import { handleSubscriptionUsage } from "@/runtime/http/routes/subscriptions";
import { collectSubscription } from "@/server/subscriptions/collect";
import { ensureRunnerIdentity } from "@/server/runner/identity";

vi.mock("@/server/subscriptions/collect", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/subscriptions/collect")>(),
  collectSubscription: vi.fn(),
}));

it("returns runner-scoped, allowlisted usage without account credentials or changes to account status", async () => {
  const identity = await ensureRunnerIdentity();
  await db.insert(accounts).values({
    id: "local-sub", provider: "openai", cliType: "codex", type: "external",
    authMode: "local_session", authRef: "secret-ref", metadataJson: '{"token":"secret-token"}',
    enabled: true, status: "quota_exhausted", createdAt: new Date(),
  });
  const result = {
    identity: "opaque", plan: "Pro", extra: "secret-extra",
    windows: [{ id: "week", group: null, minutes: 10080, remainingPercent: 70, remainingCount: null, resetsAt: null }],
  };
  vi.mocked(collectSubscription).mockResolvedValue(result);
  const response = await handleSubscriptionUsage(new Request("http://localhost/api/accounts/subscriptions?refresh=1", {
    method: "POST", headers: { origin: "http://localhost" },
  }), { surface: "test" });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(body).toMatchObject({
    runnerInstanceId: identity.runnerInstanceId,
    readings: [{ accountId: "local-sub", provider: "codex", windows: result.windows }],
  });
  expect(JSON.stringify(body)).not.toContain("secret");
  expect(await db.select().from(accounts).get()).toMatchObject({ status: "quota_exhausted" });
});
