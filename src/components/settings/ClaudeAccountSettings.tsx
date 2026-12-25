"use client";

import { lazy, Suspense, useCallback, type ReactNode } from "react";
import { Check, CheckCircle2, ClipboardPaste, Copy, ExternalLink, LogIn, LogOut, RefreshCw, Plus, Trash2 } from "lucide-react";
import type { AccountRecord } from "@/interface/home/types";
import type { ClaudeAccountAuthManager } from "@/interface/home/ClaudeAccountAuthManager";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import { openSignInPopup } from "@/lib/open-sign-in-popup";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { buildInlineError } from "@/interface/home/utils";
import { cn } from "@/lib/utils";
import { ErrorNotice } from "@/components/home/ErrorNotice";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";

const ManagedTerminalViewport = lazy(
  () => import("@/components/ManagedTerminalViewport").then((module) => ({ default: module.ManagedTerminalViewport })),
);

function phaseLabel(phase: string) {
  const supported = new Set(["idle", "authenticating", "verifying", "completed", "failed", "cancelled", "interrupted"]);
  return t(`settings.agents.claudeAuth.phase.${supported.has(phase) ? phase : "idle"}`);
}

function accountStatusLabel(status: string | null) {
  if (status === "available") return t("settings.agents.claudeAuth.status.available");
  if (status === "authenticating" || status === "verifying") return phaseLabel(status);
  if (status === "quota_blocked" || status === "quota_exhausted") return t("settings.agents.claudeAuth.status.quotaBlocked");
  if (status === "unknown") return t("common.unknown");
  return t("settings.agents.claudeAuth.status.signInRequired");
}

