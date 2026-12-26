import { useCallback, useEffect } from "react";
import { useOptionalRunnerRegistryContext } from "@/interface/runners/RunnerRegistryProvider";
import { homeUiStateManager } from "@/interface/home/HomeUiStateManager";
import { mergeAppErrors } from "@/lib/app-errors";
import { t } from "@/lib/i18n";
import { useActiveRunnerOrigin } from "@/lib/use-open-project-html";
import { askLocalhostForRunner } from "@/runtime-api/local-runner";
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

/** Was the runner reached through localhost, so localhost links already work? */
export function isRunnerOnThisMachine(runnerOrigin: string) {
  return LOOPBACK_HOSTNAMES.has(new URL(runnerOrigin).hostname);
}

const DEFAULT_RUNNER_PORT = 3050;
const runnersOnThisMachine = new Set<string>();

/** Phones never run a runner, and asking would show a pointless permission prompt. */
function isPhoneOrTablet() {
  return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

let localhostPermission: PermissionStatus | null | undefined;

/** Browsers without this permission reject the query and never prompt. */
export async function watchLocalhostPermission() {
  if (localhostPermission !== undefined) return;
  localhostPermission = null;
  for (const name of ["loopback-network", "local-network-access"]) {
    try {
      localhostPermission = await navigator.permissions.query({ name: name as PermissionName });
      return;
    } catch {
      // Unknown to this browser. Try the older name, then go without.
    }
  }
}

/** Resolves false when the browser blocked the new tab. */
export async function openLocalService(options: {
  href: string;
  runnerInstanceId: string | null;
  runnerPort: number;
  getSharedUrl: () => Promise<string>;
  openExternal?: (url: string) => Promise<unknown>;
}) {
  const { href, runnerInstanceId, runnerPort, getSharedUrl, openExternal } = options;
  const askLocalhost = runnerInstanceId !== null && !isPhoneOrTablet();
  // Browsers only allow a popup during the click itself, so open the tab now
  // and point it at the page once its address is known. A permission prompt
  // belongs to this page, so a new tab would hide it: then open the tab after.
  const willPrompt = askLocalhost && localhostPermission?.state === "prompt";
  const pending = openExternal || willPrompt ? null : window.open("about:blank", "_blank");
  if (pending) pending.opener = null;
  try {
    const isLocal = askLocalhost && await askLocalhostForRunner(runnerInstanceId, runnerPort);
    if (isLocal) runnersOnThisMachine.add(runnerInstanceId);
    const url = isLocal ? href : await getSharedUrl();
    if (openExternal) {
      await openExternal(url);
    } else if (pending) {
      pending.location.href = url;
    } else {
      const opened = window.open(url, "_blank");
      if (!opened) return false;
      opened.opener = null;
    }
    return true;
  } catch (error) {
    pending?.close();
    throw error;
  }
}

/** `machine` is the computer that answered: "localhost" alone reads as the one in front of the user. */
export function failureMessage(error: unknown, port: number, machine: string) {
  switch ((error as { code?: unknown } | null)?.code) {
    case "local_port.tailscale_unavailable": return t("localLink.tailscaleUnavailable");
    case "local_port.https_unavailable": return t("localLink.httpsUnavailable");
    case "local_port.not_listening": return t("localLink.notListening", { port, machine });
    case "local_port.reserved": return t("localLink.reserved", { port });
    default: return t("localLink.failed", { port });
  }
}

/**
 * Opens a localhost link directly on the runner's own machine, and through the
 * runner's Tailscale address anywhere else. Returns false when the link should
 * be followed as it is.
 */
export function useOpenLocalService() {
  const getOrigin = useActiveRunnerOrigin();
  const runtimeApis = useRuntimeAPIs();
  const registry = useOptionalRunnerRegistryContext()?.registry;
  useEffect(() => { void watchLocalhostPermission(); }, []);
  return useCallback((href: string) => {
    const service = parseLocalServiceUrl(href);
    if (!service || isRunnerOnThisMachine(getOrigin())) return false;
    const activeRunnerId = registry?.getSnapshot().activeRunnerId;
    const connection = activeRunnerId ? registry?.getConnection(activeRunnerId)?.getSnapshot() : null;
    const runnerInstanceId = connection?.runnerInstanceId ?? null;
    if (runnerInstanceId && runnersOnThisMachine.has(runnerInstanceId)) return false;

    const native = runtimeApis.native;
    const showError = (message: string) => homeUiStateManager.setRuntimeErrors((current) => (
      mergeAppErrors(current, [{ message, action: t("localLink.action") }])
    ));
    openLocalService({
      href,
      runnerInstanceId,
      runnerPort: connection?.bootstrap?.runner.localPort ?? DEFAULT_RUNNER_PORT,
      getSharedUrl: async () => `${(await runtimeApis.localPorts.share({ port: service.port })).origin}${service.suffix}`,
      openExternal: native ? (url) => native.openExternal({ url }) : undefined,
    }).then(
      (opened) => { if (!opened) showError(t("localLink.clickAgain", { port: service.port })); },
      (error) => showError(failureMessage(error, service.port, connection?.runnerName ?? new URL(getOrigin()).hostname)),
    );
    return true;
  }, [getOrigin, registry, runtimeApis]);
}
