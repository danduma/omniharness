import type React from "react";
import { useCallback, useSyncExternalStore } from "react";
import { Bot, Box, Bug, ChevronLeft, ChevronRight, KeyRound, Mic, Settings, Terminal, X } from "lucide-react";
import { OmniHarnessMark } from "@/components/OmniHarnessMark";
import { useIsMobile } from "@/hooks/use-mobile";
import { homeUiStateManager } from "@/interface/home/HomeUiStateManager";
import { useOptionalRunnerRegistryContext } from "@/interface/runners/RunnerRegistryProvider";
import { appearancePreferencesManager } from "@/interface/home/AppearancePreferencesManager";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { requestBugDropOpen } from "@/components/BugDropBootstrap";
import type { SettingsDraftState } from "@/interface/home/SettingsDraftManager";
import type { AppErrorDescriptor } from "@/lib/app-errors";
import { appErrorKey } from "@/lib/app-errors";
import type { AccountRecord, SettingsResponse, SettingsTab, WorkerAvailability, WorkerCatalogResponse } from "@/interface/home/types";
import { cn } from "@/lib/utils";
import { ErrorNotice } from "@/components/home/ErrorNotice";
import { buildInlineError } from "@/interface/home/utils";
import { useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { GeneralSettingsPanel } from "./GeneralSettingsPanel";
import { PresetCommandsSettings } from "./PresetCommandsSettings";
import { CredentialsSettingsPanel } from "./CredentialsSettingsPanel";
import { AgentsSettingsPanel } from "./AgentsSettingsPanel";
import { VoiceSettingsPanel } from "@/components/voice/VoiceSettingsPanel";
import { voiceManager } from "@/interface/voice/VoiceManager";
import { RuntimeSettingsPanel } from "./RuntimeSettingsPanel";
import type { ClaudeAccountAuthManager } from "@/interface/home/ClaudeAccountAuthManager";

const SETTINGS_TABS: Array<{ value: SettingsTab; labelKey: string }> = [
  { value: "general", labelKey: "settings.tabs.general" },
  { value: "presets", labelKey: "settings.tabs.presets" },
  { value: "credentials", labelKey: "settings.tabs.credentials" },
  { value: "agents", labelKey: "settings.tabs.agents" },
  { value: "voice", labelKey: "settings.tabs.voice" },
  { value: "runtime", labelKey: "settings.tabs.runtime" },
];

const tabIcons = { general: Settings, presets: Terminal, credentials: KeyRound, agents: Bot, voice: Mic, runtime: Box };

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeSettingsTab: SettingsTab;
  setActiveSettingsTab: React.Dispatch<React.SetStateAction<SettingsTab>>;
  settingsDraft: SettingsDraftState;
  setSetting: (key: string, value: string) => void;
  discardSettingsDraft: () => void;
  secretStates?: Record<string, { configured: boolean; updatedAt: string; preview?: string }>;
  settingsWorkers: WorkerAvailability[];
  accounts: AccountRecord[];
  onAccountsChanged: (accounts: AccountRecord[]) => void;
  onRefreshAccounts: () => Promise<void>;
  workerCatalogQuery: {
    isError: boolean;
    isFetching?: boolean;
    error: unknown;
    data?: Partial<WorkerCatalogResponse> & { diagnostics?: AppErrorDescriptor[] };
  };
  onRefreshWorkerCatalog: () => void;
  workerCatalogRefreshing: boolean;
  settingsDiagnostics: AppErrorDescriptor[];
  resourceSnapshot?: SettingsResponse["resourceSnapshot"];
  saveSettings: {
    error: unknown;
    isPending: boolean;
    mutate: (variables: void, options: { onSuccess: () => void }) => void;
  };
  claudeAccountAuthManager: ClaudeAccountAuthManager;
  themeMode: "day" | "night";
}

