import { useMemo } from "react";
import { StateManager } from "@/lib/state-manager";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { ArrowDown, ArrowUp, ChevronRight, GripVertical, Plus, Power, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import { CliBrandIcon } from "@/components/cli-brand-icons";
import { useIsMobile } from "@/hooks/use-mobile";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { SettingsSheet } from "./SettingsSheet";
import { SettingsSubpage } from "./SettingsSubpage";
import { workerPriority, WorkerPriorityManager } from "./WorkerPriorityManager";
import type { AccountRecord, WorkerAvailability, WorkerModelCatalog, WorkerType } from "@/interface/home/types";
import { buildInlineError, parseBooleanSetting } from "@/interface/home/utils";
import type { AppErrorDescriptor } from "@/lib/app-errors";
import { cn } from "@/lib/utils";
import { ErrorNotice } from "@/components/home/ErrorNotice";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { getWorkerAvailabilityMessage } from "./worker-availability-copy";
import { ClaudeModelGatewaySettings } from "./ClaudeModelGatewaySettings";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import type { ClaudeAccountAuthManager } from "@/interface/home/ClaudeAccountAuthManager";
import { SubscriptionSettings } from "@/components/home/SubscriptionStrip";
import { ClaudeAccountSettings } from "./ClaudeAccountSettings";
import { sortModelOptions } from "@/shared/model-order";

interface AgentsSettingsPanelProps {
  settings: Record<string, string>;
  setSetting: (key: string, value: string) => void;
  settingsWorkers: WorkerAvailability[];
  accounts: AccountRecord[];
  onAccountsChanged: (accounts: AccountRecord[]) => void;
  onRefreshAccounts: () => Promise<void>;
  workerModels?: Partial<WorkerModelCatalog>;
  workerModelsRefreshing?: boolean;
  workerCatalogQuery: {
    isError: boolean;
    isFetching?: boolean;
    error: unknown;
    data?: { diagnostics?: AppErrorDescriptor[] };
  };
  onRefreshWorkerCatalog: () => void;
  workerCatalogRefreshing: boolean;
  secretStates?: Record<string, { configured: boolean }>;
  settingsDirtyKeys?: Set<string>;
  claudeAccountAuthManager: ClaudeAccountAuthManager;
}

export function AgentsSettingsPanel({
  settings,
  setSetting,
  settingsWorkers,
  accounts,
  onAccountsChanged,
  onRefreshAccounts,
  workerModels,
  workerModelsRefreshing = false,
  workerCatalogQuery,
  onRefreshWorkerCatalog,
  workerCatalogRefreshing,
  secretStates,
  settingsDirtyKeys,
  claudeAccountAuthManager,
}: AgentsSettingsPanelProps) {
  useI18nSnapshot();
  const runtimeApis = useRuntimeAPIs();
  const manager = useMemo(() => new StateManager({
    selected: null as WorkerType | null,
    accountActionError: null as unknown,
    pendingAccountAction: null as string | null,
    confirmingDeleteAccountId: null as string | null,
  }), []);
  const { selected, accountActionError, pendingAccountAction, confirmingDeleteAccountId } = useManagerSnapshot(manager);
  const mobile = useIsMobile();
  const priority = workerPriority(settings, settingsWorkers);
  const dragManager = useMemo(() => new WorkerPriorityManager(), []);
  const { drag } = useManagerSnapshot(dragManager);
  const yoloEnabled = parseBooleanSetting(settings.WORKER_YOLO_MODE, true);
  const worker = priority.rows.find((item) => item.type === selected);
  const rank = worker ? priority.ready.indexOf(worker.type) : -1;
  const workerAccounts = accounts.filter((account) => account.cliType === selected);
  const modelOptions = worker ? sortModelOptions(workerModels?.[worker.type] ?? []) : [];
  const availabilityMessage = worker && getWorkerAvailabilityMessage(worker);

  const updateOrder = (order: WorkerType[] | null) => {
    if (!order) return;
    const first = order.find((type) => settingsWorkers.some((entry) => entry.type === type && entry.availability.status === "ok"));
    if (!first) return;
    setSetting("WORKER_ALLOWED_TYPES", JSON.stringify(order));
    setSetting("WORKER_DEFAULT_TYPE", first);
  };

  const selectWorker = (type: WorkerType | null) => {
    manager.patch({ selected: type, confirmingDeleteAccountId: null, accountActionError: null });
  };

  const workerProvider = (workerType: WorkerType) => {
    if (workerType === "claude") return "anthropic";
    if (workerType === "antigravity") return "google";
    if (workerType === "opencode") return "opencode";
    return "openai";
  };

  const runAccountAction = async (actionKey: string, action: () => Promise<void>) => {
    manager.setKey("accountActionError", null);
    manager.setKey("pendingAccountAction", actionKey);
    try {
      await action();
      await onRefreshAccounts();
    } catch (error) {
      manager.setKey("accountActionError", error);
    } finally {
      manager.setKey("pendingAccountAction", null);
    }
  };

  const createLocalAccount = (worker: WorkerAvailability) => runAccountAction(`create:${worker.type}`, async () => {
    const nextAccount = await runtimeApis.accounts.create({
        id: `local-session-${worker.type}`,
        cliType: worker.type,
        provider: workerProvider(worker.type),
        type: "external",
        label: worker.type === "codex"
          ? t("settings.agents.codexSubscriptionLabel")
          : t("settings.agents.localAccountLabel", { worker: worker.label }),
        authMode: "local_session",
        authRef: `local:${worker.type}`,
    }) as AccountRecord;
    onAccountsChanged([...accounts.filter((account) => account.id !== nextAccount.id), nextAccount]);
  });

  const setAccountEnabled = (account: AccountRecord, enabled: boolean) => runAccountAction(`enabled:${account.id}`, async () => {
    const nextAccount = await runtimeApis.accounts.update({
      accountId: account.id,
      body: { enabled },
    }) as AccountRecord;
    onAccountsChanged(accounts.map((item) => (item.id === nextAccount.id ? nextAccount : item)));
  });

  const deleteAccount = (account: AccountRecord) => {
    void runAccountAction(`delete:${account.id}`, async () => {
      await runtimeApis.accounts.remove({
        accountId: account.id,
      });
      onAccountsChanged(accounts.filter((item) => item.id !== account.id));
    }).finally(() => manager.setKey("confirmingDeleteAccountId", null));
  };

  const refreshAccountStatus = (account: AccountRecord) => runAccountAction(`status:${account.id}`, async () => {
    const nextAccount = await runtimeApis.accounts.refreshStatus({
      accountId: account.id,
    }) as AccountRecord;
    onAccountsChanged(accounts.map((item) => (item.id === nextAccount.id ? nextAccount : item)));
  });

  const formatTokenCount = (value: number | null | undefined) => (
    typeof value === "number" && Number.isFinite(value) ? new Intl.NumberFormat().format(value) : null
  );

  const formatTokenQuota = (worker: WorkerAvailability) => {
    const quota = worker.tokenQuota;
    if (!quota) {
      return t("settings.agents.monthlyTokensUnknown");
    }

    const remaining = formatTokenCount(quota.remainingTokens);
    const limit = formatTokenCount(quota.monthlyLimitTokens);
    const used = formatTokenCount(quota.usedTokens);

    if (quota.status === "reported" && remaining) {
      return limit
        ? t("settings.agents.monthlyTokensRemainingOf", { remaining, limit })
        : t("settings.agents.monthlyTokensRemaining", { remaining });
    }

    if (quota.status === "usage_only" && used) {
      return t("settings.agents.monthlyTokensUsageOnly", { used });
    }

    return t("settings.agents.monthlyTokensUnknown");
  };

  const accountActions = (account: AccountRecord, managed = false) => {
    const name = account.label || account.id;
    const busy = pendingAccountAction !== null;
    return (
      <div className="flex items-center gap-1">
        {!managed && (
          <Button variant="ghost" size="icon" className="max-md:size-11" disabled={busy}
            aria-label={t("settings.agents.refreshAccountStatus", { account: name })}
            onClick={() => refreshAccountStatus(account)}>
            <RefreshCw className={cn(pendingAccountAction === `status:${account.id}` && "animate-spin")} />
          </Button>
        )}
        <Button variant="ghost" size="icon" className="max-md:size-11" disabled={busy}
          aria-label={account.enabled ? t("settings.agents.disableAccount", { account: name }) : t("settings.agents.enableAccount", { account: name })}
          onClick={() => setAccountEnabled(account, !account.enabled)}>
          <Power className={account.enabled ? "text-primary" : "text-muted-foreground"} />
        </Button>
        {confirmingDeleteAccountId === account.id ? (
          <>
            <Button variant="destructive" disabled={busy} aria-label={t("settings.agents.confirmDeleteAccountAction", { account: name })}
              onClick={() => deleteAccount(account)}>
              {t("settings.agents.confirmDeleteAccountLabel")}
            </Button>
            <Button variant="ghost" size="icon" disabled={busy} aria-label={t("settings.agents.cancelDeleteAccount", { account: name })}
              onClick={() => manager.setKey("confirmingDeleteAccountId", null)}>
              <X />
            </Button>
          </>
        ) : (
          <Button variant="ghost" size="icon" className="max-md:size-11" disabled={busy}
            aria-label={t("settings.agents.deleteAccount", { account: name })}
            onClick={() => manager.setKey("confirmingDeleteAccountId", account.id)}>
            <Trash2 />
          </Button>
        )}
      </div>
    );
  };

  const status = (item: WorkerAvailability) => {
    const state = item.availability.status;
    const disabled = state === "ok" && !priority.ready.includes(item.type);
    return (
      <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <span className={cn("size-2 shrink-0 rounded-full", disabled ? "bg-muted-foreground" : state === "ok"
          ? "bg-emerald-500 dark:bg-emerald-300" : state === "warning" ? "bg-amber-500" : "bg-destructive")} />
        {disabled ? t("settings.agents.accountDisabled") : t(`settings.agents.availability.${state}`)}
      </span>
    );
  };

  const renderClaudeAccounts = (inDetails: boolean) => (
    <ClaudeAccountSettings
      accounts={accounts}
      manager={claudeAccountAuthManager}
      onRefreshAccounts={onRefreshAccounts}
      accountActions={inDetails ? accountActions : undefined}
      summaryOnly={!inDetails && selected === "claude"}
      onManage={mobile && !inDetails && priority.rows.some((item) => item.type === "claude")
        ? () => selectWorker("claude") : undefined}
    />
  );
  const gateway = (
    <ClaudeModelGatewaySettings settings={settings} setSetting={setSetting} dirtyKeys={settingsDirtyKeys} secretStates={secretStates} />
  );
  const otherAccounts = workerAccounts.filter((account) => selected !== "claude" || !["isolated_cli_home", "local_session"].includes(account.authMode));
  const detailTitle = worker && (
    <>
      <CliBrandIcon workerType={worker.type} className="size-6 shrink-0 text-primary" />
      {worker.label}
    </>
  );
  const details = worker && (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 border-b pb-3" aria-live="polite">
        {status(worker)}
        {rank >= 0 && (
          <>
            <span className="border-l pl-2 text-sm text-muted-foreground">{t("settings.agents.priorityRank", { rank: String(rank + 1) })}</span>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
              {rank > 0 && (
                <Button variant="outline" className="max-md:h-11" onClick={() => updateOrder(priority.move(worker.type, priority.ready[0]))}>
                  {t("settings.agents.makeDefault")}
                </Button>
              )}
              <Button variant="ghost" size="icon" className="max-md:size-11" disabled={rank === 0}
                aria-label={t("settings.agents.moveWorkerUp", { worker: worker.label })}
                onClick={() => updateOrder(priority.move(worker.type, priority.ready[rank - 1]))}>
                <ArrowUp />
              </Button>
              <Button variant="ghost" size="icon" className="max-md:size-11" disabled={rank === priority.ready.length - 1}
                aria-label={t("settings.agents.moveWorkerDown", { worker: worker.label })}
                onClick={() => updateOrder(priority.move(worker.type, priority.ready[rank + 1]))}>
                <ArrowDown />
              </Button>
            </div>
          </>
        )}
      </div>
      {availabilityMessage && <p className="text-sm break-words text-muted-foreground">{availabilityMessage}</p>}
      <div className="space-y-2">
        {selected === "claude" ? renderClaudeAccounts(true) : <h3 className="text-lg font-semibold">{t("settings.agents.accounts")}</h3>}
        {otherAccounts.map((account) => (
          <div className="flex flex-wrap items-center justify-between gap-2" key={account.id}>
            <span className="min-w-0 break-all">
              {account.label || account.id}
              {!account.enabled && <span className="ml-2 text-muted-foreground">{t("settings.agents.accountDisabled")}</span>}
            </span>
            {accountActions(account)}
          </div>
        ))}
        {selected !== "claude" && !otherAccounts.length && <p className="text-sm text-muted-foreground">{t("settings.agents.accountsNone")}</p>}
        {!workerAccounts.some((account) => account.authMode === "local_session") && (
          <Button variant="ghost" className="-ml-2 text-primary max-md:h-11" disabled={pendingAccountAction !== null} onClick={() => createLocalAccount(worker)}>
            <Plus />{t("settings.agents.addLocalAccount")}
          </Button>
        )}
        {!!accountActionError && (
          <ErrorNotice error={buildInlineError(accountActionError, {
            source: t("settings.agents.accountActionErrorSource"),
            action: t("settings.agents.updateAccountAction"),
          })} />
        )}
      </div>
      <div>
        <SettingsSubpage title={mobile && selected === "claude" ? t("settings.agents.modelsGateway") : t("settings.tabs.models")}>
          {mobile && selected === "claude" && gateway}
          <div className="divide-y">
            {modelOptions.length > 0 ? modelOptions.map((model) => (
              <div key={model.value} className="flex items-center justify-between gap-2 py-3 break-all">
                {model.label}
                {model.source === "gateway" && <span className="text-xs text-muted-foreground">{t("settings.agents.modelSource.gateway")}</span>}
              </div>
            )) : <span>{workerModelsRefreshing ? t("settings.models.loadingModels") : t("settings.agents.noModelsReported")}</span>}
          </div>
        </SettingsSubpage>
        <SettingsSubpage title={t("settings.agents.installation")}>
          <dl className="grid gap-x-3 gap-y-2 text-muted-foreground sm:grid-cols-[max-content_minmax(0,1fr)]">
            <dt className="font-medium text-foreground">{t("settings.agents.installedDir")}</dt>
            <dd className="break-all" title={worker.installation?.path ?? undefined}>
              {worker.installation?.dir ?? (worker.availability.binary ? t("common.unknown") : t("settings.agents.notInstalled"))}
            </dd>
            <dt className="font-medium text-foreground">{t("settings.agents.monthlyTokens")}</dt>
            <dd title={worker.tokenQuota?.source}>{formatTokenQuota(worker)}</dd>
          </dl>
        </SettingsSubpage>
      </div>
    </div>
  );

  return (
    <div>
      <section aria-label={t("settings.agents.workerAvailability")}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-xl font-semibold">{t("settings.agents.autoPriority")}</h3>
          <Button variant="ghost" onClick={onRefreshWorkerCatalog} disabled={workerCatalogRefreshing}
            className="-mr-2 max-md:size-11" aria-label={t("settings.agents.refreshAvailability")}>
            <RefreshCw className={cn("size-4", workerCatalogRefreshing && "animate-spin")} />
            <span className="hidden md:inline">{t("settings.agents.refresh")}</span>
          </Button>
        </div>
        <p className="mb-2 text-sm text-muted-foreground">{t("settings.agents.autoPriorityHelp")}</p>
        <div className="divide-y border-b">
          {priority.rows.map((item) => {
            const index = priority.ready.indexOf(item.type);
            const enabled = index >= 0;
            const movable = enabled && priority.ready.length > 1;
            const isDefault = index === 0;
            const openDetails = () => selectWorker(item.type);
            return (
              <div key={item.type} data-worker-priority={enabled ? item.type : undefined}
                className={cn("relative flex min-h-16 items-center gap-2 md:min-h-12 md:gap-4",
                  drag?.type === item.type && "bg-muted",
                  drag?.target === item.type && drag.type !== item.type && (index < priority.ready.indexOf(drag.type)
                    ? "shadow-[inset_0_2px_var(--primary)]" : "shadow-[inset_0_-2px_var(--primary)]"))}>
                <button
                  type="button"
                  disabled={!movable}
                  className="-ml-3 grid size-11 shrink-0 touch-none place-items-center text-muted-foreground select-none enabled:cursor-grab enabled:hover:text-primary enabled:active:cursor-grabbing disabled:opacity-30 md:-mr-3 md:size-9"
                  aria-label={t("settings.agents.reorder", { worker: item.label })}
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    updateOrder(priority.move(item.type, priority.ready[index + (event.key === "ArrowUp" ? -1 : 1)]));
                  }}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || !event.isPrimary) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    dragManager.start(event.pointerId, item.type);
                  }}
                  onPointerMove={(event) => {
                    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>("[data-worker-priority]");
                    const target = priority.ready.find((type) => type === row?.dataset.workerPriority);
                    if (target) dragManager.hover(event.pointerId, target);
                  }}
                  onPointerUp={(event) => {
                    const drop = dragManager.finish(event.pointerId);
                    if (drop) updateOrder(priority.move(drop.type, drop.target));
                  }}
                  onLostPointerCapture={(event) => dragManager.finish(event.pointerId)}
                  onPointerCancel={(event) => dragManager.finish(event.pointerId)}
                >
                  <GripVertical className="size-5" />
                </button>
                <span className="hidden w-4 text-center tabular-nums md:block">{enabled && index + 1}</span>
                <button type="button" className="flex min-h-12 min-w-0 flex-1 items-center gap-3 py-2 text-left hover:text-primary" onClick={openDetails}>
                  <CliBrandIcon workerType={item.type} className="size-5 shrink-0" />
                  <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-center md:gap-2">
                    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 text-base font-semibold md:text-sm">
                      {item.label}
                      {isDefault && <span className="hidden text-sm font-medium text-primary md:inline" title={t("settings.agents.defaultWorker")}>{t("settings.agents.default")}</span>}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2 md:w-[37%]">
                      {status(item)}
                      {isDefault && <span className="text-sm text-primary md:hidden">{t("settings.agents.default")}</span>}
                    </span>
                  </span>
                </button>
                <Switch
                  aria-label={t("settings.agents.toggleWorker", { worker: item.label })}
                  checked={enabled}
                  className={switchStyle}
                  disabled={item.availability.status !== "ok" || (enabled && priority.ready.length === 1)}
                  onCheckedChange={() => updateOrder(priority.toggle(item.type))}
                />
                <button type="button" className="-mr-3 grid size-11 shrink-0 place-items-center text-muted-foreground hover:text-primary md:size-9" onClick={openDetails}
                  aria-label={t("settings.agents.details", { worker: item.label })}>
                  <ChevronRight className="size-4" />
                </button>
              </div>
            );
          })}
        </div>
      </section>
      {workerCatalogQuery.isError ? (
        <ErrorNotice error={buildInlineError(workerCatalogQuery.error, {
          source: t("settings.agents.errorSource"), action: t("settings.agents.loadWorkerAvailability"),
        })} />
      ) : null}
      <div className="flex items-center justify-between gap-3 border-b py-4">
        <div className="flex items-center gap-3">
          <TriangleAlert className="size-5 shrink-0 text-primary" />
          <div>
            <label htmlFor="WORKER_YOLO_MODE" className="text-base font-semibold md:text-sm">{t("settings.agents.dangerouslySkipPermissions")}</label>
            <p id="permission-hint" className="text-sm text-muted-foreground">{t("settings.agents.permissionHint")}</p>
          </div>
        </div>
        <Switch
          id="WORKER_YOLO_MODE"
          aria-label={t("settings.agents.toggleDangerouslySkipPermissions")}
          aria-describedby="permission-hint"
          className={switchStyle}
          checked={yoloEnabled}
          onCheckedChange={(checked) => setSetting("WORKER_YOLO_MODE", checked ? "true" : "false")}
        />
      </div>
      <SubscriptionSettings />
      {renderClaudeAccounts(false)}
      {!mobile && gateway}

      {mobile ? (
        <SettingsSheet title={detailTitle} open={!!worker} onOpenChange={(open) => { if (!open) selectWorker(null); }}>
          {details}
        </SettingsSheet>
      ) : (
        <Dialog open={!!worker} onOpenChange={(open) => { if (!open) selectWorker(null); }}>
          <DialogContent className="flex max-h-[85dvh] flex-col overflow-y-auto p-6 shadow-[0_0_0_100vmax_rgb(0_0_0/0.4)] sm:max-w-xl">
            <DialogTitle className="flex items-center gap-3 text-xl font-semibold">{detailTitle}</DialogTitle>
            {details}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

const switchStyle = "after:absolute after:-inset-y-3 after:inset-x-0 [&>span]:bg-white aria-[checked=false]:bg-muted-foreground/60 max-md:scale-110";
