"use client";

import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { LOCAL_SERVER_PASSWORD_LENGTH } from "./LocalServerManager";
import { useRunnerRegistryContext } from "./RunnerRegistryProvider";

/** The desktop app's first screen: sets up or starts OmniHarness on this computer. */
export function LocalServerSetup() {
  useI18nSnapshot();
  const { localServer, uiManager } = useRunnerRegistryContext();
  const { state, needsPassword, detail, password, canStop } = useManagerSnapshot(localServer);

  if (state === "starting") {
    return (
      <div className="flex w-full max-w-sm flex-col items-center gap-3 text-center" role="status">
        <LoaderCircle className="h-5 w-5 animate-spin text-muted-foreground motion-reduce:animate-none" />
        <h1 className="text-lg font-semibold">
          {t(needsPassword || password ? "localServer.settingUp.title" : "localServer.starting.title")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t(needsPassword || password ? "localServer.settingUp.description" : "localServer.starting.description")}
        </p>
        {detail ? (
          <p className="line-clamp-3 w-full font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{detail}</p>
        ) : null}
        {canStop ? (
          <Button variant="outline" onClick={() => void localServer.stop().catch(() => undefined)}>
            {t("common.cancel")}
          </Button>
        ) : null}
      </div>
    );
  }

  const key = needsPassword ? "localServer.install" : "localServer.stopped";
  return (
    <form
      className="flex w-full max-w-sm flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void localServer.start();
      }}
    >
      <div className="flex flex-col gap-2 text-center">
        <h1 className="text-lg font-semibold">{t(`${key}.title`)}</h1>
        <p className="text-sm text-muted-foreground">{t(`${key}.description`)}</p>
      </div>
      {needsPassword ? (
        <Field>
          <FieldLabel htmlFor="local-server-password">{t("localServer.password.label")}</FieldLabel>
          <Input
            id="local-server-password"
            type="password"
            autoComplete="new-password"
            autoFocus
            value={password}
            onChange={(event) => localServer.setPassword(event.target.value)}
          />
          <FieldDescription>
            {t("localServer.password.help", { count: LOCAL_SERVER_PASSWORD_LENGTH })}
          </FieldDescription>
        </Field>
      ) : null}
      {detail ? (
        <div role="alert" className="text-sm text-destructive">
          <p>{t("localServer.failed")}</p>
          <p className="mt-1 font-mono text-xs [overflow-wrap:anywhere]">{detail}</p>
        </div>
      ) : null}
      <Button
        type="submit"
        disabled={needsPassword && password.trim().length < LOCAL_SERVER_PASSWORD_LENGTH}
      >
        {t(`${key}.action`)}
      </Button>
      <Button
        type="button"
        variant="ghost"
        id="runner-welcome-add"
        onClick={() => uiManager.openAdd("runner-welcome-add")}
      >
        {t("localServer.connectOther")}
      </Button>
    </form>
  );
}
