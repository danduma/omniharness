import { createHttpForwarder, type HttpForwarder } from "@/server/net/http-forwarder";

/**
 * Forwards interface traffic to a Vite dev server while the runner keeps
 * owning the public origin. That matters for remote work: the tunnel points at
 * the runner, so proxying (rather than exposing Vite on its own port) is what
 * lets a phone hot-reload over the same URL it already uses.
 *
 * `/api` stays on the runner — only the interface is forwarded.
 */
export interface DevInterfaceProxy extends HttpForwarder {
  target: URL;
  shouldProxy(pathname: string): boolean;
}

export function isApiPath(pathname: string) {
  return pathname === "/api" || pathname.startsWith("/api/");
}

export function createDevInterfaceProxy(targetUrl: string | null | undefined): DevInterfaceProxy | null {
  const raw = targetUrl?.trim();
  if (!raw) {
    return null;
  }

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new TypeError(`Interface dev server URL must be a valid URL. Received: ${raw}`);
  }
  if (target.protocol !== "http:") {
    throw new TypeError(`Interface dev server URL must use http. Received: ${raw}`);
  }

  return {
    target,
    shouldProxy(pathname: string) {
      return !isApiPath(pathname);
    },
    ...createHttpForwarder({
      target,
      // Vite rejects unknown Host values (`server.allowedHosts`). Presenting the
      // dev server's own authority keeps tunnel hostnames working without asking
      // every deployment to enumerate itself in the Vite config.
      requestHeaders: (headers) => ({ ...headers, host: target.host }),
      unavailable: (detail) =>
        `The interface dev server at ${target.origin} is not reachable (${detail}). `
        + "It may still be starting up — reload in a moment.",
    }),
  };
}