export function ClaudeAccountSettings({
  accounts,
  manager,
  onRefreshAccounts,
  accountActions,
  accountSwitch,
}: {
  accounts: AccountRecord[];
  manager: ClaudeAccountAuthManager;
  onRefreshAccounts: () => Promise<void>;
  accountActions: (account: AccountRecord, managed: boolean) => ReactNode;
  accountSwitch: (account: AccountRecord) => ReactNode;
}) {
  useI18nSnapshot();
  const state = useManagerSnapshot(manager);
  const managedAccounts = accounts.filter(
    (account) => account.cliType === "claude" && ["isolated_cli_home", "local_session"].includes(account.authMode),
  );
  const isolatedAccounts = managedAccounts.filter((account) => account.authMode === "isolated_cli_home");
  const purgeAccount = isolatedAccounts.find((account) => account.id === state.purgeAccountId) ?? null;
  const removeAccount = isolatedAccounts.find((account) => account.id === state.removeAccountId) ?? null;
  const active = state.phase === "authenticating" || state.phase === "verifying";
  const runtimeApis = useRuntimeAPIs();
  const canReadClipboard = typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";

  const refreshAccounts = useCallback(async () => {
    await onRefreshAccounts();
  }, [onRefreshAccounts]);
  const handleTerminalExit = useCallback(() => {
    void manager.refreshAfterTerminalExit().then(refreshAccounts);
  }, [manager, refreshAccounts]);
  const terminalId = state.terminalId;
  const handleSignInUrl = useCallback((url: string) => {
    if (terminalId) manager.setSignInUrl(terminalId, url);
  }, [manager, terminalId]);
  const openSignInUrl = useCallback(() => {
    const url = manager.getSnapshot().signInUrl;
    if (!url) return;
    if (runtimeApis.native?.openExternal) {
      void runtimeApis.native.openExternal({ url });
    } else {
      openSignInPopup(url);
    }
  }, [manager, runtimeApis.native]);
  const copySignInUrl = useCallback(() => {
    void manager.copySignInUrl((text) => navigator.clipboard.writeText(text));
  }, [manager]);
  const pasteCodeFromClipboard = useCallback(() => {
    void navigator.clipboard.readText().then((text) => manager.setCodeDraft(text.trim())).catch(() => undefined);
  }, [manager]);
  const submitCode = useCallback(() => {
    void manager.submitCode((id, data) => runtimeApis.terminals.input({ terminalId: id, body: { data } }));
  }, [manager, runtimeApis.terminals]);
  const runAndRefresh = useCallback(async (action: () => Promise<boolean>) => {
    const completed = await action();
    if (completed) await refreshAccounts();
  }, [refreshAccounts]);

  return (
    <section className="space-y-2" aria-label={t("settings.agents.claudeAuth.sectionAriaLabel")}>
      {managedAccounts.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground">
          {t("settings.agents.claudeAuth.empty")}
        </p>
      ) : (
        <div className="space-y-2">
          {managedAccounts.map((account) => {
            const isIsolated = account.authMode === "isolated_cli_home";
            const canResume = account.status !== "available"
              && account.status !== "quota_blocked"
              && account.status !== "quota_exhausted";
            const name = (
              <span className="flex min-w-0 flex-col gap-x-4 gap-y-1 text-left md:flex-row md:flex-wrap md:items-center">
                <span className="font-medium break-all">{account.label || account.id}</span>
                <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                  <span className={cn("size-2 shrink-0 rounded-full", !account.enabled ? "bg-muted-foreground" :
                    account.status === "available" ? "bg-emerald-500 dark:bg-emerald-300" : "bg-amber-500")} />
                  {!account.enabled && account.status === "available"
                    ? t("settings.agents.accountDisabled")
                    : accountStatusLabel(account.status)}
                </span>
              </span>
            );
            return (
              <div key={account.id} className="flex flex-wrap items-center justify-between gap-2 py-1">
                <div className="flex min-w-0 items-center gap-3">
                  {accountSwitch(account)}
                  <div className="min-w-0">
                    {name}
                    {account.label && account.label !== account.id && <p className="break-all font-mono text-xs text-muted-foreground">{account.id}</p>}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1 max-md:[&_button]:min-h-11">
                  {accountActions(account, true)}
                  <Button type="button" size="sm" variant="ghost" disabled={state.pending} onClick={() => void runAndRefresh(() => manager.refreshStatus(account.id))}>
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    {t("settings.agents.claudeAuth.refresh")}
                  </Button>
                  {canResume ? (
                    <Button type="button" size="sm" variant="outline" disabled={state.pending} onClick={() => void manager.resume(account.id)}>
                      <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
                      {t("settings.agents.claudeAuth.signIn")}
                    </Button>
                  ) : isIsolated ? (
                    <Button type="button" size="sm" variant="outline" disabled={state.pending} onClick={() => void runAndRefresh(() => manager.logout(account.id))}>
                      <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                      {t("settings.agents.claudeAuth.logout")}
                    </Button>
                  ) : null}
                  {isIsolated ? (
                    <>
                      <Button type="button" size="sm" variant="ghost" disabled={state.pending} onClick={() => manager.openRemove(account.id)}>
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t("settings.agents.claudeAuth.remove")}
                      </Button>
                      <Button type="button" size="sm" variant="destructive" disabled={state.pending} onClick={() => manager.openPurge(account.id)}>
                        {t("settings.agents.claudeAuth.purge")}
                      </Button>
                    </>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex flex-col items-start md:flex-row md:flex-wrap md:gap-4">
        <Button variant="ghost" className="-ml-2 gap-2 max-md:h-11 max-md:text-base max-md:text-primary" disabled={state.pending} onClick={() => void runAndRefresh(() => manager.beginLocalSignIn())}>
          <LogIn />
          {t("settings.agents.claudeAuth.signInLocal")}
        </Button>
        <Button variant="ghost" className="-ml-2 gap-2 max-md:h-11 max-md:text-base max-md:text-primary" onClick={() => manager.openConnect()}>
          <Plus />
          {t("settings.agents.claudeAuth.connect")}
        </Button>
      </div>

      {state.error ? (
        <ErrorNotice error={buildInlineError(state.error, {
          source: t("settings.agents.claudeAuth.errorSource"),
          action: t("settings.agents.claudeAuth.errorAction"),
        })} />
      ) : null}

      <Dialog open={state.open} onOpenChange={(open) => manager.setOpen(open)}>
        <DialogContent className="flex max-h-[min(760px,calc(100dvh-2rem))] flex-col overflow-y-auto sm:max-w-2xl max-md:[&>[data-slot=dialog-close]]:top-[calc(env(safe-area-inset-top)+0.5rem)] max-md:top-[var(--omni-viewport-offset-top,0px)] max-md:h-[var(--omni-viewport-height,100dvh)] max-md:max-h-none max-md:max-w-none max-md:translate-y-0 max-md:rounded-none max-md:pt-[max(1.25rem,env(safe-area-inset-top))] max-md:pb-[max(1.25rem,env(safe-area-inset-bottom))]">
          <DialogHeader>
            <DialogTitle>{t("settings.agents.claudeAuth.title")}</DialogTitle>
            <DialogDescription>{t("settings.agents.claudeAuth.description")}</DialogDescription>
          </DialogHeader>

          {state.loginMode === "isolated" && state.phase === "idle" && !state.accountId ? (
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void runAndRefresh(() => manager.begin()); }}>
              <div className="space-y-2">
                <Label htmlFor="claude-account-label">{t("settings.agents.claudeAuth.accountLabel")}</Label>
                <Input
                  id="claude-account-label"
                  autoComplete="off"
                  value={state.label}
                  placeholder={t("settings.agents.claudeAuth.accountLabelPlaceholder")}
                  onChange={(event) => manager.patchDraft({ label: event.currentTarget.value })}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="claude-account-email">{t("settings.agents.claudeAuth.email")}</Label>
                <Input
                  id="claude-account-email"
                  type="email"
                  autoComplete="email"
                  value={state.email}
                  placeholder={t("settings.agents.claudeAuth.emailPlaceholder")}
                  onChange={(event) => manager.patchDraft({ email: event.currentTarget.value })}
                />
                <p className="text-xs text-muted-foreground">{t("settings.agents.claudeAuth.emailHelp")}</p>
              </div>
              <div className="flex items-center gap-3 rounded-lg border border-border/60 p-3">
                <Switch id="claude-account-sso" checked={state.sso} onCheckedChange={(sso) => manager.patchDraft({ sso })} />
                <Label htmlFor="claude-account-sso" className="flex-col items-start gap-1">
                  <span>{t("settings.agents.claudeAuth.sso")}</span>
                  <span className="text-xs font-normal text-muted-foreground">{t("settings.agents.claudeAuth.ssoHelp")}</span>
                </Label>
              </div>
              <DialogFooter className="mx-0 mb-0 px-0 pb-0">
                <Button type="button" variant="ghost" onClick={() => manager.setOpen(false)}>{t("common.cancel")}</Button>
                <Button type="submit" disabled={state.pending || !state.label.trim()}>
                  {state.pending ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <LogIn className="h-4 w-4" aria-hidden="true" />}
                  {t("settings.agents.claudeAuth.startSignIn")}
                </Button>
              </DialogFooter>
            </form>
          ) : (
            <div className="-m-1 min-h-0 space-y-3 overflow-y-auto p-1">
              <div className="flex items-center justify-between gap-2 rounded-lg bg-muted/50 px-3 py-2">
                <div>
                  <p className="text-xs font-medium text-foreground">{phaseLabel(state.phase)}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {active ? t("settings.agents.claudeAuth.closeKeepsRunning") : t("settings.agents.claudeAuth.operationFinished")}
                  </p>
                </div>
                {state.phase === "completed" ? <CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden="true" /> : null}
              </div>

              {state.terminalId ? (
                <div className="h-[min(360px,45dvh)] overflow-hidden rounded-lg border border-border/60 bg-black p-1">
                  <Suspense fallback={<div className="flex h-full items-center justify-center text-xs text-white/60">{t("settings.agents.claudeAuth.loadingTerminal")}</div>}>
                    <ManagedTerminalViewport terminalId={state.terminalId} className="h-full" onExit={handleTerminalExit} onSignInUrl={handleSignInUrl} />
                  </Suspense>
                </div>
              ) : null}

              {state.terminalId && active ? (
                <div className="space-y-3 rounded-lg border border-border/60 p-3">
                  {state.signInUrl ? (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{t("settings.agents.claudeAuth.linkHelp")}</p>
                      <div className="flex flex-wrap gap-2 max-md:[&_button]:min-h-11">
                        <Button type="button" size="sm" onClick={openSignInUrl}>
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("settings.agents.claudeAuth.openLink")}
                        </Button>
                        <Button type="button" size="sm" variant="outline" onClick={copySignInUrl}>
                          {state.linkCopied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                          {state.linkCopied ? t("settings.agents.claudeAuth.linkCopied") : t("settings.agents.claudeAuth.copyLink")}
                        </Button>
                      </div>
                    </div>
                  ) : null}
                  <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); submitCode(); }}>
                    <Label htmlFor="claude-auth-code">{t("settings.agents.claudeAuth.codeLabel")}</Label>
                    <div className="flex gap-2 max-md:[&_button]:min-h-11 max-md:[&_input]:min-h-11">
                      <Input
                        id="claude-auth-code"
                        autoComplete="off"
                        autoCapitalize="off"
                        autoCorrect="off"
                        spellCheck={false}
                        className="min-w-0 flex-1 font-mono max-md:text-base"
                        value={state.codeDraft}
                        placeholder={t("settings.agents.claudeAuth.codePlaceholder")}
                        onChange={(event) => manager.setCodeDraft(event.currentTarget.value)}
                      />
                      {canReadClipboard ? (
                        <Button type="button" size="icon" variant="outline" onClick={pasteCodeFromClipboard} aria-label={t("settings.agents.claudeAuth.pasteCode")} title={t("settings.agents.claudeAuth.pasteCode")}>
                          <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
                        </Button>
                      ) : null}
                      <Button type="submit" disabled={state.codeSubmitting || !state.codeDraft.trim()}>
                        {state.codeSubmitting ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                        {t("settings.agents.claudeAuth.submitCode")}
                      </Button>
                    </div>
                  </form>
                  {state.error ? (
                    <ErrorNotice error={buildInlineError(state.error, {
                      source: t("settings.agents.claudeAuth.errorSource"),
                      action: t("settings.agents.claudeAuth.errorAction"),
                    })} />
                  ) : null}
                </div>
              ) : null}

              {state.operationError ? (
                <ErrorNotice error={{
                  source: t("settings.agents.claudeAuth.errorSource"),
                  action: t("settings.agents.claudeAuth.errorAction"),
                  message: state.operationError.message,
                }} />
              ) : null}

              <DialogFooter className="mx-0 mb-0 px-0 pb-0">
                {active ? (
                  <Button type="button" variant="destructive" disabled={state.pending} onClick={() => void runAndRefresh(() => manager.cancel())}>
                    {t("settings.agents.claudeAuth.cancelSignIn")}
                  </Button>
                ) : state.phase !== "completed" ? (
                  <Button type="button" variant="outline" disabled={state.pending} onClick={() => void manager.retry()}>
                    {t("settings.agents.claudeAuth.retry")}
                  </Button>
                ) : null}
                <Button type="button" variant={state.phase === "completed" ? "default" : "ghost"} onClick={() => manager.setOpen(false)}>
                  {state.phase === "completed" ? t("settings.agents.claudeAuth.dialogDone") : t("settings.agents.claudeAuth.dialogClose")}
                </Button>
              </DialogFooter>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={state.removeAccountId !== null} onOpenChange={(open) => { if (!open) manager.closeRemove(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("settings.agents.claudeAuth.removeTitle")}</DialogTitle>
            <DialogDescription>{t("settings.agents.claudeAuth.removeDescription", { account: removeAccount?.label || state.removeAccountId || "" })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => manager.closeRemove()}>{t("common.cancel")}</Button>
            <Button type="button" variant="destructive" disabled={state.pending} onClick={() => void runAndRefresh(() => manager.confirmRemove())}>
              {t("settings.agents.claudeAuth.removeConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={state.purgeAccountId !== null} onOpenChange={(open) => { if (!open) manager.closePurge(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("settings.agents.claudeAuth.purgeTitle")}</DialogTitle>
            <DialogDescription>{t("settings.agents.claudeAuth.purgeDescription", { account: purgeAccount?.label || state.purgeAccountId || "" })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="claude-purge-confirmation">{t("settings.agents.claudeAuth.purgeConfirmationLabel", { accountId: state.purgeAccountId || "" })}</Label>
            <Input
              id="claude-purge-confirmation"
              autoComplete="off"
              value={state.purgeConfirmation}
              onChange={(event) => manager.setPurgeConfirmation(event.currentTarget.value)}
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => manager.closePurge()}>{t("common.cancel")}</Button>
            <Button
              type="button"
              variant="destructive"
              disabled={state.pending || state.purgeConfirmation !== state.purgeAccountId}
              onClick={() => void runAndRefresh(() => manager.confirmPurge())}
            >
              {t("settings.agents.claudeAuth.purgeConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
