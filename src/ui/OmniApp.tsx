"use client";

import { lazy, Suspense, useEffect, useMemo } from "react";
import { backNavigationManager } from "@/interface/home/BackNavigationManager";
import { BootShell } from "@/components/BootShell";
import { Button } from "@/components/ui/button";
import type { RunnerConnectionStatus } from "@/interface/runners/RunnerConnection";
import { LocalServerSetup } from "@/interface/runners/LocalServerSetup";
import { isLocalProfile } from "@/interface/runners/LocalServerManager";
import { RunnerControls } from "@/interface/runners/RunnerControls";
import { runnerStatusMessageKey } from "@/interface/runners/RunnerUiManager";
import type { HomeBootstrapPayload } from "@/shared/bootstrap";
import type { RuntimeAPIs } from "@/runtime-api/types";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { RuntimeApiProvider, createDefaultWebRuntimeAPIs } from "@/runtime-api/provider";
import {
  RunnerRegistryProvider,
  createDefaultRunnerRegistry,
  useActiveRunnerConnection,
  useRunnerConnections,
  useRunnerRegistryContext,
} from "@/interface/runners/RunnerRegistryProvider";

const HomeApp = lazy(
  () => import("@/interface/home/HomeApp").then((module) => ({ default: module.HomeApp })),
);

export function OmniApp({
  bootstrap,
  runtimeApis,
}: {
  bootstrap: HomeBootstrapPayload;
  runtimeApis?: RuntimeAPIs;
}) {
  const defaultRuntimeApis = useMemo(() => runtimeApis ?? createDefaultWebRuntimeAPIs(), [runtimeApis]);
  const runnerSetup = useMemo(() => createDefaultRunnerRegistry(), []);

  useEffect(() => {
    if (defaultRuntimeApis.runtime.surface === "vscode") return;
    return backNavigationManager.attach(window);
  }, [defaultRuntimeApis]);

  if (defaultRuntimeApis.runtime.surface === "vscode") {
    return (
      <RuntimeApiProvider apis={defaultRuntimeApis}>
        <Suspense fallback={<BootShell />}>
          <HomeApp bootstrap={bootstrap} />
        </Suspense>
      </RuntimeApiProvider>
    );
  }

  return (
    <RunnerRegistryProvider
      registry={runnerSetup.registry}
      profileStore={runnerSetup.profiles}
      credentialStore={runnerSetup.credentials}
      uiManager={runnerSetup.uiManager}
    >
      <ActiveRunnerApp />
    </RunnerRegistryProvider>
  );
}

function ActiveRunnerApp() {
  useRunnerConnections();
  const { profileStore, registry } = useRunnerRegistryContext();
  const connection = useActiveRunnerConnection();
  const connectionSnapshot = connection?.getSnapshot();
  const runtimeApis = connection?.getRuntimeAPIs();
  const bootstrap = connectionSnapshot?.bootstrap;

  if (!connection) {
    return profileStore.getSnapshot().hydrated && profileStore.getSnapshot().profiles.length === 0
      ? <RunnerRecoveryShell status={null} />
      : <BootShell />;
  }

  if (!runtimeApis || !bootstrap) {
    return <RunnerRecoveryShell status={connectionSnapshot?.status ?? "connecting"} />;
  }

  return (
    <RuntimeApiProvider apis={runtimeApis}>
      <Suspense fallback={<BootShell />}>
        <HomeApp
          key={connectionSnapshot.profileId}
          bootstrap={bootstrap}
          runnerConnection={connection}
          dictationConnection={registry.getDictationConnection()}
        />
      </Suspense>
    </RuntimeApiProvider>
  );
}

function RunnerRecoveryShell({
  status,
}: {
  /** Null when no server has been added yet, which only happens in native apps. */
  status: RunnerConnectionStatus | null;
}) {
  useI18nSnapshot();
  const { credentialStore, localServer, profileStore, uiManager } = useRunnerRegistryContext();
  const native = Boolean(credentialStore.authorizeNative);
  const server = useManagerSnapshot(localServer);
  const { activeRunnerId, profiles } = useManagerSnapshot(profileStore);
  // With no server saved, the one on this computer is the natural first choice.
  const local = profiles.length === 0
    || isLocalProfile(profiles.find((profile) => profile.id === activeRunnerId) ?? null);
  const unreachable = status === null || status === "offline" || status === "connecting";
  useEffect(() => (local && unreachable ? localServer.watch() : undefined), [local, localServer, unreachable]);
  const setup = local && unreachable && ["not-installed", "stopped", "starting"].includes(server.state);
  return (
    <main className="relative flex h-dvh w-full flex-col overflow-hidden bg-background text-foreground">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border/60 px-3 sm:px-4">
        <span className="text-sm font-semibold">{t("product.name")}</span>
        <RunnerControls showStatus={!setup} />
      </header>
      <section className="flex min-h-0 flex-1 items-center justify-center p-6">
        {setup ? (
          <LocalServerSetup />
        ) : native && (status === null || status === "offline") ? (
          <div className="flex max-w-sm flex-col items-center gap-3 text-center">
            <h1 className="text-lg font-semibold">
              {t(status === null ? "runner.connect.title" : "runner.welcome.offlineTitle")}
            </h1>
            <p className="text-sm text-muted-foreground">{t("runner.welcome.description")}</p>
            <Button className="mt-1 max-lg:min-h-12" onClick={() => uiManager.openAdd("runner-welcome-add")} id="runner-welcome-add">
              {t("runner.action.add")}
            </Button>
          </div>
        ) : status ? (
          <p className="text-sm text-muted-foreground">
            {t(runnerStatusMessageKey(status))}
          </p>
        ) : null}
      </section>
    </main>
  );
}
