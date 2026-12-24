import { useCallback } from "react";
import { homeUiStateManager } from "@/interface/home/HomeUiStateManager";
import { mergeAppErrors } from "@/lib/app-errors";
import { t } from "@/lib/i18n";
import { useActiveRunnerOrigin } from "@/lib/use-open-project-html";
import { useRuntimeAPIs } from "@/runtime-api/provider";

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/** An `http://localhost:<port>/…` link, which only resolves on the machine that serves it. */
export function parseLocalServiceUrl(href: string): { port: number; suffix: string } | null {
  if (!/^http:\/\//i.test(href)) return null;
  try {
    const url = new URL(href);
    if (!LOOPBACK_HOSTNAMES.has(url.hostname)) return null;
    return { port: Number(url.port || 80), suffix: `${url.pathname}${url.search}${url.hash}` };
  } catch {
    return null;
  }
}

/** Is the browser on the same machine as the runner, where localhost links already work? */
export function isRunnerOnThisMachine(runnerOrigin: string) {
  return LOOPBACK_HOSTNAMES.has(new URL(runnerOrigin).hostname);
}

function failureMessage(error: unknown, port: number) {
  switch ((error as { code?: unknown } | null)?.code) {
    case "local_port.tailscale_unavailable": return t("localLink.tailscaleUnavailable");
    case "local_port.https_unavailable": return t("localLink.httpsUnavailable");
    case "local_port.not_listening": return t("localLink.notListening", { port });
    case "local_port.reserved": return t("localLink.reserved", { port });
    default: return t("localLink.failed", { port });
  }
}

/**
 * Opens a localhost link through the runner's Tailscale address. Returns false
 * when the link should be followed as it is.
 */
export function useOpenLocalService() {
  const getOrigin = useActiveRunnerOrigin();
  const runtimeApis = useRuntimeAPIs();
  return useCallback((href: string) => {
    const service = parseLocalServiceUrl(href);
    if (!service || isRunnerOnThisMachine(getOrigin())) return false;

    const native = runtimeApis.native;
    // Browsers only allow a popup during the click itself, so open the tab now
    // and point it at the page once the runner has shared the port.
    const pending = native ? null : window.open("about:blank", "_blank");
    if (pending) pending.opener = null;
    void (async () => {
      try {
        const { origin } = await runtimeApis.localPorts.share({ port: service.port });
        const url = `${origin}${service.suffix}`;
        if (native) await native.openExternal({ url });
        else if (pending) pending.location.href = url;
        else window.location.assign(url);
      } catch (error) {
        pending?.close();
        homeUiStateManager.setRuntimeErrors((current) => mergeAppErrors(current, [{
          message: failureMessage(error, service.port),
          action: t("localLink.action"),
        }]));
      }
    })();
    return true;
  }, [getOrigin, runtimeApis]);
}
