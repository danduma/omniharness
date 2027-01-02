"use client";

import type React from "react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { BootShell } from "@/components/BootShell";
import { LoginShell } from "@/components/LoginShell";
import { AttachmentImagePreviewDialog } from "@/components/AttachmentImagePreviewDialog";
import { ConversationMain } from "@/components/home/ConversationMain";
import { ConversationSidebar } from "@/components/home/ConversationSidebar";
import { HomeHeader } from "@/components/home/HomeHeader";
import { useIsCompactLayout } from "@/hooks/use-mobile";
import { resolveProjectScope } from "@/lib/project-scope";
import { isRunnablePresetCommand, readPresetCommands } from "@/lib/preset-commands";
import { clearPreviewCacheStorage } from "@/lib/browser-storage";
import { WORKER_OPTIONS } from "./constants";
import { busyMessageQueueManager } from "./BusyMessageQueueManager";
import { conversationNotificationManager } from "./ConversationNotificationManager";
import { sideWindowManager } from "./SideWindowManager";
import { parseBusyMessageAction, type BusyMessageAction } from "./busy-message-behavior";
import type { PendingChatAttachment } from "@/lib/chat-attachments";
import {
  hasPendingHumanInputSignal,
  isMutationPendingForSelectedRun,
  resolveDirectControlPendingAssistantStatus,
  resolvePendingConversationWorkerId,
} from "./direct-control-activity";
import { cancelInactiveAutoResumeTimers, isPermanentAutoResumeFailure, shouldFireAutoResumeTimer } from "./auto-resume-selection";
import { EventStreamStateManager } from "./EventStreamStateManager";
import { agentCliManager } from "./AgentCliManager";
import { VoiceSetupDialog } from "@/components/voice/VoiceSetupDialog";
import { liveVoiceManager } from "@/interface/voice/LiveVoiceManager";
import { voiceManager } from "@/interface/voice/VoiceManager";
import { goalPlanManager } from "./GoalPlanManager";
import { sentConversationMessagesManager } from "./SentConversationMessagesManager";
import {
  homeUiSetters,
  homeUiStateManager,
  INITIAL_EVENT_STREAM_STATE,
  readLastUsedWorkerModel,
} from "./HomeUiStateManager";
import { appearancePreferencesManager, getAppearanceTextSizeStyle } from "./AppearancePreferencesManager";
import { settingsDraftManager } from "./SettingsDraftManager";
import {
  filterOptimisticallyDeletedRuns,
  createClientRunId,
  createSentConversationMessageId,
  mergePendingCreatedConversationSnapshots,
  mergePendingSentConversationMessages,
  parseBrowserConversationRoute,
  parseProjectList,
  resolveComposerModelAfterWorkerChange,
  resolveRepoName,
  resolveSelectedWorkerModel,
  effortForModel,
  shouldClearMissingSelectedRunFromAuthoritativeSnapshot,
  buildInlineError,
  stripRunFailurePrefix,
  type CreatedConversationSnapshot,
} from "./utils";
import { splitAntigravityModel } from "@/shared/antigravity-model";
import { useAppErrors } from "./useAppErrors";
import { useHomeLifecycle } from "./useHomeLifecycle";
import { shallowEqualRecord, useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { useRunRecoveryState } from "./useRunRecoveryState";
import { resolveRunComposerSelection, useRunSelectionEffects } from "./useRunSelectionEffects";
import type { ConversationSidebarTab, EventStreamState, ExecutionEventRecord, RunRecord, SidebarGroup } from "./types";
import type { HomeBootstrapPayload } from "@/shared/bootstrap";
import { useHomeQueries } from "./useHomeQueries";
import { useHomeViewModel } from "./useHomeViewModel";
import { useFrozenRecentOrder } from "./useFrozenRecentOrder";
import { useHomeMutations } from "./useHomeMutations";
import { useConversationActions } from "./useConversationActions";
import { useHomeLayoutController } from "./useHomeLayoutController";
import { useTerminalPanelResize } from "./useTerminalPanelResize";
import { ComposerContainer } from "./ComposerContainer";
import { formatAccountOptionLabel, resolveCompatibleComposerAccountId } from "./account-labels";
import { sessionStateManager } from "./SessionStateManager";
import { t } from "@/lib/i18n";
import type { AccountRecord } from "./types";
import { decodeClaudeGatewayModel } from "@/lib/claude-model-gateway";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import { gitWorkspaceManager } from "./GitWorkspaceManager";
import { handoffManager } from "./HandoffManager";
import type { HandoffReason } from "@/shared/handoff";
import { selectPromptSuggestion } from "./PromptSuggestionManager";
import { normalizeWorkerType, SUPPORTED_WORKER_TYPES, type SupportedWorkerType } from "@/shared/worker-types";
import { hasPendingCliSetup } from "@/components/settings/worker-availability-copy";
import { CrossCliHandoffDialog } from "@/components/home/CrossCliHandoffDialog";
import {
  autoResumeExhaustionManager,
  mergeReadMarkers,
  selectHomeAppState,
} from "./HomeAppStateManager";
import { readElicitationReplyContext } from "@/components/agent-interactions/elicitation-drafts";
import { applyHomeBootstrap } from "./home-bootstrap";
import type { RunnerConnection } from "@/interface/runners/RunnerConnection";
import { RunnerControls } from "@/interface/runners/RunnerControls";
import { ClaudeAccountAuthManager } from "./ClaudeAccountAuthManager";
import { hasCurrentCredentialReauthFailure } from "./credential-failure-notice";
import { readVerifiedDeadCredentialAccountId } from "@/lib/provider-account-failures";

const FolderPickerDialog = lazy(
  () => import("@/components/FolderPickerDialog").then((m) => ({ default: m.FolderPickerDialog })),
);
const PairDeviceDialog = lazy(
  () => import("@/components/PairDeviceDialog").then((m) => ({ default: m.PairDeviceDialog })),
);
const SettingsDialog = lazy(
  () => import("@/components/home/SettingsDialog").then((m) => ({ default: m.SettingsDialog })),
);
const AgentSignInDialog = lazy(
  () => import("@/components/agent-clis/AgentSignInDialog").then((m) => ({ default: m.AgentSignInDialog })),
);
const OnboardingSetupDialog = lazy(
  () => import("@/components/home/OnboardingSetupDialog").then((m) => ({ default: m.OnboardingSetupDialog })),
);
const SideWindow = lazy(
  () => import("@/components/home/SideWindow").then((m) => ({ default: m.SideWindow })),
);
const ExternalSessionsPicker = lazy(
  () => import("@/interface/home/ExternalSessionsPicker").then((m) => ({ default: m.ExternalSessionsPicker })),
);
const InteractiveTerminal = lazy(
  () => import("@/components/InteractiveTerminal").then((m) => ({ default: m.InteractiveTerminal })),
);

const ONBOARDING_SEEN_STORAGE_KEY = "omni.onboarding.seen";
const EMPTY_PROJECT_FILES: string[] = [];
const RECOVER_ERROR_CLEARING_EVENT_TYPES = new Set([
  "direct_retry_worker_already_active",
  "worker_session_resumed",
  "worker_session_recreated",
  "worker_session_recreated_from_transcript",
  "worker_prompted",
  "recovery_resolved",
  "run_completed",
  "auto_commit_created",
  "auto_commit_push_created",
]);

function eventCreatedAtMs(event: Pick<ExecutionEventRecord, "createdAt">) {
  const time = new Date(event.createdAt).getTime();
  return Number.isFinite(time) ? time : null;
}

function hasRecoverErrorClearingEvent(events: ExecutionEventRecord[], submittedAt: number | undefined) {
  const submittedAtMs = typeof submittedAt === "number" && Number.isFinite(submittedAt) && submittedAt > 0
    ? submittedAt
    : null;
  return events.some((event) => {
    if (!RECOVER_ERROR_CLEARING_EVENT_TYPES.has(event.eventType)) {
      return false;
    }
    if (submittedAtMs === null) {
      return true;
    }
    const eventTime = eventCreatedAtMs(event);
    return eventTime !== null && eventTime >= submittedAtMs;
  });
}

/**
 * React Query holds the last mutation error until the mutation is reset, so an
 * error raised while viewing run A is still `mutation.error` after the user has
 * moved to run B. Conversation-scoped failures belong to their own
 * conversation only: mismatch → suppress. Mutations with no run in their
 * variables (settings, project-wide commits) stay app-global.
 */
function scopedMutationError(
  error: unknown,
  variablesRunId: string | null | undefined,
  selectedRunId: string | null,
) {
  if (!error) {
    return null;
  }
  return !variablesRunId || variablesRunId === selectedRunId ? error : null;
}

function shouldShowRecoverRunError(args: {
  error: unknown;
  variablesRunId: string | null | undefined;
  selectedRunId: string | null;
  selectedRun: RunRecord | null;
  selectedRunExecutionEvents: ExecutionEventRecord[];
  submittedAt: number | undefined;
  /** The edit that failed is open in the composer again. */
  isFailedEditOpen: boolean;
}) {
  if (!args.error || !args.variablesRunId || args.variablesRunId !== args.selectedRunId) {
    return false;
  }
  // The server can refuse an edit and leave the conversation healthy. Without
  // the reason, the message would just jump back into the composer.
  if (args.isFailedEditOpen) return true;
  if (args.selectedRun && args.selectedRun.status !== "failed" && args.selectedRun.status !== "needs_recovery") {
    return false;
  }
  if (hasRecoverErrorClearingEvent(args.selectedRunExecutionEvents, args.submittedAt)) {
    return false;
  }
  return true;
}

export function HomeApp({
  bootstrap,
  runnerConnection,
  dictationConnection,
}: {
  bootstrap?: HomeBootstrapPayload | null;
  runnerConnection?: RunnerConnection;
  /** The server that transcribes dictation, which needn't be the one that is open. */
  dictationConnection?: RunnerConnection | null;
}) {
  const runtimeApis = useRuntimeAPIs();
  const claudeAccountAuthManager = useMemo(() => {
    const manager = new ClaudeAccountAuthManager(runtimeApis.accounts);
    manager.configureScope(runnerConnection?.getSnapshot().profileId ?? "local-runner");
    return manager;
  }, [runnerConnection, runtimeApis.accounts]);
  gitWorkspaceManager.configure(runtimeApis.git.execute);
  handoffManager.configure(runtimeApis.handoffs);
  conversationNotificationManager.configure(runtimeApis.notifications, runtimeApis.workers.listEntries);
  applyHomeBootstrap(bootstrap, false);
  const initialEventState = bootstrap?.initialEventState ?? INITIAL_EVENT_STREAM_STATE;
  const initialRoute = typeof window === "undefined"
    ? bootstrap?.route
    : parseBrowserConversationRoute(window.location);
  const initialSnapshotScope = initialRoute?.selectedRunId ?? null;

  const {
    themeMode,
    showSettings,
    showOnboarding,
    showPairDeviceDialog,
    activeSettingsTab,
    apiKeys,
    showFolderPicker,
    selectedRunId,
    leftSidebarOpen,
    leftSidebarWidth,
    rightSidebarOpen,
    rightSidebarWidth,
    isResizingLeftSidebar,
    isResizingRightSidebar,
    terminalPanelOpen,
    terminalPanelWidth,
    isResizingTerminalPanel,
    mobileNavOpen,
    mobileWorkersOpen,
    mobileTerminalOpen,
    searchQuery,
    draftProjectPath,
    readMarkers,
    collapsedProjectPaths,
    visibleProjectSessionCounts,
    renamingRunId,
    renameValue,
    renameSource,
    movingRunId,
    moveRunProjectPath,
    messageEditsByRun,
    routeReady,
    hasReceivedInitialEventStreamPayload,
    selectedCliAgent,
    selectedWorkerAccountId,
    selectedModel,
    selectedEffort,
    selectedPermissionMode,
    hydratedRunSelectionId,
    pairTokenFromUrl,
    authError,
    pairRedeemError,
    pairRedeemAttempted,
    runtimeErrors,
    dismissedErrorKeys,
    settingsDiagnostics,
    conversationSidebarTab,
    showExternalSessionsPicker,
    deletingRun,
  } = useManagerSelector(homeUiStateManager, selectHomeAppState, shallowEqualRecord);

  const {
    setThemeMode,
    setShowSettings,
    setShowOnboarding,
    setShowPairDeviceDialog,
    setShowExternalSessionsPicker,
    setActiveSettingsTab,
    setApiKeys,
    setShowFolderPicker,
    setSelectedRunId,
    setLeftSidebarOpen,
    setLeftSidebarWidth,
    setRightSidebarOpen,
    setRightSidebarWidth,
    setIsResizingLeftSidebar,
    setIsResizingRightSidebar,
    setTerminalPanelOpen,
    setMobileNavOpen,
    setMobileWorkersOpen,
    setMobileTerminalOpen,
    setSearchQuery,
    setDraftProjectPath,
    setReadMarkers,
    setCollapsedProjectPaths,
    setProjectExpanded,
    collapseProjects,
    setRenameValue,
    setMoveRunProjectPath,
    setExpandedDirectMessageIds,
    setRouteReady,
    setHasReceivedInitialEventStreamPayload,
    setSelectedWorkerAccountId,
    setSelectedModel,
    setSelectedEffort,
    setSelectedPermissionMode,
    setHydratedRunSelectionId,
    setPairTokenFromUrl,
    setAuthError,
    setPairRedeemAttempted,
    setRuntimeErrors,
    setConversationSidebarTab,
  } = homeUiSetters;

  // Event stream state. The manager must be created exactly once per mount:
  // it is the accumulated client view of runs/messages/workers. It used to be
  // keyed on the run id parsed from window.location, which meant every
  // history.replaceState on session switch or session create rebuilt it from
  // the page-load bootstrap payload — wiping minutes of live state, flashing
  // stale sidebar entries, clearing the selected run ("new session form"
  // flash), and forcing an SSE reconnect storm. Scope changes are handled by
  // the hydrateFromCacheScope effect below, never by rebuilding the manager.
  const stateManagerRef = useRef<EventStreamStateManager | null>(null);
  if (stateManagerRef.current === null) {
    stateManagerRef.current = new EventStreamStateManager(initialEventState, {
      snapshotCacheScope: initialSnapshotScope,
      deferCacheHydration: true,
      initialSnapshotSource: bootstrap?.initialEventState ? "server" : undefined,
    });
  }
  const stateManager = stateManagerRef.current;
  useEffect(() => {
    stateManager.hydrateFromCaches();
  }, [stateManager]);
  useEffect(() => {
    if (selectedRunId) {
      stateManager.hydrateFromCacheScope(selectedRunId);
    } else {
      stateManager.setSnapshotCacheScope(null);
    }
  }, [selectedRunId, stateManager]);
  const state = useSyncExternalStore(
    useCallback((listener) => stateManager.subscribe(listener), [stateManager]),
    useCallback(() => stateManager.getSnapshot(), [stateManager]),
    () => initialEventState,
  );
  const setState = useCallback<React.Dispatch<React.SetStateAction<EventStreamState>>>(
    (action) => {
      stateManager.setSnapshotCacheScope(selectedRunId);
      stateManager.updateLocal(action);
    },
    [selectedRunId, stateManager],
  );
  const applyServerEventStreamState = useCallback<React.Dispatch<React.SetStateAction<EventStreamState>>>(
    (action) => {
      stateManager.setSnapshotCacheScope(selectedRunId);
      stateManager.updateFromServer(action);
    },
    [selectedRunId, stateManager],
  );
  const reconcileServerCatalog = useCallback(
    (snapshot: EventStreamState) => {
      stateManager.reconcileServerCatalog(snapshot);
    },
    [stateManager],
  );
  const getSnapshotChecksum = useCallback(
    () => stateManager.getSnapshot().snapshotChecksum ?? null,
    [stateManager],
  );
  const applyGoalEvent = useCallback(
    (snapshot: import("@/shared/goal-plan").GoalSnapshot, eventKey: string | null) => {
      const applied = stateManager.applyGoalEvent(snapshot, eventKey);
      if (applied) goalPlanManager.observeServerRevision(snapshot.runId, snapshot.revision, snapshot.goalId);
      return applied;
    },
    [stateManager],
  );
  useEffect(() => {
    sessionStateManager.ingestSnapshot(state, selectedRunId);
  }, [selectedRunId, state]);
  const effectiveReadMarkers = useMemo(
    () => mergeReadMarkers(state.readMarkers, readMarkers),
    [state.readMarkers, readMarkers],
  );

  // Refs
  const scrollRef = useRef<HTMLDivElement>(null);
  const commandInputRef = useRef<HTMLTextAreaElement>(null);
  const deleteRunButtonRef = useRef<HTMLButtonElement>(null);
  const pendingDeletedRunIdsRef = useRef<Set<string>>(new Set());
  const pendingCreatedConversationSnapshotsRef = useRef<Map<string, CreatedConversationSnapshot>>(new Map());
  const loadingWorkerHistoryIdsRef = useRef<Set<string>>(new Set());
  const autoResumeStateRef = useRef<Map<string, { failureKey: string; targetMessageId: string; attempts: number; timerId: ReturnType<typeof setTimeout> | null }>>(new Map());
  const autoResumeRuntimeFactsRef = useRef({
    activeRunId: null as string | null,
    isAutoResumableConversation: false,
    selectedRunStatus: null as string | null,
    failureKey: null as string | null,
    targetMessageId: null as string | null,
    failedWorkerAvailabilityStatus: null as string | null,
    hasWorkerFailureDetail: false,
    recoverRunIsPending: false,
  });
  const autoResumeExhaustedRunIds = useSyncExternalStore(
    useCallback((listener) => autoResumeExhaustionManager.subscribe(listener), []),
    useCallback(() => autoResumeExhaustionManager.getSnapshot(), []),
    () => autoResumeExhaustionManager.getSnapshot(),
  );

  // Appearance
  const appearancePreferences = useManagerSnapshot(appearancePreferencesManager);
  const appearanceTextSizeStyle = useMemo(
    () => getAppearanceTextSizeStyle(appearancePreferences.uiTextSize, appearancePreferences.conversationTextSize),
    [appearancePreferences.conversationTextSize, appearancePreferences.uiTextSize],
  );
  useEffect(() => {
    const body = document.body;
    const textSizeStyles = appearanceTextSizeStyle as Record<string, string | number | undefined>;
    body.classList.add("omni-app-text-scale");
    for (const [property, value] of Object.entries(textSizeStyles)) {
      if (typeof value === "string" || typeof value === "number") body.style.setProperty(property, String(value));
    }
    return () => {
      for (const property of Object.keys(textSizeStyles)) body.style.removeProperty(property);
      body.classList.remove("omni-app-text-scale");
    };
  }, [appearanceTextSizeStyle]);

  const busyMessageQueueState = useManagerSnapshot(busyMessageQueueManager);
  const settingsDraft = useManagerSnapshot(settingsDraftManager);

  // Derived once per real change: the snapshot only takes a new identity when
  // an entry is added or removed, so `Terminal`'s activity memo is not
  // invalidated on every render — and, unlike the mutable Sets these replaced,
  // it *is* invalidated when one actually changes.
  const sentConversationMessages = useManagerSnapshot(sentConversationMessagesManager);
  const locallySentUserMessageIds = useMemo(
    () => sentConversationMessagesManager.getLocallySentMessageIds(),
    [sentConversationMessages],
  );
  const sendingUserMessageIds = useMemo(
    () => sentConversationMessagesManager.getInFlightMessageIds(),
    [sentConversationMessages],
  );
  // Derived from both managers: the drawer must not render a row the
  // transcript is already showing as an in-flight bubble, or a message the
  // server queued after the composer predicted an idle conversation appears
  // twice for the length of the round trip.
  const selectedQueuedMessages = useMemo(
    () => busyMessageQueueManager.getVisibleQueuedMessagesForRun(selectedRunId, sendingUserMessageIds),
    [busyMessageQueueState.queuedMessages, selectedRunId, sendingUserMessageIds],
  );

  const scrollConversationToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      const vp = scrollRef.current?.querySelector(
        '[data-slot="scroll-area-viewport"], [data-radix-scroll-area-viewport]',
      ) as HTMLDivElement | null;
      vp?.scrollTo({ top: vp.scrollHeight, behavior: "smooth" });
    });
  }, []);

  useEffect(() => {
    conversationNotificationManager.hydrateFromBrowser();
  }, []);

  // Filter event stream state
  const filterEventStreamState = useCallback((incoming: EventStreamState, options: { syncQueue?: boolean } = {}) => {
    let next = mergePendingCreatedConversationSnapshots(incoming, pendingCreatedConversationSnapshotsRef.current);
    const sentMerge = mergePendingSentConversationMessages(
      next,
      sentConversationMessagesManager.getPendingMessages(),
      sentConversationMessagesManager.getInFlightMessageIds(),
    );
    next = sentMerge.state;
    sentConversationMessagesManager.acknowledge(sentMerge.settledMessageIds);
    sentConversationMessagesManager.markAccepted(incoming.deliveringMessageIds ?? []);
    const pendingDeleted = pendingDeletedRunIdsRef.current;
    const reconcile = (s: EventStreamState) => {
      const snapshotRunId = s.snapshotRunId?.trim();
      if (snapshotRunId && options.syncQueue !== false) {
        busyMessageQueueManager.setQueuedMessages(s.queuedMessages || [], { runId: snapshotRunId });
      }
      return s;
    };
    if (pendingDeleted.size === 0) return reconcile(next);
    next = filterOptimisticallyDeletedRuns(next, pendingDeleted);
    const serverRunIds = new Set((incoming.runs || []).map((r) => r.id));
    for (const id of Array.from(pendingDeleted)) { if (!serverRunIds.has(id)) pendingDeleted.delete(id); }
    return reconcile(next);
  }, []);

  // Compute currentProjectScope early so queries can use it
  const explicitProjects = useMemo(() => parseProjectList(apiKeys.PROJECTS), [apiKeys.PROJECTS]);
  const currentProjectScope = resolveProjectScope({
    draftProjectPath,
    selectedRunId,
    plans: (state.plans || []) as import("./types").PlanRecord[],
    runs: (state.runs || []) as import("./types").RunRecord[],
    explicitProjects,
  });
  // The composer's worker dropdown filters by catalog availability, so the
  // catalog must load on initial mount — not just when the user opens
  // onboarding or the Settings → Agents tab. Without this, the composer
  // shows every supported agent regardless of install state until the user
  // happens to open Settings.
  const shouldLoadWorkerCatalog = true;

  // Queries
  const {
    sessionQuery,
    settingsQuery,
    workerCatalogQuery,
    refreshWorkerCatalog,
    projectFilesQuery,
    authEnabled,
    authConfigurationError,
    appUnlocked,
  } = useHomeQueries({
    currentProjectScope,
    bootstrapId: bootstrap?.id,
    isServerActive: () => runnerConnection?.getSnapshot().active ?? true,
    loadWorkerCatalog: shouldLoadWorkerCatalog,
    initialQueries: bootstrap?.initialQueries,
  });

  const refreshAccounts = useCallback(async () => {
    const nextAccounts = await runtimeApis.accounts.list() as AccountRecord[];
    stateManager.update((current) => ({ ...current, accounts: nextAccounts }));
  }, [runtimeApis.accounts, stateManager]);

  // View model
  const vm = useHomeViewModel({
    state,
    selectedRunId,
    selectedCliAgent,
    selectedModel,
    selectedEffort,
    draftProjectPath,
    searchQuery,
    apiKeys,
    workerCatalogData: workerCatalogQuery.data,
    readMarkers: effectiveReadMarkers,
  });
  handoffManager.configureTargetModels(workerCatalogQuery.data?.workerModels);

  const queryClient = useQueryClient();
  const managesAgentClis = Boolean(useSyncExternalStore(
    useCallback((listener) => runnerConnection?.subscribe(listener) ?? (() => {}), [runnerConnection]),
    () => runnerConnection?.getSnapshot().bootstrap?.runner.capabilities?.includes("agent_cli_updates"),
    () => false,
  ));
  const supportsVoice = Boolean(useSyncExternalStore(
    useCallback((listener) => runnerConnection?.subscribe(listener) ?? (() => {}), [runnerConnection]),
    () => runnerConnection?.getSnapshot().bootstrap?.runner.capabilities?.includes("voice_input"),
    () => false,
  ));
  const startsConversationsByVoice = Boolean(useSyncExternalStore(
    useCallback((listener) => runnerConnection?.subscribe(listener) ?? (() => {}), [runnerConnection]),
    () => runnerConnection?.getSnapshot().bootstrap?.runner.capabilities?.includes("voice_new_conversation"),
    () => false,
  ));
  const agentCliScope = runnerConnection?.getSnapshot().profileId ?? "local-runner";
  const dictationServer = dictationConnection?.getSnapshot();
  const dictatesElsewhere = Boolean(dictationServer && dictationServer.profileId !== agentCliScope);
  voiceManager.configure({
    viewing: agentCliScope,
    scope: dictationServer?.profileId ?? agentCliScope,
    elsewhere: dictatesElsewhere ? dictationServer?.runnerName ?? null : null,
    supported: supportsVoice,
    api: (dictatesElsewhere && dictationConnection?.getRuntimeAPIs()?.voice) || runtimeApis.voice,
  });
  agentCliManager.configure({
    scope: agentCliScope,
    api: runtimeApis.agentClis,
    onCliChanged: () => void queryClient.invalidateQueries({ queryKey: ["worker-catalog"] }),
    onSignedIn: (workerType) => {
      refreshWorkerCatalog.mutate();
      const signedOut = (stateManager.getSnapshot().accounts ?? [])
        .filter((account) => account.cliType === workerType && account.authMode === "local_session");
      void Promise.allSettled(signedOut.map((account) => runtimeApis.accounts.refreshStatus({ accountId: account.id }))).then(refreshAccounts);
    },
  });
  useEffect(() => (appUnlocked && managesAgentClis ? agentCliManager.start() : undefined), [agentCliScope, appUnlocked, managesAgentClis]);

  // Auto-expand project when a session or draft project is selected
  useEffect(() => {
    if (selectedRunId && vm.selectedRun?.projectPath) {
      setProjectExpanded(vm.selectedRun.projectPath, true);
    } else if (!selectedRunId && draftProjectPath) {
      setProjectExpanded(draftProjectPath, true);
    }
  }, [selectedRunId, vm.selectedRun?.projectPath, draftProjectPath, setProjectExpanded]);

  const {
    runs,
    selectedRun,
    isDirectConversation,
    catalogWorkers,
    availableWorkerTypes,
    configuredAllowedWorkerTypes,
    activeAllowedWorkerTypes,
    autoSelectedWorkerType,
    composerWorkerOptions,
    activeWorkerModelOptions,
    settingsWorkers,
    filteredProjects,
    activeProjects,
    selectedRunWorkers: selectedRunWorkersForDisplay,
    conversationAgents,
    busyConversationWorkerId,
    latestUserCheckpoint,
    selectedRunExecutionEvents,
    failedWorkerAvailability,
    workerFailureDetail,
    conversationFailure: rawConversationFailure,
    directConversationMessages,
    isSelectedConversationPreviewAvailable: isSnapshotScopedToSelectedConversation,
    isSelectedConversationLoaded,
    hasStuckWorker,
    showRecoverableRunningState,
    activeConversationCwd,
    workspaceSideWindowAvailable,
  } = vm;

  const setSelectedCliAgent = useCallback((worker: typeof selectedCliAgent) => {
    const workerType = worker === "auto"
      ? autoSelectedWorkerType ?? activeAllowedWorkerTypes[0] ?? "codex"
      : worker;
    const model = resolveComposerModelAfterWorkerChange({
      catalog: workerCatalogQuery.data?.workerModels,
      workerType,
      selectedModel: homeUiStateManager.getSnapshot().selectedModel,
      lastUsedModel: readLastUsedWorkerModel(workerType),
    });
    homeUiStateManager.setComposerWorkerSelection(worker, model);
  }, [activeAllowedWorkerTypes, autoSelectedWorkerType, workerCatalogQuery.data?.workerModels]);

  const hasCredentialReauthFailure = hasCurrentCredentialReauthFailure({
    lastError: selectedRun?.lastError,
    failedAt: selectedRun?.failedAt,
    accounts: state.accounts ?? [],
  });
  const credentialReauthAccountId = hasCredentialReauthFailure
    ? readVerifiedDeadCredentialAccountId(selectedRun?.lastError)
    : null;
  const handleCredentialReauthenticate = useCallback(() => {
    setActiveSettingsTab("agents");
    setShowSettings(true);
    if (credentialReauthAccountId) {
      void claudeAccountAuthManager.resume(credentialReauthAccountId);
    } else {
      // Starting the local flow explicitly also handles a stale account row
      // that still reports `available` after the provider rejected a turn.
      void claudeAccountAuthManager.beginLocalSignIn();
    }
  }, [claudeAccountAuthManager, credentialReauthAccountId, setActiveSettingsTab, setShowSettings]);

  // Freeze the Recent ("Active") tab's order while it's open so rows don't
  // reshuffle on every turn; it re-sorts by latest activity only on (re)open.
  const stableActiveProjects = useFrozenRecentOrder(
    activeProjects as SidebarGroup[],
    conversationSidebarTab === "recent",
    filteredProjects as SidebarGroup[],
  );

  // A conversation created optimistically in this session is fully known to
  // the client (the run plus the message the user just typed), so it must
  // never hide behind "Loading conversation" while the run-scoped server
  // snapshot catches up — on mobile that round trip can lose to the
  // POST /api/conversations race and leave the spinner up for seconds.
  const isSelectedConversationPreviewAvailable = isSnapshotScopedToSelectedConversation
    || (selectedRunId !== null && pendingCreatedConversationSnapshotsRef.current.has(selectedRunId));

  useEffect(() => {
    if (shouldClearMissingSelectedRunFromAuthoritativeSnapshot({
      selectedRunId,
      selectedRunExists: Boolean(selectedRun),
      snapshotSource: state.snapshotSource,
      catalogComplete: state.snapshotScope?.catalog?.complete,
      snapshotRunId: state.snapshotRunId,
    })) {
      setSelectedRunId(null);
    }
  }, [
    selectedRunId,
    selectedRun,
    setSelectedRunId,
    state.snapshotRunId,
    state.snapshotScope?.catalog?.complete,
    state.snapshotSource,
  ]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (catalogWorkers.length === 0) return;
    try {
      if (window.localStorage.getItem(ONBOARDING_SEEN_STORAGE_KEY) === "1") return;
    } catch {
      return;
    }
    const needsSetup = hasPendingCliSetup(catalogWorkers);
    if (needsSetup) {
      setShowOnboarding(true);
    }
    try {
      window.localStorage.setItem(ONBOARDING_SEEN_STORAGE_KEY, "1");
    } catch {
      // ignore
    }
  }, [catalogWorkers, setShowOnboarding]);

  const effectiveComposerWorkerType = selectedCliAgent === "auto" ? autoSelectedWorkerType : selectedCliAgent;
  const gatewayModelSelected = effectiveComposerWorkerType === "claude" && decodeClaudeGatewayModel(selectedModel) !== null;
  const effectiveSelectedWorkerAccountId = gatewayModelSelected ? "auto" : resolveCompatibleComposerAccountId({
    accounts: state.accounts ?? [],
    workerType: effectiveComposerWorkerType,
    selectedAccountId: selectedWorkerAccountId,
  });

  const activeWorkerModelValues = useMemo(
    () => activeWorkerModelOptions.map((option) => option.value),
    [activeWorkerModelOptions],
  );

  const legacyAgy = vm.activeWorkerModelType === "antigravity" ? splitAntigravityModel(selectedModel) : null;
  const composerEffort = legacyAgy
    ? effortForModel(activeWorkerModelOptions, legacyAgy.model, legacyAgy.effort ?? selectedEffort)
    : selectedEffort;

  // Mutations
  const mutations = useHomeMutations({
    state,
    setState,
    selectedRunId,
    selectedCliAgent,
    selectedWorkerAccountId: effectiveSelectedWorkerAccountId,
    selectedModel,
    selectedEffort: composerEffort,
    selectedPermissionMode,
    autoSelectedWorkerType,
    activeAllowedWorkerTypes,
    activeWorkerModelValues,
    renamingRunId,
    pendingDeletedRunIdsRef,
    pendingCreatedConversationSnapshotsRef,
    loadingWorkerHistoryIdsRef,
    scrollConversationToBottom,
    sessionQueryRefetch: sessionQuery.refetch,
  });

  const {
    loginMutation,
    logoutMutation,
    redeemPairMutation,
    saveSettings,
    commitWorkflowSettings,
    renameRun,
    moveRunToProject,
    deleteRun,
    archiveRun,
    recoverRun,
    resumeRunRecovery,
    runCommand,
    startConversation,
    startSpokenConversation,
    sendConversationMessage,
    sendMessageToConversation,
    sendEditedMessage,
    cancelQueuedMessage,
    editQueuedMessage,
    sendQueuedMessageNow,
    interruptQueuedMessage,
    autoCommitChat,
    runPresetCommand,
    stopConversation,
    stopWorker,
    respondElicitation,
    respondPermission,
  } = mutations;

  liveVoiceManager.configure({
    scope: agentCliScope,
    api: runtimeApis.voice,
    startsConversations: startsConversationsByVoice,
    startConversation: selectedRunId ? null : (content) => {
      const runId = createClientRunId();
      return { runId, started: startSpokenConversation({ content, projectPath: currentProjectScope, requestedRunId: runId }) };
    },
  });

  // Conversation actions
  const actions = useConversationActions({
    mutations: {
      renameRun,
      moveRunToProject,
      deleteRun,
      archiveRun,
      recoverRun,
      sendEditedMessage,
      resumeRunRecovery,
      autoCommitChat,
      runPresetCommand,
      commitWorkflowSettings,
      cancelQueuedMessage,
    },
    selectedRunId,
    currentProjectScope,
    explicitProjects,
    runs,
    latestUserCheckpoint,
    renamingRunId,
    apiKeys,
    commandInputRef,
  });

  // Layout controller
  const layout = useHomeLayoutController();
  // Below `lg` the desktop sidebar is display:none, but mounted it still
  // re-rendered every row (each with its own menu) on every live frame.
  const isCompactLayout = useIsCompactLayout();
  const terminalPaneRef = useRef<HTMLDivElement | null>(null);
  useTerminalPanelResize(isResizingTerminalPanel, terminalPaneRef);

  // Lifecycle
  useHomeLifecycle({
    appUnlocked,
    initialLastEventId: bootstrap?.initialLastEventId ?? null,
    setHasReceivedInitialEventStreamPayload,
    setState,
    applyServerEventStreamState,
    reconcileServerCatalog,
    applyGoalEvent,
    setRuntimeErrors,
    routeReady,
    setRouteReady,
    authEnabled,
    authConfigurationError,
    pairTokenFromUrl,
    setPairTokenFromUrl,
    redeemPairMutation,
    pairRedeemAttempted,
    setPairRedeemAttempted,
    selectedRunId,
    setSelectedRunId,
    draftProjectPath,
    setDraftProjectPath,
    collapsedProjectPaths,
    setCollapsedProjectPaths,
    leftSidebarWidth,
    setLeftSidebarWidth,
    rightSidebarWidth,
    setRightSidebarWidth,
    isResizingLeftSidebar,
    setIsResizingLeftSidebar,
    isResizingRightSidebar,
    setIsResizingRightSidebar,
    selectedCliAgent,
    selectedModel,
    selectedEffort,
    hydratedRunSelectionId,
    themeMode,
    setThemeMode,
    filterEventStreamState,
    getSnapshotChecksum,
    runnerConnection,
  });

  const fileWorkspace = useManagerSelector(sideWindowManager, (state) => state.layout);
  const fileWorkspaceRoot = fileWorkspace.projectRoot ?? currentProjectScope;
  const fileWorkspaceAvailable = workspaceSideWindowAvailable || Boolean(fileWorkspace.projectRoot);
  const fileWorkspaceExpanded = fileWorkspace.expanded && rightSidebarOpen && !isCompactLayout && fileWorkspaceAvailable;
  const workspaceRunner = runnerConnection?.getSnapshot();
  const workspaceRunnerId = workspaceRunner?.runnerInstanceId ?? workspaceRunner?.profileId ?? "local-runner";

  const isHydratingConversations = appUnlocked && !hasReceivedInitialEventStreamPayload;

  useEffect(() => {
    if (!selectedRunId) {
      setRightSidebarOpen(false);
      setMobileWorkersOpen(false);
    }
    setExpandedDirectMessageIds(new Set());
  }, [selectedRunId, setExpandedDirectMessageIds, setMobileWorkersOpen, setRightSidebarOpen]);

  useLayoutEffect(() => {
    const { layout } = sideWindowManager.getSnapshot();
    sideWindowManager.resetFileTabs();
    if (layout.expanded || layout.projectRoot) {
      setRightSidebarOpen(false);
      setMobileWorkersOpen(false);
    }
  }, [currentProjectScope, selectedRunId, workspaceRunnerId, setMobileWorkersOpen, setRightSidebarOpen]);

  useLayoutEffect(() => {
    if (isCompactLayout) sideWindowManager.setExpanded(false);
  }, [isCompactLayout]);

  const openProjectFiles = useCallback((projectPath: string) => {
    sideWindowManager.openProject(projectPath, currentProjectScope, !isCompactLayout);
    if (isCompactLayout) {
      setMobileNavOpen(false);
      setMobileWorkersOpen(true);
    } else {
      setRightSidebarOpen(true);
    }
  }, [currentProjectScope, isCompactLayout, setMobileNavOpen, setMobileWorkersOpen, setRightSidebarOpen]);

  const closeFileWorkspace = useCallback(() => {
    sideWindowManager.closeWorkspace();
    setRightSidebarOpen(false);
    setMobileWorkersOpen(false);
  }, [setMobileWorkersOpen, setRightSidebarOpen]);

  useRunSelectionEffects({
    scrollRef,
    state,
    selectedRunId,
    selectedRun,
    selectedCliAgent,
    selectedModel,
    autoSelectedWorkerType,
    activeAllowedWorkerTypes,
    workerModelCatalog: workerCatalogQuery.data?.workerModels,
    workerModelsRefreshing: Boolean(workerCatalogQuery.data?.workerModelsRefreshing),
    setHydratedRunSelectionId,
    availableWorkerTypes,
    configuredAllowedWorkerTypes,
    apiKeys,
    setApiKeys,
    readMarkers: effectiveReadMarkers,
    setReadMarkers,
  });

  // Normalize selected model when catalog changes
  useEffect(() => {
    if (activeWorkerModelOptions.length === 0) return;
    const resolved = resolveSelectedWorkerModel(vm.activeWorkerModelType, selectedModel);
    if (activeWorkerModelOptions.some((o) => o.value === resolved)) {
      if (resolved !== selectedModel) {
        if (vm.activeWorkerModelType === "antigravity") {
          homeUiStateManager.setComposerSelectionField("effort", composerEffort, { userEdited: false });
        }
        homeUiStateManager.setComposerSelectionField("model", resolved, { userEdited: false });
      }
      return;
    }
    // Discovery may be a fallback list or an in-progress refresh. Even a
    // complete catalog is evidence that the saved choice is unavailable, not
    // permission to silently replace it with the first unrelated model.
  }, [activeWorkerModelOptions, vm.activeWorkerModelType, selectedModel, composerEffort]);

  const composerModelOptions = useMemo(() => {
    if (vm.activeWorkerModelType === "antigravity" && activeWorkerModelOptions.length === 0) {
      return activeWorkerModelOptions;
    }
    const resolved = resolveSelectedWorkerModel(vm.activeWorkerModelType, selectedModel);
    if (!selectedModel || activeWorkerModelOptions.some((option) => option.value === resolved)) {
      return activeWorkerModelOptions;
    }
    const discovered = workerCatalogQuery.data?.workerModels?.[vm.activeWorkerModelType];
    const catalogComplete = Array.isArray(discovered) && !workerCatalogQuery.data?.workerModelsRefreshing;
    if (!catalogComplete) return activeWorkerModelOptions;
    return [{
      value: selectedModel,
      label: t("conversation.composer.modelUnavailable", { model: selectedModel }),
      unavailable: true,
    }, ...activeWorkerModelOptions];
  }, [activeWorkerModelOptions, selectedModel, vm.activeWorkerModelType, workerCatalogQuery.data?.workerModels, workerCatalogQuery.data?.workerModelsRefreshing]);

  const composerAccountOptions = useMemo(() => {
    const options = [{
      value: "auto",
      label: gatewayModelSelected
        ? t("conversation.composer.account.gatewayProvider")
        : t("conversation.composer.account.auto"),
    }];
    if (gatewayModelSelected) return options;
    if (!effectiveComposerWorkerType) return options;
    for (const account of state.accounts ?? []) {
      if (!account.enabled) continue;
      if (account.cliType && account.cliType !== effectiveComposerWorkerType) continue;
      options.push({
        value: account.id,
        label: formatAccountOptionLabel(account),
      });
    }
    return options;
  }, [effectiveComposerWorkerType, gatewayModelSelected, state.accounts]);

  // Pre-warm the worker the user is about to use. Overlapping ACP startup
  // (~3–30 s depending on CLI) with composer typing keeps "press Send → first
  // token" close to model latency instead of model + worker boot. Bridge dedups
  // per pool key; we still gate per (cwd,type,model) here to avoid refire on
  // re-render or window focus.
  const prewarmedWorkerSlotsRef = useRef<Set<string>>(new Set());
  const effectivePrewarmType =
    selectedCliAgent === "auto" ? autoSelectedWorkerType : selectedCliAgent;
  useEffect(() => {
    if (!appUnlocked) return;
    if (!currentProjectScope) return;
    if (!effectivePrewarmType) return;
    const modelKey = selectedModel ?? "";
    const slot = `${currentProjectScope}::${effectivePrewarmType}::${modelKey}::${effectiveSelectedWorkerAccountId}`;
    if (prewarmedWorkerSlotsRef.current.has(slot)) return;
    prewarmedWorkerSlotsRef.current.add(slot);
    void runtimeApis.workers.prewarm({
        type: effectivePrewarmType,
        cwd: currentProjectScope,
        model: selectedModel ?? null,
        accountId: effectiveSelectedWorkerAccountId === "auto" ? null : effectiveSelectedWorkerAccountId,
    }).catch(() => {
      prewarmedWorkerSlotsRef.current.delete(slot);
    });
  }, [appUnlocked, currentProjectScope, effectivePrewarmType, effectiveSelectedWorkerAccountId, runtimeApis.workers, selectedModel]);

  // Auto-resume failed runs with backoff. Up to MAX_AUTO_RESUME_ATTEMPTS per
  // distinct failure; after that, surface the real error so the user is not
  // stuck staring at "Reconnecting..." forever.
  const MAX_AUTO_RESUME_ATTEMPTS = 3;
  useEffect(() => {
    cancelInactiveAutoResumeTimers(autoResumeStateRef.current, selectedRunId);
  }, [selectedRunId]);

  // Clear any lingering recover-run mutation error when the user
  // navigates away from the run it was triggered for. Without this the
  // mutation's `.error` stays in React Query state forever, ready to
  // re-surface in the inline error rail whenever that run is selected
  // again — long after the underlying problem has been worked around.
  useEffect(() => {
    const mutationRunId = recoverRun.variables?.runId;
    if (recoverRun.error && mutationRunId && mutationRunId !== selectedRunId) {
      recoverRun.reset();
    }
  }, [recoverRun, selectedRunId]);

  const selectedAutoResumeFailureKey = selectedRun?.status === "failed"
    ? `${selectedRun.failedAt ?? ""}:${selectedRun.lastError ?? ""}`
    : null;
  const isRecoverRunPendingForSelectedRun = isMutationPendingForSelectedRun({
    isPending: recoverRun.isPending,
    mutationRunId: recoverRun.variables?.runId,
    selectedRunId,
  });
  autoResumeRuntimeFactsRef.current = {
    activeRunId: selectedRunId,
    isAutoResumableConversation: Boolean(selectedRun && isDirectConversation),
    selectedRunStatus: selectedRun?.status ?? null,
    failureKey: selectedAutoResumeFailureKey,
    targetMessageId: latestUserCheckpoint?.id ?? null,
    failedWorkerAvailabilityStatus: failedWorkerAvailability?.availability.status ?? null,
    hasWorkerFailureDetail: Boolean(workerFailureDetail),
    recoverRunIsPending: isRecoverRunPendingForSelectedRun,
  };

  useEffect(() => {
    if (
      !selectedRunId || !selectedRun
      || !isDirectConversation
      || selectedRun.status !== "failed"
      || failedWorkerAvailability?.availability.status !== "ok"
      || isPermanentAutoResumeFailure(selectedAutoResumeFailureKey)
      || workerFailureDetail || !latestUserCheckpoint || isRecoverRunPendingForSelectedRun
    ) return;

    const runId = selectedRunId;
    const failureKey = selectedAutoResumeFailureKey ?? "";
    const targetMessageId = latestUserCheckpoint.id;
    const existing = autoResumeStateRef.current.get(runId);

    // New failure for this run — reset attempt counter and clear exhausted flag.
    if (!existing || existing.failureKey !== failureKey || existing.targetMessageId !== targetMessageId) {
      if (existing?.timerId) clearTimeout(existing.timerId);
      autoResumeStateRef.current.set(runId, { failureKey, targetMessageId, attempts: 0, timerId: null });
      autoResumeExhaustionManager.clear(runId);
    }

    const state = autoResumeStateRef.current.get(runId)!;
    if (state.timerId) return; // retry already scheduled
    if (state.attempts >= MAX_AUTO_RESUME_ATTEMPTS) {
      autoResumeExhaustionManager.mark(runId);
      return;
    }

    // Backoff: 1s, 4s, 10s.
    const delay = [1000, 4000, 10000][state.attempts] ?? 10000;
    const timerId = setTimeout(() => {
      const facts = autoResumeRuntimeFactsRef.current;
      if (!shouldFireAutoResumeTimer({
        entries: autoResumeStateRef.current,
        runId,
        failureKey,
        targetMessageId,
        activeRunId: facts.activeRunId,
        isAutoResumableConversation: facts.isAutoResumableConversation,
        selectedRunStatus: facts.selectedRunStatus,
        failedWorkerAvailabilityStatus: facts.failedWorkerAvailabilityStatus,
        hasWorkerFailureDetail: facts.hasWorkerFailureDetail,
        recoverRunIsPending: facts.recoverRunIsPending,
      })) {
        return;
      }
      const current = autoResumeStateRef.current.get(runId);
      if (!current) return;
      autoResumeStateRef.current.set(runId, { ...current, attempts: current.attempts + 1, timerId: null });
      // `resume`, never `retry`: a retry rewinds to `targetMessageId` and
      // supersedes everything after it. On a conversation whose only user
      // message is its first one, that discarded the entire transcript.
      recoverRun.mutate({ runId, action: "resume", targetMessageId });
    }, delay);
    autoResumeStateRef.current.set(runId, { ...state, timerId });
  }, [
    autoResumeExhaustedRunIds,
    failedWorkerAvailability?.availability.status,
    isDirectConversation,
    isRecoverRunPendingForSelectedRun,
    latestUserCheckpoint,
    recoverRun,
    selectedRun,
    selectedAutoResumeFailureKey,
    selectedRunId,
    workerFailureDetail,
  ]);

  useEffect(() => () => {
    autoResumeStateRef.current.forEach((entry) => {
      if (entry.timerId) clearTimeout(entry.timerId);
    });
    autoResumeStateRef.current.clear();
  }, []);

  const conversationFailure = useMemo(() => {
    if (!rawConversationFailure || rawConversationFailure.tone !== "progress") return rawConversationFailure;
    if (!selectedRunId || !autoResumeExhaustedRunIds.has(selectedRunId)) return rawConversationFailure;
    return {
      tone: "error" as const,
      action: "Run failed",
      message: stripRunFailurePrefix(selectedRun?.lastError) || "Auto-reconnect attempts exhausted.",
      suggestion: "Click reconnect to try again, or fix the worker runtime first.",
      details: [],
    };
  }, [autoResumeExhaustedRunIds, rawConversationFailure, selectedRun?.lastError, selectedRunId]);

  const { selectedRecoveryState } = useRunRecoveryState({ state, selectedRunId });

  // A failed rename is reported on the rename field itself, never in the
  // conversation's error panel, and only while that run's rename is open.
  const renameError = renameRun.error && renamingRunId && renameRun.variables?.runId === renamingRunId
    ? buildInlineError(renameRun.error).message
    : null;

  const selectedRunActivityAt = useMemo(() => {
    const stamps = [
      selectedRun?.lastActivityAt,
      selectedRunExecutionEvents[0]?.createdAt,
      ...conversationAgents.map((agent) => agent.updatedAt),
    ].map((value) => (value ? Date.parse(value) : Number.NaN)).filter(Number.isFinite);
    return stamps.length > 0 ? Math.max(...stamps) : null;
  }, [conversationAgents, selectedRun?.lastActivityAt, selectedRunExecutionEvents]);

  const appErrors = useAppErrors({
    state,
    selectedRunId,
    runtimeErrors,
    dismissedErrorKeys,
    selectedRunActivityAt,
    hasStuckWorker,
    projectFilesError: projectFilesQuery.error,
    settingsError: settingsQuery.error,
    commitWorkflowSettingsError: commitWorkflowSettings.error,
    runCommandError: runCommand.error,
    sendConversationMessageError: scopedMutationError(
      sendConversationMessage.error,
      sendConversationMessage.variables?.runId,
      selectedRunId,
    ),
    cancelQueuedMessageError: scopedMutationError(
      cancelQueuedMessage.error,
      cancelQueuedMessage.variables?.runId,
      selectedRunId,
    ),
    editQueuedMessageError: scopedMutationError(
      editQueuedMessage.error,
      editQueuedMessage.variables?.runId,
      selectedRunId,
    ),
    autoCommitChatError: scopedMutationError(
      autoCommitChat.error,
      autoCommitChat.variables?.runId,
      selectedRunId,
    ),
    runPresetCommandError: runPresetCommand.error,
    // Scope `recoverRun` error display to the run it was triggered for.
    // React Query keeps the last mutation error around until reset, so
    // without this an "Agent not found …" error from a failed recover
    // attempt on run A keeps showing while the user is now viewing run
    // B. Mismatch → suppress. We also reset the mutation on session
    // switch (effect below) so the error doesn't reappear if the user
    // navigates back to the original run.
    recoverRunError: shouldShowRecoverRunError({
      error: recoverRun.error,
      variablesRunId: recoverRun.variables?.runId,
      selectedRunId,
      selectedRun,
      selectedRunExecutionEvents,
      submittedAt: recoverRun.submittedAt,
      isFailedEditOpen: recoverRun.variables?.action === "edit"
        && Boolean(selectedRunId)
        && messageEditsByRun[selectedRunId!]?.messageId === recoverRun.variables.targetMessageId,
    })
      ? recoverRun.error
      : null,
    archiveRunError: scopedMutationError(archiveRun.error, archiveRun.variables?.runId, selectedRunId),
    deleteRunError: scopedMutationError(deleteRun.error, deleteRun.variables?.runId, selectedRunId),
    stopConversationError: scopedMutationError(
      stopConversation.error,
      stopConversation.variables?.runId,
      selectedRunId,
    ),
    stopWorkerError: scopedMutationError(stopWorker.error, stopWorker.variables?.runId, selectedRunId),
  });

  // Composer state
  const isSelectedConversationMessageTransportPending = isMutationPendingForSelectedRun({
    isPending: sendConversationMessage.isPending,
    mutationRunId: sendConversationMessage.variables?.runId,
    selectedRunId,
  });
  const pendingConversationMessageId = sendConversationMessage.variables?.clientMessageId ?? null;
  const unacknowledgedConversationMessageIds = sendConversationMessage.variables?.busyAction === "queue"
    ? busyMessageQueueState.pendingQueuedMessageIds
    : sendingUserMessageIds;
  const isSendingSelectedConversationMessage = isSelectedConversationMessageTransportPending
    && (
      !pendingConversationMessageId
      || unacknowledgedConversationMessageIds.has(pendingConversationMessageId)
    );
  const isSendingSelectedQueuedMessage = isMutationPendingForSelectedRun({
    isPending: sendQueuedMessageNow.isPending,
    mutationRunId: sendQueuedMessageNow.variables?.runId,
    selectedRunId,
  }) || isMutationPendingForSelectedRun({
    isPending: interruptQueuedMessage.isPending,
    mutationRunId: interruptQueuedMessage.variables?.runId,
    selectedRunId,
  });
  const isStoppingSelectedConversation = isMutationPendingForSelectedRun({
    isPending: stopConversation.isPending,
    mutationRunId: stopConversation.variables?.runId,
    selectedRunId,
  });
  const isStoppingSelectedWorker = isMutationPendingForSelectedRun({
    isPending: stopWorker.isPending,
    mutationRunId: stopWorker.variables?.runId,
    selectedRunId,
  });
  const pendingConversationWorkerId = resolvePendingConversationWorkerId({
    isPending: sendConversationMessage.isPending,
    mutationRunId: sendConversationMessage.variables?.runId,
    selectedRunId,
    selectedWorkerIds: selectedRunWorkersForDisplay.map((worker) => worker.id),
    pendingMessageId: pendingConversationMessageId,
    unacknowledgedMessageIds: unacknowledgedConversationMessageIds,
  });
  const directRunningConversationWorkerId = isDirectConversation
    && selectedRun?.status === "running"
    ? selectedRunWorkersForDisplay[0]?.id ?? null
    : null;
  const stoppableConversationWorkerId = busyConversationWorkerId ?? pendingConversationWorkerId ?? directRunningConversationWorkerId;
  const isConversationStoppable = Boolean(stoppableConversationWorkerId);
  const isStopConversationPending = isStoppingSelectedConversation || isStoppingSelectedWorker;
  const isStartingCurrentProjectConversation = runCommand.isPending
    && (!selectedRunId || selectedRunId === runCommand.variables?.requestedRunId)
    && (runCommand.variables?.projectPath ?? null) === (currentProjectScope ?? null);
  const isResumeRunRecoveryPendingForSelectedRun = isMutationPendingForSelectedRun({
    isPending: resumeRunRecovery.isPending,
    mutationRunId: resumeRunRecovery.variables?.runId,
    selectedRunId,
  });
  // Busy is a spinner; blocked is a lock. A send in flight only spins, because
  // its request stays open for as long as the worker takes to answer and the
  // user must be able to type and send the next message during that window.
  const isComposerSendBusy = isStartingCurrentProjectConversation || isSendingSelectedConversationMessage || isSendingSelectedQueuedMessage || isStopConversationPending;
  const isComposerSubmitBlocked = isStartingCurrentProjectConversation || isStopConversationPending;
  const busyMessageAction = parseBusyMessageAction(apiKeys.BUSY_MESSAGE_ACTION);
  const presetCommands = useMemo(
    () => readPresetCommands(apiKeys)
      .filter(isRunnablePresetCommand)
      .map((preset) => ({ id: preset.id, name: preset.name.trim() })),
    [apiKeys],
  );
  const hasBusyConversation = Boolean(stoppableConversationWorkerId);
  const lockedDirectWorkerLabel = WORKER_OPTIONS.find((o) => o.value === (selectedCliAgent === "auto" ? autoSelectedWorkerType : selectedCliAgent))?.label
    || WORKER_OPTIONS.find((o) => o.value === autoSelectedWorkerType)?.label
    || "Direct worker";
  const shouldLockDirectWorker = Boolean(selectedRunId);
  const selectedRunStatus = selectedRun?.status ?? null;
  const directControlPendingAssistantStatus = resolveDirectControlPendingAssistantStatus({
    isDirectConversation,
    pendingConversationWorkerId,
    busyConversationWorkerId,
    selectedRunStatus,
    workerStatuses: selectedRunWorkersForDisplay.map((worker) => worker.status),
    agentStates: conversationAgents.map((agent) => agent.state),
    hasAgentCurrentText: conversationAgents.some((agent) => Boolean(agent.currentText?.trim())),
    hasPendingHumanInput: conversationAgents.some(hasPendingHumanInputSignal),
  });
  const isSelectedRunQuotaWaiting = selectedRunStatus === "quota_waiting";
  const showDirectControlWorkingIndicator = directControlPendingAssistantStatus !== null && !isSelectedRunQuotaWaiting;
  const welcomeRepoName = resolveRepoName(currentProjectScope);
  const pairDeviceAvailabilityError = !authEnabled
    ? "Phone pairing requires OmniHarness auth. Set OMNIHARNESS_AUTH_PASSWORD or OMNIHARNESS_AUTH_PASSWORD_HASH and restart, then open Connect Phone again."
    : authConfigurationError;
  const stopConversationMutate = stopConversation.mutate;
  const stopWorkerMutate = stopWorker.mutate;
  const interruptQueuedMessageMutate = interruptQueuedMessage.mutate;
  const cancelQueuedMessageMutate = cancelQueuedMessage.mutate;
  const editQueuedMessageMutate = editQueuedMessage.mutate;
  const sendConversationMessageMutate = sendMessageToConversation;
  const runCommandMutate = startConversation;

  const handleStopConversation = useCallback(() => {
    if (!selectedRunId || isStopConversationPending) return;
    if (stoppableConversationWorkerId) stopWorkerMutate({ runId: selectedRunId, workerId: stoppableConversationWorkerId });
  }, [
    isStopConversationPending,
    selectedRunId,
    stopWorkerMutate,
    stoppableConversationWorkerId,
  ]);

  const handleStopRecoveryWait = useCallback(() => {
    if (!selectedRunId || isStopConversationPending) return;
    stopConversationMutate({ runId: selectedRunId });
  }, [isStopConversationPending, selectedRunId, stopConversationMutate]);

  const handleComposerEditQueuedMessage = useCallback((message: { id: string; runId: string; content: string }) => {
    editQueuedMessageMutate({ runId: message.runId, messageId: message.id, content: message.content }, {
      onSuccess: () => {
        if (homeUiStateManager.getSnapshot().selectedRunId !== message.runId) return;
        requestAnimationFrame(() => {
          commandInputRef.current?.focus();
          commandInputRef.current?.setSelectionRange(message.content.length, message.content.length);
        });
      },
    });
  }, [editQueuedMessageMutate]);

  const handleComposerInterruptQueuedMessage = useCallback((messageId: string) => {
    if (selectedRunId) interruptQueuedMessageMutate({ runId: selectedRunId, messageId });
  }, [interruptQueuedMessageMutate, selectedRunId]);

  const handleComposerCancelQueuedMessage = useCallback((messageId: string) => {
    if (selectedRunId) cancelQueuedMessageMutate({ runId: selectedRunId, messageId });
  }, [cancelQueuedMessageMutate, selectedRunId]);

  const handleComposerInterruptConversation = useCallback((draft: { content: string; attachments: PendingChatAttachment[] } | null) => {
    if (selectedRunId) interruptQueuedMessageMutate({ runId: selectedRunId, draft: draft ?? undefined });
  }, [interruptQueuedMessageMutate, selectedRunId]);

  const handleComposerSendConversationMessage = useCallback((content: string, attachments: PendingChatAttachment[], busyAction?: BusyMessageAction) => {
    if (!selectedRunId) return;
    // Typed while a question is open, a message answers it. The form's picks
    // exist only here, so they travel with the message or are lost.
    const asking = vm.primaryConversationAgent;
    const question = asking?.pendingElicitations?.[0];
    const questionReply = asking && question ? readElicitationReplyContext(asking.name, question) : null;
    sendConversationMessageMutate({ runId: selectedRunId, content, clientMessageId: createSentConversationMessageId(), attachments, busyAction, questionReply });
  }, [selectedRunId, sendConversationMessageMutate, vm.primaryConversationAgent]);

  const handleComposerRunCommand = useCallback((content: string, attachments: PendingChatAttachment[]) => {
    runCommandMutate({ content, attachments, projectPath: currentProjectScope, requestedRunId: createClientRunId() });
  }, [currentProjectScope, runCommandMutate]);

  const composerProjectFiles = projectFilesQuery.data?.files ?? EMPTY_PROJECT_FILES;

  const handleReload = useCallback(() => {
    clearPreviewCacheStorage();
    window.location.reload();
  }, []);

  const renderComposer = (className: string) => (
    <ComposerContainer
      className={className}
      commandInputRef={commandInputRef}
      selectedRunId={selectedRunId}
      currentProjectScope={currentProjectScope}
      projectFiles={composerProjectFiles}
      projectFilesIsFetched={projectFilesQuery.isFetched}
      onOpenProjectFile={actions.handleOpenProjectFile}
      themeMode={themeMode}
      shouldLockDirectWorker={shouldLockDirectWorker}
      lockedDirectWorkerLabel={lockedDirectWorkerLabel}
      selectedCliAgent={selectedCliAgent}
      setSelectedCliAgent={setSelectedCliAgent}
      composerWorkerOptions={composerWorkerOptions}
      selectedWorkerAccountId={effectiveSelectedWorkerAccountId}
      setSelectedWorkerAccountId={setSelectedWorkerAccountId}
      composerAccountOptions={composerAccountOptions}
      selectedModel={selectedModel}
      setSelectedModel={setSelectedModel}
      activeWorkerModelOptions={composerModelOptions}
      selectedEffort={composerEffort}
      setSelectedEffort={setSelectedEffort}
      permissionModeWorkerType={effectiveComposerWorkerType ?? null}
      selectedPermissionMode={selectedPermissionMode}
      setSelectedPermissionMode={setSelectedPermissionMode}
      isComposerSendBusy={isComposerSendBusy}
      isComposerSubmitBlocked={isComposerSubmitBlocked}
      isStopConversationPending={isStopConversationPending}
      isConversationStoppable={isConversationStoppable}
      hasBusyConversation={hasBusyConversation}
      busyMessageAction={busyMessageAction}
      queuedMessages={selectedQueuedMessages}
      promptSuggestion={selectPromptSuggestion({
        settings: apiKeys,
        isDirectConversation,
        isBusy: hasBusyConversation || isConversationStoppable,
        agent: vm.primaryConversationAgent,
      })}
      cancellingQueuedMessageIds={busyMessageQueueState.cancellingMessageIds}
      interruptingQueuedMessageIds={busyMessageQueueState.interruptingMessageIds}
      onEditQueuedMessage={handleComposerEditQueuedMessage}
      onInterruptQueuedMessage={handleComposerInterruptQueuedMessage}
      onCancelQueuedMessage={handleComposerCancelQueuedMessage}
      onInterruptConversation={handleComposerInterruptConversation}
      onSendConversationMessage={handleComposerSendConversationMessage}
      onSendEditedMessage={actions.handleSendEditedMessage}
      onCancelMessageEdit={actions.handleCancelEditingMessage}
      onRunCommand={handleComposerRunCommand}
      onStopConversation={handleStopConversation}
      planSurfaceOwner={vm.planSurfaceOwner}
      goal={selectedRunId ? state.goalsByRunId?.[selectedRunId] ?? null : null}
      onGoalSnapshot={applyGoalEvent}
    />
  );

  // Stable identities for the shell callbacks below.
  //
  // `sharedSidebarProps` is spread into `ConversationSidebar` and `HomeHeader`,
  // so React.memo compares each value individually — the container object being
  // a fresh literal is harmless, but the inline arrows inside it were not. Each
  // one took a new identity every render, which defeated memoization on the two
  // largest components in the shell. `commitRenamingRun` was the worst: it
  // closed over `state`, so by construction it changed on every SSE frame.
  //
  // The ref carries the values these handlers need without putting them in the
  // dependency arrays, so the handlers stay stable while still reading current
  // values when invoked.
  const shellCallbackDepsRef = useRef({ state, renameValue, actions, logoutMutation });
  useEffect(() => {
    shellCallbackDepsRef.current = { state, renameValue, actions, logoutMutation };
  });

  const openOnboarding = useCallback(() => setShowOnboarding(true), [setShowOnboarding]);
  const openFolderPicker = useCallback(() => setShowFolderPicker(true), [setShowFolderPicker]);
  const openPairDeviceDialog = useCallback(() => setShowPairDeviceDialog(true), [setShowPairDeviceDialog]);
  const openExternalSessions = useCallback(() => setShowExternalSessionsPicker(true), [setShowExternalSessionsPicker]);
  const logout = useCallback(() => shellCallbackDepsRef.current.logoutMutation.mutate(), []);
  const commitRenamingRun = useCallback((runId: string) => {
    const current = shellCallbackDepsRef.current;
    current.actions.handleCommitRenamingRun(runId, current.renameValue, current.state);
  }, []);

  // Auth gates
  if (!routeReady || sessionQuery.isLoading || (authEnabled && !appUnlocked && Boolean(pairTokenFromUrl) && redeemPairMutation.isPending)) {
    return <BootShell />;
  }

  if (authEnabled && !appUnlocked) {
    return (
      <LoginShell
        configurationError={authConfigurationError}
        error={authError}
        isSubmitting={loginMutation.isPending}
        isRedeemingPair={Boolean(pairTokenFromUrl) && !authConfigurationError && !pairRedeemError}
        pairError={pairRedeemError}
        onSubmit={async (password) => {
          setAuthError(null);
          await loginMutation.mutateAsync(password);
          await runnerConnection?.retry();
        }}
        accessory={<RunnerControls />}
        remote={runnerConnection ? !runnerConnection.isSameOrigin() : false}
      />
    );
  }

  const sharedSidebarProps = {
    filteredProjects: filteredProjects as SidebarGroup[],
    activeProjects: stableActiveProjects,
    conversationSidebarTab: conversationSidebarTab as ConversationSidebarTab,
    setConversationSidebarTab,
    isHydratingConversations,
    searchQuery,
    setSearchQuery,
    selectedRunId,
    messages: state.messages,
    readMarkers: effectiveReadMarkers,
    collapsedProjectPaths,
    visibleProjectSessionCounts,
    onProjectOpenChange: actions.handleProjectOpenChange,
    onReorderProjects: actions.handleReorderProjects,
    onCollapseAllProjects: collapseProjects,
    onShowMoreProjectSessions: actions.handleShowMoreProjectSessions,
    setShowSettings,
    openOnboarding,
    openFolderPicker,
    startNewPlan: actions.handleStartNewPlan,
    beginConversationInProject: actions.beginConversationInProject,
    presetCommands,
    runPresetCommand: actions.handleRunPresetCommand,
    isPresetCommandPending: runPresetCommand.isPending,
    onOpenProjectFiles: openProjectFiles,
    handleRemoveProject: actions.handleRemoveProject,
    selectRun: actions.handleSelectRun,
    renamingRunId,
    renameValue,
    renameSource,
    renameError,
    setRenameValue,
    movingRunId,
    moveRunProjectPath,
    setMoveRunProjectPath,
    moveRunToProjectOptions: explicitProjects,
    startMovingRun: actions.handleStartMovingRun,
    confirmMoveRunToProject: actions.handleConfirmMoveRunToProject,
    cancelMovingRun: actions.handleCancelMovingRun,
    isMoveRunToProjectPending: moveRunToProject.isPending,
    startRenamingRun: actions.handleStartRenamingRun,
    commitRenamingRun,
    cancelRenamingRun: actions.handleCancelRenamingRun,
    archiveRun: actions.handleArchiveRun,
    deleteRun: actions.handleDeleteRun,
    authEnabled,
    openPairDeviceDialog,
    logout,
    themeMode,
    setThemeMode,
    onOpenExternalSessions: openExternalSessions,
  };

  const openHandoff = (reason: HandoffReason, forkedFromMessageId: string | null = null) => {
    if (!selectedRunId) return;
    const normalized = normalizeWorkerType(vm.primaryConversationAgent?.type ?? "") as SupportedWorkerType;
    const sourceWorkerType = SUPPORTED_WORKER_TYPES.includes(normalized) ? normalized : null;
    const saved = selectedRun && sourceWorkerType
      ? resolveRunComposerSelection({ run: selectedRun, activeAllowedWorkerTypes: [sourceWorkerType] })
      : null;
    handoffManager.open({
      runId: selectedRunId,
      workerId: vm.primaryConversationAgent?.name ?? null,
      sourceWorkerType,
      sourceSelection: saved && { model: saved.model, effort: saved.effort, accountId: saved.accountId === "auto" ? "" : saved.accountId },
      forkedFromMessageId,
      reason,
    });
  };

  return (
    <div
      className="omni-app-text-scale flex h-dvh w-full overflow-hidden bg-background text-foreground lg:h-screen"
      style={appearanceTextSizeStyle}
    >
      <div
        className={`relative z-30 hidden h-full shrink-0 overflow-hidden border-r bg-background transition-[width,opacity] duration-150 ease-out lg:flex motion-reduce:transition-none ${leftSidebarOpen ? "border-border opacity-100" : "pointer-events-none border-transparent opacity-0"}`}
        style={{ width: leftSidebarOpen ? leftSidebarWidth : 0 }}
        aria-hidden={!leftSidebarOpen}
        inert={!leftSidebarOpen ? true : undefined}
      >
        <button
          type="button"
          className="absolute inset-y-0 right-0 z-10 w-3 translate-x-1/2 cursor-col-resize bg-transparent"
          aria-label={t("sidebar.resize.conversations")}
          onPointerDown={layout.handleLeftSidebarResizeStart}
        />
        <div className={`flex h-full min-w-0 flex-1 transition-transform duration-150 ease-out motion-reduce:transition-none ${leftSidebarOpen ? "translate-x-0" : "-translate-x-3"}`}>
          {isCompactLayout ? null : (
            <ConversationSidebar
              {...sharedSidebarProps}
              runnerControlsMode="desktop"
              onCollapse={() => setLeftSidebarOpen(false)}
            />
          )}
        </div>
      </div>

      <div className={`relative min-w-0 flex-1 flex-col bg-background ${fileWorkspaceExpanded ? "hidden" : "flex"}`}>
        <HomeHeader
          {...sharedSidebarProps}
          startRenamingRun={actions.handleStartTopBarRenamingRun}
          mobileNavOpen={mobileNavOpen}
          setMobileNavOpen={setMobileNavOpen}
          leftSidebarOpen={leftSidebarOpen}
          setLeftSidebarOpen={setLeftSidebarOpen}
          activeConversationCwd={activeConversationCwd}
          selectedRun={selectedRun}
          workspaceSideWindowAvailable={fileWorkspaceAvailable}
          workspaceRunnerId={workspaceRunnerId}
          projectRoot={fileWorkspaceRoot}
          themeMode={themeMode}
          setThemeMode={setThemeMode}
          rightSidebarOpen={rightSidebarOpen}
          setRightSidebarOpen={setRightSidebarOpen}
          terminalPanelOpen={terminalPanelOpen}
          setTerminalPanelOpen={setTerminalPanelOpen}
          mobileWorkersOpen={mobileWorkersOpen}
          setMobileWorkersOpen={setMobileWorkersOpen}
          onCloseFileWorkspace={closeFileWorkspace}
          mobileTerminalOpen={mobileTerminalOpen}
          setMobileTerminalOpen={setMobileTerminalOpen}
          onCommitNow={() => actions.handleManualCommitChat("commit")}
          onCommitAndPushNow={() => actions.handleManualCommitChat("commit-push")}
          onPrimaryCommit={() => actions.handleManualCommitChat()}
          autoCommitMilestonesEnabled={actions.autoCommitMilestonesEnabled}
          pushOnCommitEnabled={actions.pushOnCommitEnabled}
          onAutoCommitMilestonesChange={(checked) => actions.updateCommitWorkflowSetting("GIT_AUTO_COMMIT_MILESTONES", checked)}
          onPushOnCommitChange={(checked) => actions.updateCommitWorkflowSetting("GIT_PUSH_ON_COMMIT", checked)}
          isAutoCommitChatPending={autoCommitChat.isPending}
          onForkSession={actions.handleForkSession}
          onForkSessionIntoWorktree={actions.handleForkSessionIntoWorktree}
          onForkSessionToDifferentCli={() => { openHandoff("manual_session"); }}
          canForkSession={Boolean(selectedRunId && latestUserCheckpoint)}
          onReload={handleReload}
        />

        <ConversationMain
          scrollRef={scrollRef}
          selectedRunId={selectedRunId}
          selectedRun={selectedRun}
          welcomeRepoName={welcomeRepoName}
          loadedProjects={explicitProjects}
          onSelectWelcomeProject={actions.beginConversationInProject}
          isDirectConversation={isDirectConversation}
          appErrors={appErrors}
          onDismissAppError={homeUiSetters.dismissAppError}
          conversationFailure={conversationFailure}
          onCredentialReauthenticate={hasCredentialReauthFailure ? handleCredentialReauthenticate : undefined}
          directConversationMessages={directConversationMessages}
          locallySentUserMessageIds={locallySentUserMessageIds}
          sendingUserMessageIds={sendingUserMessageIds}
          primaryConversationAgent={vm.primaryConversationAgent}
          primaryConversationWorkerId={vm.primaryConversationAgent?.name ?? null}
          planSurfaceOwner={vm.planSurfaceOwner}
          initialWorkerEntries={state.workerEntries}
          unifiedWorkerStreamEnabled={bootstrap?.features?.unifiedWorkerStream ?? false}
          isHydratingConversations={isHydratingConversations}
          isSelectedConversationPreviewAvailable={isSelectedConversationPreviewAvailable}
          isSelectedConversationLoaded={isSelectedConversationLoaded}
          recoverRun={recoverRun}
          recoveryState={selectedRecoveryState}
          resumeRunRecovery={{ isPending: isResumeRunRecoveryPendingForSelectedRun }}
          stopRunRecovery={{ isPending: isStopConversationPending }}
          showRecoverableRunningState={showRecoverableRunningState}
          hasStuckWorker={hasStuckWorker}
          latestUserCheckpoint={latestUserCheckpoint}
          handleRetryMessage={actions.handleRetryMessage}
          handleResumeRunRecovery={actions.handleResumeRunRecovery}
          handleStopRecoveryWait={handleStopRecoveryWait}
          handleStartEditingMessage={actions.handleStartEditingMessage}
          handleForkMessage={actions.handleForkMessage}
          handleForkMessageIntoWorktree={actions.handleForkMessageIntoWorktree}
          handleForkMessageToDifferentCli={(message) => { openHandoff("manual_message", message.id); }}
          handleQuotaHandoffToDifferentCli={() => { openHandoff("quota_exhausted"); }}
          handleConfirmForkMessageIntoWorktree={actions.handleConfirmForkMessageIntoWorktree}
          editingMessageId={selectedRunId ? messageEditsByRun[selectedRunId]?.messageId ?? null : null}
          conversationAgents={conversationAgents}
          showDirectControlWorkingIndicator={showDirectControlWorkingIndicator}
          directControlPendingAssistantStatus={directControlPendingAssistantStatus}
          emptyComposer={renderComposer("mt-2 w-full pt-0 sm:pt-0")}
          projectRoot={currentProjectScope}
          onOpenProjectFile={actions.handleOpenProjectFile}
          setMobileConversationListOpen={setMobileNavOpen}
          onRespondElicitation={(input) => respondElicitation.mutateAsync(input)}
          onRespondPermission={(input) => respondPermission.mutate(input)}
          respondingElicitationRequestId={respondElicitation.isPending && respondElicitation.variables?.workerId === vm.primaryConversationAgent?.name ? respondElicitation.variables.requestId : null}
          respondingPermissionRequestId={respondPermission.isPending && respondPermission.variables?.workerId === vm.primaryConversationAgent?.name ? respondPermission.variables.requestId : null}
        />

        {selectedRunId ? renderComposer("w-full") : null}
      </div>

      <div
        ref={terminalPaneRef}
        className={`relative hidden h-full shrink-0 overflow-hidden border-l bg-background transition-[width,opacity] duration-150 ease-out motion-reduce:transition-none ${fileWorkspaceExpanded ? "" : "lg:flex"} ${terminalPanelOpen ? "border-border opacity-100" : "pointer-events-none border-transparent opacity-0"}`}
        style={{ width: terminalPanelOpen ? terminalPanelWidth : 0 }}
        aria-hidden={!terminalPanelOpen || fileWorkspaceExpanded}
        inert={!terminalPanelOpen || fileWorkspaceExpanded ? true : undefined}
      >
        <button
          type="button"
          className="absolute inset-y-0 left-0 z-10 w-3 -translate-x-1/2 cursor-col-resize bg-transparent"
          aria-label={t("terminal.resize")}
          onPointerDown={layout.handleTerminalPanelResizeStart}
        />
        <div className="flex h-full min-w-0 flex-1 flex-col pl-2">
          <div className="flex items-center justify-between border-b px-3 py-1.5">
            <span className="text-xs font-medium text-muted-foreground">{t("terminal.title")}</span>
            <button
              type="button"
              className="rounded p-1 text-muted-foreground hover:text-foreground"
              aria-label={t("terminal.close")}
              title={t("terminal.close")}
              onClick={() => setTerminalPanelOpen(false)}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 bg-black p-1">
            {terminalPanelOpen ? <InteractiveTerminal conversationId={selectedRunId} /> : null}
          </div>
        </div>
      </div>

      {fileWorkspaceAvailable ? (
        <div
          className={`relative hidden h-full min-w-0 overflow-hidden bg-background lg:flex ${fileWorkspaceExpanded
            ? "flex-1"
            : `shrink-0 border-l transition-[width,opacity] duration-150 ease-out motion-reduce:transition-none ${rightSidebarOpen ? "border-border opacity-100" : "pointer-events-none border-transparent opacity-0"}`}`}
          style={fileWorkspaceExpanded ? undefined : { width: rightSidebarOpen ? rightSidebarWidth : 0 }}
          aria-hidden={!rightSidebarOpen}
          inert={!rightSidebarOpen ? true : undefined}
        >
          {!fileWorkspaceExpanded && (
            <button
              type="button"
              className="absolute inset-y-0 left-0 z-10 w-3 -translate-x-1/2 cursor-col-resize bg-transparent"
              aria-label={t("sidebar.resize.workspace")}
              onPointerDown={layout.handleRightSidebarResizeStart}
            />
          )}
          <div className={`flex h-full min-w-0 flex-1 ${fileWorkspaceExpanded ? "" : `pl-2 transition-transform duration-150 ease-out motion-reduce:transition-none ${rightSidebarOpen ? "translate-x-0" : "translate-x-3"}`}`}>
            {/* Loading this must not suspend the whole app: revealing it again resets the tab just opened. */}
            <Suspense fallback={null}>
              <SideWindow
                projectRoot={fileWorkspaceRoot}
                runnerId={workspaceRunnerId}
                visible={rightSidebarOpen && !isCompactLayout}
                expanded={fileWorkspaceExpanded}
                onToggleExpanded={() => sideWindowManager.setExpanded(!fileWorkspaceExpanded)}
                onCloseWindow={closeFileWorkspace}
              />
            </Suspense>
          </div>
        </div>
      ) : null}

      <OnboardingSetupDialog
        open={showOnboarding}
        onOpenChange={setShowOnboarding}
        workers={catalogWorkers}
        onRefreshWorkerCatalog={() => refreshWorkerCatalog.mutate()}
        workerCatalogRefreshing={refreshWorkerCatalog.isPending || workerCatalogQuery.isFetching}
        onOpenAgentSettings={() => { setActiveSettingsTab("agents"); setShowSettings(true); }}
        onSignInClaude={() => {
          setShowOnboarding(false);
          setActiveSettingsTab("agents");
          setShowSettings(true);
          void claudeAccountAuthManager.beginLocalSignIn();
        }}
      />

      <VoiceSetupDialog />

      <SettingsDialog
        open={showSettings}
        onOpenChange={setShowSettings}
        activeSettingsTab={activeSettingsTab}
        setActiveSettingsTab={setActiveSettingsTab}
        settingsDraft={settingsDraft}
        setSetting={(key, value) => settingsDraftManager.setField(key, value)}
        discardSettingsDraft={() => settingsDraftManager.discardDraft()}
        secretStates={settingsQuery.data?.secrets}
        settingsWorkers={settingsWorkers}
        accounts={state.accounts}
        onAccountsChanged={(nextAccounts) => stateManager.update((current) => ({ ...current, accounts: nextAccounts }))}
        onRefreshAccounts={refreshAccounts}
        workerCatalogQuery={workerCatalogQuery}
        onRefreshWorkerCatalog={() => refreshWorkerCatalog.mutate()}
        workerCatalogRefreshing={refreshWorkerCatalog.isPending || workerCatalogQuery.isFetching}
        settingsDiagnostics={settingsDiagnostics}
        resourceSnapshot={settingsQuery.data?.resourceSnapshot}
        saveSettings={saveSettings}
        claudeAccountAuthManager={claudeAccountAuthManager}
        themeMode={themeMode}
      />

      <AgentSignInDialog />

      <PairDeviceDialog
        open={showPairDeviceDialog}
        onOpenChange={setShowPairDeviceDialog}
        selectedRunId={selectedRunId}
        publicOrigin={sessionQuery.data?.publicOrigin ?? null}
        availabilityError={pairDeviceAvailabilityError}
      />

      <FolderPickerDialog
        open={showFolderPicker}
        onOpenChange={setShowFolderPicker}
        onSelect={actions.handleAddProject}
      />

      <AttachmentImagePreviewDialog />

      <CrossCliHandoffDialog
        onCompleted={(runId) => actions.handleSelectRun(runId)}
        workerModels={workerCatalogQuery.data?.workerModels}
        accounts={state.accounts}
        themeMode={themeMode}
      />

      <ExternalSessionsPicker
        open={showExternalSessionsPicker}
        onClose={() => setShowExternalSessionsPicker(false)}
        onResumed={(runId) => actions.handleSelectRun(runId)}
        canForkCurrent={Boolean(selectedRunId && (selectedRun?.mode === "direct" || selectedRun?.mode === "commit") && vm.primaryConversationAgent)}
        onForkCurrent={() => { openHandoff("manual_session"); }}
      />

      <Dialog
        open={deletingRun !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            actions.handleCancelDeleteRun();
          }
        }}
      >
        <DialogContent showCloseButton={false} initialFocus={deleteRunButtonRef}>
          <DialogHeader>
            <DialogTitle>{t("conversation.delete.title")}</DialogTitle>
            <DialogDescription>
              {t("conversation.delete.description", { title: deletingRun?.title || "" })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={actions.handleCancelDeleteRun}
              disabled={deleteRun.isPending}
            >
              {t("common.cancel")}
            </Button>
            <Button
              ref={deleteRunButtonRef}
              type="button"
              variant="destructive"
              onClick={actions.handleConfirmDeleteRun}
              disabled={deleteRun.isPending}
            >
              {t("conversation.sidebar.delete")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
