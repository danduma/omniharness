import type { OmniHttpHandler } from "@/runtime/http/registry";
import { requireApiSession } from "@/server/auth/guards";
import { db } from "@/server/db";
import { accounts } from "@/server/db/schema";
import { ensureRunnerIdentity } from "@/server/runner/identity";
import { subscriptions } from "@/server/subscriptions/service";

export const handleSubscriptionUsage: OmniHttpHandler = async (request) => {
  const auth = await requireApiSession(request, {
    source: "Accounts", action: "Read subscription usage", enforceSameOrigin: true,
  });
  if (auth.response) return auth.response;
  const { runnerInstanceId } = await ensureRunnerIdentity();
  const force = new URL(request.url).searchParams.get("refresh") === "1";
  const readings = await subscriptions.read(await db.select().from(accounts), force);
  return Response.json({ runnerInstanceId, readings }, { headers: { "cache-control": "no-store" } });
};
