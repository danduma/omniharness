import { prewarmWorker } from "@/server/bridge-client";
import { errorResponse } from "@/server/api-errors";
import { allocateWorkerAccount } from "@/server/accounts/account-allocator";
import { requireApiSession } from "@/server/auth/guards";
import { readRuntimeEnvFromSettings } from "@/server/settings/runtime-env";
import type { OmniHttpHandler } from "@/runtime/http/registry";

export const handlePrewarmWorkerRequest: OmniHttpHandler = async (request) => {
  try {
    const auth = await requireApiSession(request, {
      source: "Agent runtime",
      action: "Prewarm worker",
    });
    if (auth.response) {
      return auth.response;
    }

    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const type = typeof body.type === "string" ? body.type.trim() : "";
    const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
    if (!type) {
      return errorResponse("type is required", {
        status: 400,
        source: "Agent runtime",
        action: "Prewarm worker",
      });
    }
    if (!cwd) {
      return errorResponse("cwd is required", {
        status: 400,
        source: "Agent runtime",
        action: "Prewarm worker",
      });
    }
    const { env: envParams } = await readRuntimeEnvFromSettings();
    const credentialProfile = typeof body.credentialProfile === "string" ? body.credentialProfile : null;
    // Warm the account a new conversation would launch with. Without one the
    // runtime falls back to legacy credential settings, so automatic selection
    // warmed a worker no launch could use, or failed on a stale credential command.
    const accountId = (typeof body.accountId === "string" && body.accountId.trim())
      || (credentialProfile
        ? null
        : (await allocateWorkerAccount({
          workerType: type,
          strategy: "subscription_then_api",
          env: envParams,
        })).account?.id ?? null);
    const result = await prewarmWorker({
      type,
      cwd,
      model: typeof body.model === "string" ? body.model : null,
      mode: typeof body.mode === "string" ? body.mode : null,
      accountId,
      credentialProfile,
      env: envParams,
    });
    return Response.json(result);
  } catch (error: unknown) {
    return errorResponse(error, {
      status: 500,
      source: "Agent runtime",
      action: "Prewarm worker",
    });
  }
};
