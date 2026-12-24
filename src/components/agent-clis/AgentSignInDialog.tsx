import { Check, CheckCircle2, CircleAlert, Copy, ExternalLink, Loader2 } from "lucide-react";
import { ErrorNotice } from "@/components/home/ErrorNotice";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { agentCliManager } from "@/interface/home/AgentCliManager";
import { buildInlineError } from "@/interface/home/utils";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { openSignInPopup } from "@/lib/open-sign-in-popup";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import type { AgentSignIn } from "@/shared/agent-clis";
import { WORKER_TYPE_LABELS } from "@/shared/worker-types";
import { failureText } from "./copy";

const writeClipboard = (text: string) => navigator.clipboard.writeText(text);

function Progress({ children }: { children: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
      {children}
    </p>
  );
}

/** Codex and Antigravity sign-in, from any device. Claude's lives in its account settings. */
export function AgentSignInDialog() {
  useI18nSnapshot();
  const native = useRuntimeAPIs().native;
  const { signInType, codeDraft, copied, error } = useManagerSnapshot(agentCliManager);
  if (!signInType) return null;

  const signIn = agentCliManager.signIn();
  const agent = WORKER_TYPE_LABELS[signInType];
  const phase = signIn?.phase ?? "starting";
  const ended = phase === "completed" || phase === "failed" || phase === "cancelled";
  const openPage = (url: string) => {
    if (native?.openExternal) void native.openExternal({ url });
    else openSignInPopup(url);
  };

  const waiting = (current: AgentSignIn) => (
    <div className="space-y-4">
      <p className="text-sm">
        {t(current.userCode ? "agentClis.signIn.userCodeHelp" : current.method === "browser" ? "agentClis.signIn.browserHelp" : "agentClis.signIn.pasteHelp")}
      </p>
      {current.userCode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-4 py-3">
          <code className="text-2xl font-semibold tracking-widest [overflow-wrap:anywhere] select-all">{current.userCode}</code>
          <Button variant="outline" className="max-md:min-h-11" onClick={() => void agentCliManager.copy("code", writeClipboard)}>
            {copied === "code" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {t(copied === "code" ? "agentClis.signIn.copied" : "agentClis.signIn.copyCode")}
          </Button>
        </div>
      )}
      {current.url && (
        <div className="flex flex-wrap gap-2 max-md:[&_button]:min-h-11">
          <Button variant={current.method === "browser" ? "outline" : "default"} onClick={() => openPage(current.url!)}>
            <ExternalLink aria-hidden="true" />{t("agentClis.signIn.openPage")}
          </Button>
          <Button variant="outline" onClick={() => void agentCliManager.copy("link", writeClipboard)}>
            {copied === "link" ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {t(copied === "link" ? "agentClis.signIn.copied" : "agentClis.signIn.copyLink")}
          </Button>
        </div>
      )}
      {current.acceptsCode ? (
        <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void agentCliManager.submitCode(); }}>
          <Label htmlFor="agent-sign-in-code">{t("agentClis.signIn.codeLabel")}</Label>
          <div className="flex gap-2 max-md:[&>*]:min-h-11">
            <Input
              id="agent-sign-in-code"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              className="min-w-0 flex-1 font-mono max-md:text-base"
              value={codeDraft}
              onChange={(event) => agentCliManager.setCodeDraft(event.currentTarget.value)}
            />
            <Button type="submit" disabled={!codeDraft.trim()}>{t("agentClis.signIn.submitCode")}</Button>
          </div>
        </form>
      ) : current.workerType === "antigravity" ? <Progress>{t("agentClis.signIn.verifying")}</Progress> : null}
      {current.method === "browser" && (
        <Button variant="link" className="h-auto px-0" onClick={() => void agentCliManager.startSignIn(current.workerType, "code")}>
          {t("agentClis.signIn.useCode")}
        </Button>
      )}
    </div>
  );

  return (
    <Dialog open onOpenChange={(open) => { if (!open) agentCliManager.closeSignIn(); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-md">
        <DialogHeader className="pr-8">
          <DialogTitle>{t(`agentClis.signIn.${signInType}`)}</DialogTitle>
          <DialogDescription>{t("agentClis.signIn.description", { agent })}</DialogDescription>
        </DialogHeader>

        {error ? (
          <ErrorNotice error={buildInlineError(error, { source: agent, action: t(`agentClis.signIn.${signInType}`) })} />
        ) : phase === "installing" ? <Progress>{t("agentClis.signIn.installing", { agent })}</Progress>
          : phase === "starting" ? <Progress>{t("agentClis.signIn.starting")}</Progress>
            : phase === "waiting" && signIn ? waiting(signIn)
              : (
                <div role="status" className="flex items-start gap-2 text-sm">
                  {phase === "completed"
                    ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                    : <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />}
                  <div className="min-w-0">
                    <p>
                      {phase === "completed" ? t("agentClis.signIn.completed", { agent })
                        : phase === "cancelled" ? t("agentClis.signIn.cancelled")
                          : t("agentClis.signIn.failed", { reason: failureText(signIn?.failure) })}
                    </p>
                    {signIn?.detail && <p className="mt-1 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{signIn.detail}</p>}
                  </div>
                </div>
              )}

        <DialogFooter>
          {(error || (ended && phase !== "completed")) ? (
            <Button variant="outline" onClick={() => void agentCliManager.startSignIn(signInType, "code")}>{t("agentClis.signIn.retry")}</Button>
          ) : null}
          <Button variant={phase === "completed" ? "default" : "ghost"} onClick={() => agentCliManager.closeSignIn()}>
            {phase === "completed" ? t("agentClis.signIn.done") : t("common.cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
