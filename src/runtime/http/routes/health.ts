import type { OmniHttpHandler } from "@/runtime/http/registry";

/**
 * `?runner=<id>` also answers whether this is that runner. A browser asks its
 * own localhost to learn if it is on the runner's machine. The answer is only
 * yes or no: any website can call this, so it must not reveal the id.
 */
export const handleHealthRequest: OmniHttpHandler = async (request) => {
  const runner = new URL(request.url).searchParams.get("runner");
  let match: { isRunner?: boolean } = {};
  if (runner) {
    const { ensureRunnerIdentity } = await import("@/server/runner/identity");
    match = { isRunner: (await ensureRunnerIdentity()).runnerInstanceId === runner };
  }
  return Response.json(
    { ok: true, ...match },
    {
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    },
  );
};