export function SettingsDialog({
  open,
  onOpenChange,
  activeSettingsTab,
  setActiveSettingsTab,
  settingsDraft,
  setSetting,
  discardSettingsDraft,
  secretStates,
  settingsWorkers,
  accounts,
  onAccountsChanged,
  onRefreshAccounts,
  workerCatalogQuery,
  onRefreshWorkerCatalog,
  workerCatalogRefreshing,
  settingsDiagnostics,
  resourceSnapshot,
  saveSettings,
  claudeAccountAuthManager,
  themeMode,
}: SettingsDialogProps) {
  const appearancePreferences = useManagerSnapshot(appearancePreferencesManager);
  const subscriptions = useOptionalRunnerRegistryContext()?.subscriptions;
  const subscriptionsDirty = useSyncExternalStore(
    useCallback((notify) => subscriptions?.subscribe(notify) ?? (() => {}), [subscriptions]),
    () => !!subscriptions?.getSnapshot().draft,
    () => false,
  );
  useI18nSnapshot();
  const mobile = useIsMobile();
  const menuOpen = useManagerSelector(homeUiStateManager, (state) => state.settingsMenuOpen);
  const showMenu = mobile && menuOpen;
  const voiceSupported = useManagerSelector(voiceManager, (state) => state.supported);
  const serverSettingsDirty = settingsDraft.dirtyKeys.size > 0;
  const localPreferencesDirty = appearancePreferences.dirtyKeys.size > 0 || subscriptionsDirty;
  const isDirty = serverSettingsDirty || localPreferencesDirty;
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      discardSettingsDraft();
      appearancePreferencesManager.discardDraft();
      subscriptions?.discardDraft();
    }
    onOpenChange(nextOpen);
  };
  const handleCancel = () => handleOpenChange(false);
  const handleSave = () => {
    const isServerDirty = settingsDraft.dirtyKeys.size > 0;

    if (isServerDirty) {
      saveSettings.mutate(undefined, { onSuccess: () => subscriptions?.saveDraft() });
      return;
    }

    appearancePreferencesManager.saveDraft();
    subscriptions?.saveDraft();
    handleOpenChange(false);
  };

  const saveError = saveSettings.error ? (
    <div role="alert" className="max-h-[30dvh] shrink-0 overflow-y-auto px-5 py-2">
      <ErrorNotice error={buildInlineError(saveSettings.error, {
        source: t("mainMenu.settings"),
        action: t("common.save"),
      })} />
    </div>
  ) : null;
  const saveButton = (
    <Button
      variant={mobile ? "ghost" : "default"}
      className="min-w-20 max-md:h-auto max-md:min-h-11 max-md:min-w-0 max-md:px-0 max-md:whitespace-normal max-md:text-base max-md:text-primary"
      onClick={handleSave}
      disabled={saveSettings.isPending || !isDirty}
    >
      {isDirty ? t("common.save") : t("common.saved")}
    </Button>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="flex h-[var(--omni-viewport-height,100dvh)] max-w-none flex-col gap-0 overflow-hidden rounded-none bg-background p-0 max-md:top-[var(--omni-viewport-offset-top,0px)] max-md:translate-y-0 max-md:pt-[env(safe-area-inset-top)] max-md:pr-[env(safe-area-inset-right)] max-md:pb-[env(safe-area-inset-bottom)] max-md:pl-[env(safe-area-inset-left)] sm:max-w-none md:h-[min(50rem,calc(100dvh-3rem))] md:max-w-[min(68rem,calc(100vw-3rem))] md:flex-row md:rounded-2xl"
      >
        <DialogTitle className="sr-only">{t("settings.dialog.title")}</DialogTitle>
        {mobile && (
          <header className="grid min-h-14 shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-2 border-b px-4">
            <button type="button" className="flex min-h-11 min-w-0 items-center text-base text-primary" onClick={showMenu ? handleCancel : () => homeUiStateManager.setKey("settingsMenuOpen", true)}>
              {!showMenu && <ChevronLeft className="-ml-2 size-6 shrink-0" />}
              <span className="truncate">{t(showMenu ? "common.cancel" : "mainMenu.settings")}</span>
            </button>
            <h2 className="flex items-center justify-center gap-2 text-center text-base font-semibold">
              {showMenu && <OmniHarnessMark className="size-6" />}
              {t(showMenu ? "mainMenu.settings" : `settings.tabs.${activeSettingsTab}`)}
            </h2>
            <div className="min-w-0 justify-self-end">{saveButton}</div>
          </header>
        )}

        {(!mobile || showMenu) && (
          <nav aria-label={t("mainMenu.settings")} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3 md:w-[24%] md:min-w-52 md:flex-none md:border-r md:bg-sidebar md:py-6">
            <div className="mb-6 hidden items-start gap-2.5 px-2 md:flex">
              <OmniHarnessMark className="size-8" />
              <div>
                <div className="text-lg leading-tight font-bold">{t("product.name")}</div>
                <div className="mt-1 text-muted-foreground">{t("mainMenu.settings")}</div>
              </div>
            </div>
            {SETTINGS_TABS.filter((tab) => tab.value !== "voice" || voiceSupported).map((tab) => {
              const Icon = tabIcons[tab.value];
              const selected = !mobile && tab.value === activeSettingsTab;
              return (
                <button
                  key={tab.value}
                  type="button"
                  className={cn(
                    "flex min-h-14 shrink-0 items-center gap-3 border-b py-2 text-left text-base transition-colors md:mb-1 md:min-h-11 md:rounded-lg md:border-none md:px-3 md:text-sm",
                    selected ? "bg-primary/15 font-semibold text-primary" : "hover:bg-muted",
                  )}
                  aria-current={selected ? "page" : undefined}
                  onClick={() => setActiveSettingsTab(tab.value)}
                >
                  <Icon className="size-[1.2rem] shrink-0" />
                  {t(tab.labelKey)}
                  {mobile && <ChevronRight className="ml-auto size-5 shrink-0 text-muted-foreground" />}
                </button>
              );
            })}
            <Button className="mt-auto h-11 justify-start gap-3 text-muted-foreground" variant="ghost" onClick={requestBugDropOpen}>
              <Bug className="size-4" />
              {t("settings.feedback.reportIssue")}
            </Button>
          </nav>
        )}

        {!mobile && (
          <Button className="absolute top-2 right-2 z-10" variant="ghost" size="icon" aria-label={t("common.close")} onClick={handleCancel}>
            <X className="size-5" />
          </Button>
        )}
        {showMenu && saveError}
        <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", showMenu && "hidden")}>
          <div key={activeSettingsTab} className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4 md:px-8 md:pt-9 md:pb-2">
            {activeSettingsTab === "general" ? (
              <GeneralSettingsPanel settings={settingsDraft.draft} setSetting={setSetting} />
            ) : null}
            {activeSettingsTab === "presets" ? (
              <PresetCommandsSettings
                settings={settingsDraft.draft}
                setSetting={setSetting}
                workerModels={workerCatalogQuery.data?.workerModels}
                accounts={accounts}
                themeMode={themeMode}
              />
            ) : null}
            {activeSettingsTab === "credentials" ? (
              <CredentialsSettingsPanel
                settings={settingsDraft.draft}
                setSetting={setSetting}
                secretStates={secretStates}
              />
            ) : null}
            {activeSettingsTab === "agents" ? (
              <AgentsSettingsPanel
                settings={settingsDraft.draft}
                setSetting={setSetting}
                settingsWorkers={settingsWorkers}
                accounts={accounts}
                onAccountsChanged={onAccountsChanged}
                onRefreshAccounts={onRefreshAccounts}
                workerModels={workerCatalogQuery.data?.workerModels}
                workerModelsRefreshing={workerCatalogQuery.data?.workerModelsRefreshing}
                workerCatalogQuery={workerCatalogQuery}
                onRefreshWorkerCatalog={onRefreshWorkerCatalog}
                workerCatalogRefreshing={workerCatalogRefreshing}
                secretStates={secretStates}
                settingsDirtyKeys={settingsDraft.dirtyKeys}
                claudeAccountAuthManager={claudeAccountAuthManager}
              />
            ) : null}
            {activeSettingsTab === "voice" ? (
              <VoiceSettingsPanel />
            ) : null}
            {activeSettingsTab === "runtime" ? (
              <RuntimeSettingsPanel
                settings={settingsDraft.draft}
                setSetting={setSetting}
                resourceSnapshot={resourceSnapshot}
              />
            ) : null}

            {settingsDiagnostics.length > 0 ? (
              <div className="space-y-3">
                {settingsDiagnostics.map((error) => (
                  <ErrorNotice key={appErrorKey(error)} error={error} />
                ))}
              </div>
            ) : null}

            {workerCatalogQuery.data?.diagnostics?.length ? (
              <div className="space-y-3">
                {workerCatalogQuery.data.diagnostics.map((error) => (
                  <ErrorNotice key={appErrorKey(error)} error={error} />
                ))}
              </div>
            ) : null}

          </div>
          {!showMenu && saveError}
          {!mobile && (
            <footer className="flex shrink-0 justify-end gap-3 border-t px-8 py-4">
              <Button variant="ghost" onClick={handleCancel}>{t("common.cancel")}</Button>
              {saveButton}
            </footer>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
