import { useEffect } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { CliBrandIcon } from "@/components/cli-brand-icons";
import { ErrorNotice } from "@/components/home/ErrorNotice";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { agentCliManager, isBusy } from "@/interface/home/AgentCliManager";
import { buildInlineError, parseBooleanSetting } from "@/interface/home/utils";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";
import { AGENT_AUTO_UPDATE_SETTING } from "@/shared/agent-clis";
import { cliName, cliStatus } from "./copy";

/** Settings → Agents: every CLI's version, its updates, and whether they install by themselves. */
export function AgentUpdatesSettings({ settings, setSetting, switchClassName }: {
  settings: Record<string, string>;
  setSetting: (key: string, value: string) => void;
  switchClassName?: string;
}) {
  const { locale } = useI18nSnapshot();
  const { snapshot, error } = useManagerSnapshot(agentCliManager);
  // Reading the results here counts as seeing them, so the composer stops pointing at them.
  useEffect(() => agentCliManager.markSeen(), [snapshot]);
  if (!snapshot) return null;

  const clis = snapshot.clis.filter((cli) => cli.installed || cli.canInstall);
  const outdated = clis.filter((cli) => cli.availableVersion && !isBusy(cli));

  return (
    <section aria-labelledby="agent-updates-title" className="space-y-3 border-b py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="agent-updates-title" className="text-xl font-semibold">{t("agentClis.title")}</h3>
        <div className="flex flex-wrap items-center gap-2 max-md:[&_button]:min-h-11">
          <Button variant="ghost" disabled={snapshot.checking} onClick={() => void agentCliManager.check()}>
            <RefreshCw className={cn(snapshot.checking && "animate-spin motion-reduce:animate-none")} aria-hidden="true" />
            {snapshot.checking ? t("agentClis.checking") : t("agentClis.checkNow")}
          </Button>
          {outdated.length > 1 && (
            <Button onClick={() => void agentCliManager.updateClis(outdated.map((cli) => cli.id))}>{t("agentClis.updateAll")}</Button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-4">
        <Switch
          id={AGENT_AUTO_UPDATE_SETTING}
          aria-describedby="agent-auto-update-help"
          className={switchClassName}
          checked={parseBooleanSetting(settings[AGENT_AUTO_UPDATE_SETTING], true)}
          onCheckedChange={(checked) => setSetting(AGENT_AUTO_UPDATE_SETTING, checked ? "true" : "false")}
        />
        <div className="min-w-0">
          <label htmlFor={AGENT_AUTO_UPDATE_SETTING} className="text-base font-semibold md:text-sm">{t("agentClis.auto")}</label>
          <p id="agent-auto-update-help" className="text-sm text-muted-foreground">{t("agentClis.autoHelp")}</p>
        </div>
      </div>

      <ul className="divide-y" aria-live="polite">
        {clis.map((cli) => {
          const status = cliStatus(cli, { unchecked: snapshot.uncheckedIds.includes(cli.id), autoUpdate: snapshot.autoUpdate });
          const name = cliName(cli);
          return (
            <li key={cli.id} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 py-2">
              <CliBrandIcon workerType={cli.workerType} className="size-5 shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{name}</span>
                  {cli.version && <span className="text-sm text-muted-foreground tabular-nums">{cli.version}</span>}
                </p>
                <p className={cn("text-sm [overflow-wrap:anywhere]",
                  status.tone === "error" ? "text-destructive" : status.tone === "attention" ? "text-primary" : "text-muted-foreground")}>
                  {status.text}
                </p>
                {status.tone === "error" && cli.lastResult?.detail && (
                  <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{cli.lastResult.detail}</p>
                )}
              </div>
              {isBusy(cli) ? (
                <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
              ) : !cli.installed ? (
                <Button variant="outline" className="max-md:min-h-11" aria-label={t("agentClis.installAria", { agent: name })} onClick={() => void agentCliManager.install(cli.id)}>
                  {t("agentClis.install")}
                </Button>
              ) : cli.availableVersion ? (
                <Button variant="outline" className="max-md:min-h-11" aria-label={t("agentClis.updateAria", { agent: name })} onClick={() => void agentCliManager.updateClis([cli.id])}>
                  {t("agentClis.update")}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>

      {snapshot.checkedAt && (
        <p className="text-xs text-muted-foreground">
          {t("agentClis.checkedAt", { time: new Date(snapshot.checkedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) })}
        </p>
      )}
      {error ? (
        <ErrorNotice error={buildInlineError(error, { source: t("agentClis.title"), action: t("agentClis.errorAction") })} />
      ) : null}
    </section>
  );
}
