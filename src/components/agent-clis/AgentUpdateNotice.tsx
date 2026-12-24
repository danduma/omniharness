import { ArrowUpCircle, CheckCircle2, CircleAlert, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { agentCliManager, agentCliNotices } from "@/interface/home/AgentCliManager";
import { homeUiSetters } from "@/interface/home/HomeUiStateManager";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";
import { failureText, noticeText } from "./copy";

const icons = {
  failed: <CircleAlert className="size-4 shrink-0 text-destructive" aria-hidden="true" />,
  updating: <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />,
  available: <ArrowUpCircle className="size-4 shrink-0 text-primary" aria-hidden="true" />,
  updated: <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />,
};

/** Beside the model picker while an agent has news: a new version, one being installed, or one that failed. */
export function AgentUpdateNotice({ className, compact = false }: { className?: string; compact?: boolean }) {
  useI18nSnapshot();
  const notices = agentCliNotices(useManagerSnapshot(agentCliManager));
  const [first] = notices;
  if (!first) return null;

  const updatable = notices.filter(({ kind, cli }) => kind !== "updating" && cli.availableVersion).map(({ cli }) => cli.id);
  const summary = notices.length > 1
    ? t("agentClis.notice.more", { notice: noticeText(first), count: notices.length - 1 })
    : noticeText(first);

  return (
    // The news is marked as seen on closing, so it doesn't vanish while being read.
    <Popover onOpenChange={(open) => { if (!open) agentCliManager.markSeen(); }}>
      <PopoverTrigger
        data-agent-update-notice="true"
        aria-label={summary}
        title={summary}
        className={cn(
          "inline-flex h-8 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45",
          className,
        )}
      >
        {icons[first.kind]}
        {!compact && <span className="max-w-48 truncate">{summary}</span>}
      </PopoverTrigger>
      <PopoverContent align="end" className="space-y-3">
        <ul className="space-y-2">
          {notices.map((notice) => (
            <li key={notice.cli.id} className="flex items-start gap-2">
              <span className="mt-0.5">{icons[notice.kind]}</span>
              <div className="min-w-0 flex-1">
                <p className="[overflow-wrap:anywhere]">{noticeText(notice)}</p>
                {notice.kind === "failed" && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{failureText(notice.cli.lastResult?.failure)}</p>}
              </div>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap justify-end gap-2 max-sm:[&_button]:min-h-11">
          <Button variant="ghost" size="sm" onClick={() => {
            homeUiSetters.setActiveSettingsTab("agents");
            homeUiSetters.setShowSettings(true);
          }}>
            {t("agentClis.openSettings")}
          </Button>
          {updatable.length > 0 && (
            <Button size="sm" onClick={() => void agentCliManager.updateClis(updatable)}>
              {updatable.length > 1 ? t("agentClis.updateAll") : t("agentClis.update")}
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
