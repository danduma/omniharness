import { requireApiSession } from "@/server/auth/guards";
import { emitNamedEvent } from "@/server/events/named-events";
import { LocalPortShareError, localPortShareManager } from "@/server/tailscale/local-port-share";
import type { OmniHttpHandler } from "@/runtime/http/registry";

/** POST /api/local-ports/share { port } → { origin } reachable from other tailnet devices. */
export const handleShareLocalPortRequest: OmniHttpHandler = async (request, context) => {
  const auth = await requireApiSession(request, { source: "Local ports", action: "Share local port" });
  if (auth.response) return auth.response;

  let port: number | null = null;
  try {
    const body: unknown = await request.json().catch(() => null);
    if (body && typeof body === "object" && "port" in body && typeof body.port === "number") port = body.port;
    const { origin } = await localPortShareManager.share(port ?? 0);
    return Response.json({ origin }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const failure = error instanceof LocalPortShareError
      ? error
      : new LocalPortShareError(500, "local_port.share_failed", error instanceof Error ? error.message : String(error));
    emitNamedEvent({ kind: "local_port.share_failed", port, code: failure.code, reason: failure.message });
    emitNamedEvent({
      kind: "error.surfaced",
      code: failure.code,
      message: failure.message,
      surface: "log",
      path: port === null ? undefined : `localhost:${port}`,
    });
    return Response.json(
      { error: { code: failure.code, message: failure.message, surface: context.surface } },
      { status: failure.status, headers: { "cache-control": "no-store" } },
    );
  }
};
