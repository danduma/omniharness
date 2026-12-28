"use client";

import type React from "react";
import { useCallback, useMemo } from "react";
import { useMutation } from "@tanstack/react-query";
import { handOverAttachmentPreviews } from "@/interface/attachments/AttachmentUrlManager";
import type { PendingChatAttachment } from "@/lib/chat-attachments";
import type { ElicitationReplyContext } from "@/lib/acp/elicitation-questions";
import { mergeAppErrors } from "@/lib/app-errors";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import { runtimeErrorMessage } from "@/runtime-api/request";
import { getManualCommitPrompt, type ManualCommitAction } from "@/lib/commit-workflow";
import { applyRunRecoveryOptimisticUpdate, type RecoverableConversationState } from "@/lib/run-recovery-state";
import type { WorkerTerminalProcess } from "@/lib/worker-terminal-processes";
import { busyMessageQueueManager } from "./BusyMessageQueueManager";
import { useQueuedMessageMutations } from "./useQueuedMessageMutations";
import { uploadPendingChatAttachments } from "./upload-attachments";
import { shouldSelectRecoveredRunAfterSuccess } from "./auto-resume-selection";
import {
  buildLaunchPreferenceBody,
  resolveComposerLaunchSelection,
  type ComposerLaunchSelection,
} from "./composer-launch-selection";
import { homeUiSetters, homeUiStateManager } from "./HomeUiStateManager";
import { sentConversationMessagesManager } from "./SentConversationMessagesManager";
import { appearancePreferencesManager } from "./AppearancePreferencesManager";
import { settingsDraftManager } from "./SettingsDraftManager";
import { gitWorkspaceManager, type GitWorkspaceLaunchRequest } from "./GitWorkspaceManager";
import type { BusyMessageAction } from "./busy-message-behavior";
import {
  appendCreatedConversationSnapshot,
  appendSentConversationMessageSnapshot,
  buildOptimisticCreatedConversationSnapshot,
  buildOptimisticQueuedConversationMessage,
  buildOptimisticSentConversationMessage,
  buildInlineError,
  removeRunFromHomeState,
  restoreRunSlice,
  resolveOptimisticSentConversationMessage,
  type CreatedConversationSnapshot,
} from "./utils";
import type {
  AgentSnapshot,
  ComposerWorkerOption,
  EventStreamState,
  MessageRecord,
  RunRecord,
  WorkerType,
} from "./types";
import {
  applyElicitationOptimisticUpdate,
  applyPermissionOptimisticUpdate,
  applyStopConversationOptimisticUpdate,
  applyStopWorkerOptimisticUpdate,
  isAlreadyResolvedHumanInputError,
  mergeLoadedWorkerHistoryAgent,
  ownsConversationSideEffects,
  ownsOptimisticRunSelection,
  replaceBrowserConversationPath,
  resolveQueuedMessageRowAfterSend,
  shouldClearSubmittedComposer,
  shouldRestoreSelectionAfterOptimisticRemovalError,
  shouldSelectProjectMutationResult,
} from "./mutations/optimistic-state";

export {
  mergeLoadedWorkerHistoryAgent,
  ownsConversationSideEffects,
  ownsOptimisticRunSelection,
  ownsSelectionFromMutationStart,
  resolveQueuedMessageRowAfterSend,
  shouldClearSubmittedComposer,
  shouldRestoreSelectionAfterOptimisticRemovalError,
  shouldSelectProjectMutationResult,
  shouldSelectSourceRunMutationResult,
} from "./mutations/optimistic-state";


export interface UseHomeMutationsParams {
  state: EventStreamState;
  setState: React.Dispatch<React.SetStateAction<EventStreamState>>;
  selectedRunId: string | null;
  selectedCliAgent: ComposerWorkerOption;
  selectedWorkerAccountId: string;
  selectedModel: string;
  selectedEffort: string;
  selectedPermissionMode: string;
  autoSelectedWorkerType: string | null;
  activeAllowedWorkerTypes: string[];
  activeWorkerModelValues: string[];
  renamingRunId: string | null;
  pendingDeletedRunIdsRef: React.RefObject<Set<string>>;
  pendingCreatedConversationSnapshotsRef: React.RefObject<Map<string, CreatedConversationSnapshot>>;
  loadingWorkerHistoryIdsRef: React.RefObject<Set<string>>;
  scrollConversationToBottom: () => void;
  sessionQueryRefetch: () => Promise<unknown>;
}

export function useHomeMutations({
  state,
  setState,
  selectedRunId,
  selectedCliAgent,
  selectedWorkerAccountId,
  selectedModel,
  selectedEffort,
  selectedPermissionMode,
  autoSelectedWorkerType,
  activeAllowedWorkerTypes,
  activeWorkerModelValues,
  renamingRunId,
  pendingDeletedRunIdsRef,
  pendingCreatedConversationSnapshotsRef,
  loadingWorkerHistoryIdsRef,
  scrollConversationToBottom,
  sessionQueryRefetch,
}: UseHomeMutationsParams) {
  const runtimeApis = useRuntimeAPIs();
  const {
    setCommand,
    setAuthError,
    setRuntimeErrors,
    setPairRedeemError,
    setRenamingRunId,
    setRenameValue,
    setRenameSource,
    setMovingRunId,
    setMoveRunProjectPath,
    setSelectedRunId,
    setApiKeys,
    setShowSettings,
    setMobileNavOpen,
    setAttachments,
    clearAttachments,
  } = homeUiSetters;
  const composerLaunchSelection = useMemo(() => resolveComposerLaunchSelection({
    selectedCliAgent,
    selectedModel,
    selectedEffort,
    selectedWorkerAccountId,
    selectedPermissionMode: selectedPermissionMode,
    autoSelectedWorkerType: autoSelectedWorkerType as WorkerType | null,
    activeAllowedWorkerTypes: activeAllowedWorkerTypes as WorkerType[],
    activeWorkerModelValues,
  }), [
    activeAllowedWorkerTypes,
    activeWorkerModelValues,
    autoSelectedWorkerType,
    selectedCliAgent,
    selectedEffort,
    selectedModel,
    selectedWorkerAccountId,
    selectedPermissionMode,
  ]);

  // Worker-scoped failures still belong to a conversation, so resolve the
  // owning run to keep the error out of every other session's banner.
  const runIdForWorker = (workerId: string) =>
    (state.workers || []).find((worker) => worker.id === workerId)?.runId ?? null;

  const loginMutation = useMutation({
    mutationFn: async (password: string) => runtimeApis.auth.login({
      password,
      label: "Browser session",
    }) as Promise<{ ok: true }>,
    onSuccess: async () => {
      setAuthError(null);
      await sessionQueryRefetch();
    },
    onError: (error) => {
      setAuthError(runtimeErrorMessage(error));
    },
  });

  const logoutMutation = useMutation({
    mutationFn: async () => runtimeApis.auth.logout() as Promise<{ ok: true }>,
    onSuccess: () => {
      window.location.replace("/");
    },
    onError: (error) => {
      setRuntimeErrors((current) => mergeAppErrors(current, [
        buildInlineError(error, { source: "Auth", action: "Log out" }),
      ]));
    },
  });

  const redeemPairMutation = useMutation({
    mutationFn: async (pairToken: string) => runtimeApis.auth.redeemPair({
      pairToken,
    }) as Promise<{ ok: true; targetPath: string }>,
    onSuccess: (payload) => {
      setPairRedeemError(null);
      window.location.replace(payload.targetPath || "/");
    },
    onError: (error) => {
      setPairRedeemError(runtimeErrorMessage(error));
    },
  });

  const saveSettings = useMutation({
    mutationFn: async () => {
      const operation = settingsDraftManager.beginSave();
      await runtimeApis.settings.save(operation.values);
      return operation;
    },
    onSuccess: (operation) => {
      settingsDraftManager.acknowledgeSave(operation);
      appearancePreferencesManager.saveDraft();
      setApiKeys((current) => ({ ...current, ...operation.values }));
      if (settingsDraftManager.getSnapshot().dirtyKeys.size === 0) {
        setShowSettings(false);
      }
    },
  });

  const commitWorkflowSettings = useMutation({
    mutationFn: async ({ key, value }: { key: string; value: string }) => {
      await runtimeApis.settings.save({ [key]: value });
      return { key, value };
    },
    onMutate: ({ key, value }) => {
      const previousValue = homeUiStateManager.getSnapshot().apiKeys[key] ?? "";
      setApiKeys((current) => ({ ...current, [key]: value }));
      settingsDraftManager.setField(key, value);
      const fieldRevision = settingsDraftManager.getSnapshot().fieldRevisions[key] ?? 0;
      return { key, value, previousValue, fieldRevision };
    },
    onSuccess: ({ key, value }, _variables, context) => {
      settingsDraftManager.markFieldsSaved(
        { [key]: value },
        context ? { [key]: context.fieldRevision } : {},
      );
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      const ownsLatestEdit = settingsDraftManager.getSnapshot().fieldRevisions[context.key] === context.fieldRevision;
      if (!ownsLatestEdit) return;
      setApiKeys((current) => current[context.key] === context.value
        ? { ...current, [context.key]: context.previousValue }
        : current);
      settingsDraftManager.setField(context.key, context.previousValue);
    },
  });

  const renameRun = useMutation({
    onMutate: () => ({ dialogRevision: homeUiStateManager.getSnapshot().renameDialogRevision }),
    mutationFn: async ({ runId, title }: { runId: string; title: string }) =>
      runtimeApis.runs.update({ runId, patch: { title } }) as Promise<{
        ok: true;
        runId: string;
        title: string;
        titleRevision?: number;
      }>,
    onSuccess: (data, variables, context) => {
      setState((current: typeof state) => ({
        ...current,
        runs: (current.runs || []).map((run: RunRecord) =>
          run.id === variables.runId ? {
            ...run,
            title: data.title || variables.title,
            ...(typeof data.titleRevision === "number" ? { titleRevision: data.titleRevision } : {}),
            titleOwnership: "manual",
          } : run,
        ),
      }));
      if (homeUiStateManager.getSnapshot().renameDialogRevision === context?.dialogRevision) {
        setRenamingRunId(null);
        setRenameValue("");
        setRenameSource(null);
      }
    },
  });

  const moveRunToProject = useMutation({
    onMutate: (variables: { runId: string; projectPath: string }) => {
      const previousProjectPath = state.runs.find((run) => run.id === variables.runId)?.projectPath ?? null;
      const dialogRevision = homeUiStateManager.getSnapshot().moveDialogRevision;
      setState((current: typeof state) => ({
        ...current,
        runs: (current.runs || []).map((run: RunRecord) =>
          run.id === variables.runId ? { ...run, projectPath: variables.projectPath } : run,
        ),
      }));
      return { previousProjectPath, dialogRevision };
    },
    mutationFn: async ({ runId, projectPath }: { runId: string; projectPath: string }) =>
      runtimeApis.runs.update({
        runId,
        patch: { projectPath },
      }) as Promise<{ ok: true; runId: string; projectPath: string }>,
    onSuccess: (data, variables, context) => {
      const nextProjectPath = data.projectPath || variables.projectPath;
      setState((current: typeof state) => ({
        ...current,
        runs: (current.runs || []).map((run: RunRecord) =>
          run.id === variables.runId ? { ...run, projectPath: nextProjectPath } : run,
        ),
      }));
      if (homeUiStateManager.getSnapshot().moveDialogRevision === context?.dialogRevision) {
        setMovingRunId(null);
        setMoveRunProjectPath("");
      }
    },
    onError: (_error, variables, context) => {
      if (!context) return;
      setState((current) => ({
        ...current,
        runs: current.runs.map((run) => run.id === variables.runId && run.projectPath === variables.projectPath
          ? { ...run, projectPath: context.previousProjectPath }
          : run),
      }));
    },
  });

  const deleteRun = useMutation({
    onMutate: (variables: { runId: string }) => {
      const snap = homeUiStateManager.getSnapshot();
      const previousState = state;
      const previousSelectedRunId = selectedRunId;
      const previousRenamingRunId = renamingRunId;
      const previousRenameValue = snap.renameValue;
      const previousRenameSource = snap.renameSource;
      const previousPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.get(variables.runId);
      const hadPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.has(variables.runId);

      pendingDeletedRunIdsRef.current.add(variables.runId);
      pendingCreatedConversationSnapshotsRef.current.delete(variables.runId);
      setState((current: typeof state) => removeRunFromHomeState(current, variables.runId));

      if (selectedRunId === variables.runId) setSelectedRunId(null);
      if (renamingRunId === variables.runId) {
        setRenamingRunId(null);
        setRenameValue("");
        setRenameSource(null);
      }

      const optimisticRenameDialogRevision = homeUiStateManager.getSnapshot().renameDialogRevision;

      return {
        previousState,
        previousSelectedRunId,
        previousRenamingRunId,
        previousRenameValue,
        previousRenameSource,
        previousPendingCreatedSnapshot,
        hadPendingCreatedSnapshot,
        optimisticRenameDialogRevision,
      };
    },
    mutationFn: async ({ runId }: { runId: string }) =>
      runtimeApis.runs.remove({ runId }),
    onSuccess: (_data, variables) => {
      setState((current: typeof state) => removeRunFromHomeState(current, variables.runId));
    },
    onError: (_error, variables, context) => {
      if (!context) return;
      pendingDeletedRunIdsRef.current.delete(variables.runId);
      if (context.hadPendingCreatedSnapshot && context.previousPendingCreatedSnapshot) {
        pendingCreatedConversationSnapshotsRef.current.set(variables.runId, context.previousPendingCreatedSnapshot);
      }
      setState((current) => restoreRunSlice(current, context.previousState, variables.runId));
      if (shouldRestoreSelectionAfterOptimisticRemovalError({
        removedRunId: variables.runId,
        selectedRunIdAtStart: context.previousSelectedRunId,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
      })) {
        setSelectedRunId(context.previousSelectedRunId);
      }
      if (homeUiStateManager.getSnapshot().renameDialogRevision === context.optimisticRenameDialogRevision) {
        setRenamingRunId(context.previousRenamingRunId);
        setRenameValue(context.previousRenameValue);
        setRenameSource(context.previousRenameSource);
      }
    },
  });

  const archiveRun = useMutation({
    onMutate: (variables: { runId: string }) => {
      const snap = homeUiStateManager.getSnapshot();
      const previousState = state;
      const previousSelectedRunId = selectedRunId;
      const previousRenamingRunId = renamingRunId;
      const previousRenameValue = snap.renameValue;
      const previousRenameSource = snap.renameSource;
      const previousPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.get(variables.runId);
      const hadPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.has(variables.runId);

      pendingDeletedRunIdsRef.current.add(variables.runId);
      pendingCreatedConversationSnapshotsRef.current.delete(variables.runId);
      setState((current: typeof state) => removeRunFromHomeState(current, variables.runId));

      if (selectedRunId === variables.runId) setSelectedRunId(null);
      if (renamingRunId === variables.runId) {
        setRenamingRunId(null);
        setRenameValue("");
        setRenameSource(null);
      }


      const optimisticRenameDialogRevision = homeUiStateManager.getSnapshot().renameDialogRevision;

      return {
        previousState,
        previousSelectedRunId,
        previousRenamingRunId,
        previousRenameValue,
        previousRenameSource,
        previousPendingCreatedSnapshot,
        hadPendingCreatedSnapshot,
        optimisticRenameDialogRevision,
      };
    },
    mutationFn: async ({ runId }: { runId: string }) =>
      runtimeApis.runs.act({ runId, body: { action: "archive" } }),
    onSuccess: (_data, variables) => {
      setState((current: typeof state) => removeRunFromHomeState(current, variables.runId));
    },
    onError: (_error, variables, context) => {
      pendingDeletedRunIdsRef.current.delete(variables.runId);
      if (!context) return;
      if (context.hadPendingCreatedSnapshot && context.previousPendingCreatedSnapshot) {
        pendingCreatedConversationSnapshotsRef.current.set(variables.runId, context.previousPendingCreatedSnapshot);
      }
      setState((current) => restoreRunSlice(current, context.previousState, variables.runId));
      if (shouldRestoreSelectionAfterOptimisticRemovalError({
        removedRunId: variables.runId,
        selectedRunIdAtStart: context.previousSelectedRunId,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
      })) {
        setSelectedRunId(context.previousSelectedRunId);
      }
      if (homeUiStateManager.getSnapshot().renameDialogRevision === context.optimisticRenameDialogRevision) {
        setRenamingRunId(context.previousRenamingRunId);
        setRenameValue(context.previousRenameValue);
        setRenameSource(context.previousRenameSource);
      }
    },
  });

  const recoverRun = useMutation({
    mutationFn: async ({ runId, action, targetMessageId, content, gitWorkspaceLaunch, manualRecovery, launch }: {
      runId: string;
      action: "retry" | "resume" | "edit" | "fork";
      targetMessageId: string;
      content?: string;
      gitWorkspaceLaunch?: GitWorkspaceLaunchRequest;
      manualRecovery?: boolean;
      launch?: ComposerLaunchSelection;
    }) => runtimeApis.runs.act({
      runId,
      body: {
        action,
        targetMessageId,
        content,
        gitWorkspaceLaunch,
        manualRecovery,
        ...(launch ? buildLaunchPreferenceBody(launch) : {}),
      },
    }) as Promise<{ runId?: string }>,
    onMutate: async (variables) => {
      const previousState = state;
      let discardedMessageIds: string[] = [];
      if (variables.action === "edit") {
        const kept = new Set(applyRunRecoveryOptimisticUpdate(state as RecoverableConversationState, variables).messages.map((message) => message.id));
        discardedMessageIds = (state.messages || []).filter((message) => !kept.has(message.id)).map((message) => message.id);
        sentConversationMessagesManager.discard(discardedMessageIds);
      }
      if (variables.action !== "fork") {
        setState((current) => applyRunRecoveryOptimisticUpdate(
          current as RecoverableConversationState,
          variables,
        ) as typeof current);
      }

      return { previousState, discardedMessageIds };
    },
    onError: (_error, _variables, context) => {
      if (context) sentConversationMessagesManager.undoDiscard(context.discardedMessageIds);
      if (context?.previousState) setState(context.previousState);
    },
    onSuccess: (data, variables) => {
      if (shouldSelectRecoveredRunAfterSuccess({
        action: variables.action,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
        requestedRunId: variables.runId,
        recoveredRunId: data.runId,
      })) {
        setSelectedRunId(data.runId ?? null);
      }
    },
  });

  const resumeRunRecovery = useMutation({
    mutationFn: async ({ runId }: { runId: string }) =>
      runtimeApis.runs.resume({ runId }) as Promise<{
        ok: true;
        runId: string;
        recovery?: unknown;
      }>,
  });

  const runCommand = useMutation({
    // `launch` is resolved by the caller, before `onMutate` selects the new
    // conversation. Re-reading the composer here would read the selection this
    // mutation itself just reset.
    mutationFn: async (payload: {
      content: string;
      attachments: PendingChatAttachment[];
      projectPath: string | null;
      requestedRunId: string;
      launch: ComposerLaunchSelection;
      /** The content was spoken, not typed: whatever is in the composer stays a draft. */
      keepDraft?: boolean;
    }) => {
      const uploadedAttachments = await uploadPendingChatAttachments(
        payload.attachments,
        runtimeApis.files,
      );
      const workspaceState = payload.projectPath ? gitWorkspaceManager.getSnapshot() : null;
      const pendingWorkspaceLaunch = payload.projectPath
        ? workspaceState?.pendingLaunchByProject[payload.projectPath] ?? null
        : null;
      const selectedWorkspaceTarget = payload.projectPath && !pendingWorkspaceLaunch
        ? workspaceState?.selectedTargetsByProject[payload.projectPath] ?? null
        : null;
      return runtimeApis.conversations.create({
          command: payload.content,
          projectPath: payload.projectPath,
          requestedRunId: payload.requestedRunId,
          gitWorkspaceLaunch: pendingWorkspaceLaunch,
          gitWorkspaceTarget: selectedWorkspaceTarget,
          ...buildLaunchPreferenceBody(payload.launch),
          attachments: uploadedAttachments,
        }) as Promise<{ runId?: string } & CreatedConversationSnapshot>;
    },
    onMutate: (payload) => {
      const previous = homeUiStateManager.getSnapshot();
      const previousDraft = {
        command: previous.command,
        commandCursor: previous.commandCursor,
        mentionIndex: previous.mentionIndex,
        attachments: previous.attachments,
      };
      const requestedRunId = payload.requestedRunId;
      const previousPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.get(requestedRunId);
      const hadPendingCreatedSnapshot = pendingCreatedConversationSnapshotsRef.current.has(requestedRunId);
      const optimisticSnapshot = buildOptimisticCreatedConversationSnapshot({
        runId: requestedRunId,
        content: payload.content,
        projectPath: payload.projectPath,
        preferredWorkerType: payload.launch.workerType,
        preferredWorkerModel: payload.launch.model,
        preferredWorkerEffort: payload.launch.effort,
        preferredWorkerAccountId: payload.launch.accountId,
      });
      pendingCreatedConversationSnapshotsRef.current.set(requestedRunId, optimisticSnapshot);
      // Selecting the new run saves the outgoing draft. Clear the submitted
      // content first and keep its previews available for an upload retry.
      if (!payload.keepDraft) homeUiStateManager.setComposerDraft({ command: "", commandCursor: 0, mentionIndex: 0, attachments: [] });
      homeUiSetters.adoptSelectionForCreatedRun(requestedRunId);
      setSelectedRunId(requestedRunId);
      replaceBrowserConversationPath(requestedRunId, null);
      setState((current) => appendCreatedConversationSnapshot(current, optimisticSnapshot));
      return {
        projectPath: payload.projectPath,
        requestedRunId,
        previousPendingCreatedSnapshot,
        hadPendingCreatedSnapshot,
        previousSelectedRunId: previous.selectedRunId,
        previousDraftProjectPath: previous.draftProjectPath,
        previousDraft,
      };
    },
    onSuccess: (data, variables, context) => {
      if (context && !variables.keepDraft) {
        handOverAttachmentPreviews(context.previousDraft.attachments, data.message?.attachments);
      }
      if (variables.projectPath) {
        gitWorkspaceManager.consumePendingLaunch(variables.projectPath);
      }
      const createdRunId = data.runId ?? data.run?.id ?? variables.requestedRunId;
      const ownsSelection = ownsOptimisticRunSelection({
        requestedRunId: variables.requestedRunId,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
      });
      if (createdRunId) {
        if (data.run) {
          pendingCreatedConversationSnapshotsRef.current.set(createdRunId, {
            plan: data.plan,
            run: data.run,
            message: data.message,
          });
          setState((current) => appendCreatedConversationSnapshot(current, data));
        }
        if (ownsSelection) {
          setSelectedRunId(createdRunId);
          replaceBrowserConversationPath(createdRunId, null);
        }
      }
    },
    onError: (_error, variables, context) => {
      if (context) {
        if (context.hadPendingCreatedSnapshot && context.previousPendingCreatedSnapshot) {
          pendingCreatedConversationSnapshotsRef.current.set(context.requestedRunId, context.previousPendingCreatedSnapshot);
        } else {
          pendingCreatedConversationSnapshotsRef.current.delete(context.requestedRunId);
        }
        setState((current) => removeRunFromHomeState(current, context.requestedRunId));
      }
      const ownsSelection = context
        ? ownsOptimisticRunSelection({
          requestedRunId: context.requestedRunId,
          currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
        })
        : false;
      if (context && ownsSelection) {
        setSelectedRunId(context.previousSelectedRunId);
        replaceBrowserConversationPath(context.previousSelectedRunId, context.previousDraftProjectPath);
      }
      if (variables.keepDraft) return;
      const snapshot = homeUiStateManager.getSnapshot();
      if (context && ownsSelection && !snapshot.command.trim() && snapshot.attachments.length === 0) {
        homeUiStateManager.setComposerDraft(context.previousDraft);
      } else if (context) {
        homeUiStateManager.revokeAttachmentPreviews(context.previousDraft.attachments);
      }
    },
  });

  const sendConversationMessage = useMutation({
    // The user's bubble must exist continuously from the moment they hit
    // send: optimistic row now, swapped for the server's row on success,
    // removed (with the draft restored) on error. Appearing only on POST
    // success made the bubble pop in late and flicker.
    onMutate: (payload: {
      runId: string;
      content: string;
      clientMessageId: string;
      attachments: PendingChatAttachment[];
      busyAction?: BusyMessageAction;
      questionReply?: ElicitationReplyContext | null;
      launch: ComposerLaunchSelection;
    }) => {
      const snapshot = homeUiStateManager.getSnapshot();
      const attachments = payload.attachments.map(({ id, kind, name, mimeType, size, previewUrl }) => (
        { id, kind, name, mimeType, size, previewUrl }
      ));
      // `busyAction: "queue"` is always queued server-side and never delivered
      // as a message, so it goes straight to the queue. Rendering it as a sent
      // bubble first put it in the transcript for the round trip and then
      // moved it to the queue.
      // An answer to an open question is the exception: it is delivered now.
      const isQueuedSend = payload.busyAction === "queue" && !payload.questionReply;
      const optimisticMessage = isQueuedSend
        ? null
        : buildOptimisticSentConversationMessage({
          id: payload.clientMessageId,
          runId: payload.runId,
          content: payload.content,
          attachments,
        });
      if (optimisticMessage) {
        sentConversationMessagesManager.beginSend(optimisticMessage);
        setState((current) => appendSentConversationMessageSnapshot(current, optimisticMessage));
      } else {
        busyMessageQueueManager.beginQueueSend(buildOptimisticQueuedConversationMessage({
          id: payload.clientMessageId,
          runId: payload.runId,
          content: payload.content,
          attachments,
        }));
      }
      const ownsSideEffects = ownsConversationSideEffects({
        runId: payload.runId,
        currentSelectedRunId: snapshot.selectedRunId,
      });
      const composerCleared = ownsSideEffects && snapshot.command === payload.content;
      if (composerCleared) {
        setCommand("");
        // Not `clearAttachments`: the message on screen still draws these previews.
        setAttachments([]);
      }
      // A queued row lands in the composer drawer, not the transcript, so
      // there is nothing below to scroll to.
      if (ownsSideEffects && optimisticMessage) {
        scrollConversationToBottom();
      }
      return {
        commandAtStart: snapshot.command,
        attachmentsAtStart: snapshot.attachments,
        optimisticMessageId: optimisticMessage?.id ?? null,
        optimisticQueuedMessageId: isQueuedSend ? payload.clientMessageId : null,
        composerCleared,
      };
    },
    mutationFn: async (payload: {
      runId: string;
      content: string;
      clientMessageId: string;
      attachments: PendingChatAttachment[];
      busyAction?: BusyMessageAction;
      questionReply?: ElicitationReplyContext | null;
      launch: ComposerLaunchSelection;
    }) => {
      const uploadedAttachments = await uploadPendingChatAttachments(
        payload.attachments,
        runtimeApis.files,
      );
      return runtimeApis.conversations.sendTo({
        runId: payload.runId,
        body: {
          content: payload.content,
          // Adopted verbatim as the persisted row id, so the bubble keeps one
          // React key from optimistic render through worker stream delivery.
          clientMessageId: payload.clientMessageId,
          attachments: uploadedAttachments,
          busyAction: payload.busyAction,
          questionReply: payload.questionReply ?? undefined,
          ...buildLaunchPreferenceBody(payload.launch),
        },
      }) as Promise<{
        ok: true;
        message?: MessageRecord;
        queuedMessage?: NonNullable<EventStreamState["queuedMessages"]>[number];
      }>;
    },
    onSuccess: (data, variables, context) => {
      if (context?.composerCleared) handOverAttachmentPreviews(variables.attachments, data.message?.attachments);
      if (data.message && sentConversationMessagesManager.isDiscarded(data.message.id)) return;
      if (context?.optimisticMessageId) {
        sentConversationMessagesManager.settleSend(context.optimisticMessageId, data.message);
      }
      if (context?.optimisticQueuedMessageId) {
        busyMessageQueueManager.settleQueueSend(context.optimisticQueuedMessageId, data.queuedMessage);
      } else if (data.queuedMessage) {
        const rowAction = resolveQueuedMessageRowAfterSend(data);
        if (rowAction === "hide") {
          busyMessageQueueManager.hideQueuedMessage(data.queuedMessage.id);
        } else if (rowAction === "upsert") {
          busyMessageQueueManager.upsertQueuedMessage(data.queuedMessage);
        }
      }
      setState((current) => (
        context?.optimisticMessageId
          ? resolveOptimisticSentConversationMessage(current, context.optimisticMessageId, data.message)
          : appendSentConversationMessageSnapshot(current, data.message)
      ));
      const snapshot = homeUiStateManager.getSnapshot();
      const ownsSideEffects = ownsConversationSideEffects({
        runId: variables.runId,
        currentSelectedRunId: snapshot.selectedRunId,
      });
      if (ownsSideEffects && context && !context.composerCleared && shouldClearSubmittedComposer({
        submittedContent: variables.content,
        commandAtStart: context.commandAtStart,
        currentCommand: snapshot.command,
        attachmentsAtStart: context.attachmentsAtStart,
        currentAttachments: snapshot.attachments,
      })) {
        setCommand("");
        clearAttachments();
      }
      if (ownsSideEffects) {
        scrollConversationToBottom();
      }
    },
    onError: (_error, variables, context) => {
      if (!context) {
        return;
      }
      const queuedSendWasAcknowledged = Boolean(
        context.optimisticQueuedMessageId
        && !busyMessageQueueManager.getSnapshot().pendingQueuedMessageIds.has(context.optimisticQueuedMessageId),
      );
      const sentMessageWasAcknowledged = Boolean(
        context.optimisticMessageId
        && sentConversationMessagesManager.resolveFailedSend(context.optimisticMessageId),
      );
      const sendWasAcknowledged = queuedSendWasAcknowledged || sentMessageWasAcknowledged;
      if (context.optimisticQueuedMessageId && !queuedSendWasAcknowledged) {
        busyMessageQueueManager.failQueueSend(context.optimisticQueuedMessageId);
      }
      if (context.optimisticMessageId && !sentMessageWasAcknowledged) {
        setState((current) => resolveOptimisticSentConversationMessage(current, context.optimisticMessageId!, null));
      }
      // Restore the draft we cleared optimistically, unless the user has
      // already typed or attached something new.
      const snapshot = homeUiStateManager.getSnapshot();
      if (
        !sendWasAcknowledged
        && context.composerCleared
        && ownsConversationSideEffects({
          runId: variables.runId,
          currentSelectedRunId: snapshot.selectedRunId,
        })
        && !snapshot.command.trim()
        && snapshot.attachments.length === 0
      ) {
        setCommand(context.commandAtStart);
        setAttachments(context.attachmentsAtStart);
      } else if (!sendWasAcknowledged && context.composerCleared) {
        homeUiStateManager.revokeAttachmentPreviews(context.attachmentsAtStart);
      }
    },
  });

  const { cancelQueuedMessage, editQueuedMessage, sendQueuedMessageNow, interruptQueuedMessage } = useQueuedMessageMutations({
    setState,
    scrollConversationToBottom,
  });

  const autoCommitChat = useMutation({
    mutationFn: async ({ runId, action }: { runId: string; action: ManualCommitAction }) =>
      runtimeApis.conversations.sendTo({
        runId,
        body: { content: getManualCommitPrompt(action) },
      }) as Promise<{ ok: true; message?: MessageRecord }>,
    onSuccess: (data, variables) => {
      if (data.message) {
        sentConversationMessagesManager.trackDeliveredMessage(data.message);
      }
      setState((current) => appendSentConversationMessageSnapshot(current, data.message));
      if (ownsConversationSideEffects({
        runId: variables.runId,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
      })) {
        scrollConversationToBottom();
      }
    },
  });

  const runPresetCommand = useMutation({
    onMutate: () => ({
      selectedRunIdAtStart: homeUiStateManager.getSnapshot().selectedRunId,
      commandAtStart: homeUiStateManager.getSnapshot().command,
      attachmentsAtStart: homeUiStateManager.getSnapshot().attachments,
    }),
    // The server resolves the preset's prompt and worker from saved settings,
    // so the run never follows the composer's current CLI/model choice.
    mutationFn: async (payload: { projectPath: string; presetCommandId: string }) => {
      return runtimeApis.conversations.create({
          mode: "commit",
          presetCommandId: payload.presetCommandId,
          projectPath: payload.projectPath,
        }) as Promise<{ runId?: string } & CreatedConversationSnapshot>;
    },
    onSuccess: (data, _variables, context) => {
      const ownsSelection = shouldSelectProjectMutationResult({
        selectedRunIdAtStart: context?.selectedRunIdAtStart ?? null,
        currentSelectedRunId: homeUiStateManager.getSnapshot().selectedRunId,
        resultRunId: data.runId,
      });
      const snapshot = homeUiStateManager.getSnapshot();
      const composerStillOwned = ownsSelection
        && snapshot.command === context?.commandAtStart
        && snapshot.attachments === context?.attachmentsAtStart;
      if (composerStillOwned) {
        setCommand("");
        clearAttachments();
      }
      if (ownsSelection) {
        setMobileNavOpen(false);
      }
      if (data.runId) {
        if (data.run) {
          pendingCreatedConversationSnapshotsRef.current.set(data.runId, {
            plan: data.plan,
            run: data.run,
            message: data.message,
          });
          setState((current) => appendCreatedConversationSnapshot(current, data));
        }
        if (ownsSelection) {
          setSelectedRunId(data.runId);
          replaceBrowserConversationPath(data.runId, null);
        }
      }
    },
  });

  const stopConversation = useMutation({
    onMutate: ({ runId }: { runId: string }) => {
      const previousState = state;
      setState((current) => applyStopConversationOptimisticUpdate(current, runId));
      return { previousState };
    },
    mutationFn: async ({ runId }: { runId: string }) =>
      runtimeApis.runs.act({
        runId,
        body: { action: "stop_conversation" },
      }) as Promise<{ ok: true }>,
    onError: (_error, _variables, context) => {
      if (context?.previousState) setState(context.previousState);
    },
  });

  const stopWorker = useMutation({
    onMutate: ({ runId, workerId }: { runId: string; workerId: string }) => {
      const previousState = state;
      setState((current) => applyStopWorkerOptimisticUpdate(current, runId, workerId));
      return { previousState };
    },
    mutationFn: async ({ runId, workerId }: { runId: string; workerId: string }) =>
      runtimeApis.runs.act({
        runId,
        body: { action: "stop_worker", workerId },
      }) as Promise<{ ok: true }>,
    onError: (_error, _variables, context) => {
      if (context?.previousState) setState(context.previousState);
    },
  });

  const stopWorkerTerminalProcess = useMutation({
    mutationFn: async ({ runId, workerId, terminalProcess }: {
      runId: string;
      workerId: string;
      terminalProcess: WorkerTerminalProcess;
    }) => runtimeApis.runs.act({
      runId,
      body: {
        action: "stop_worker_terminal",
        workerId,
        terminalProcessId: terminalProcess.id,
        processId: terminalProcess.processId,
      },
    }) as Promise<{ ok: true }>,
  });

  const respondElicitation = useMutation({
    onMutate: (variables: {
      workerId: string;
      requestId: number;
      action: "accept" | "decline" | "cancel";
      content?: Record<string, string | number | boolean | string[]>;
    }) => {
      const previousState = state;
      setState((current) => applyElicitationOptimisticUpdate(current, variables.workerId, variables.requestId));
      return { previousState };
    },
    mutationFn: async ({ workerId, requestId, action, content }) =>
      runtimeApis.workers.answerElicitation({
        workerId,
        body: action === "accept"
          ? { requestId, action, content: content ?? {} }
          : { requestId, action },
      }) as Promise<{ ok: true }>,
    onError: (error, variables, context) => {
      // The worker moved on before the answer landed. Nothing failed and there
      // is nothing for the user to do — the optimistic update already cleared
      // the prompt — so this is not surfaced at all.
      if (isAlreadyResolvedHumanInputError(error)) {
        return;
      }
      if (context?.previousState) {
        setState(context.previousState);
      }
      setRuntimeErrors((current) => mergeAppErrors(current, [
        buildInlineError(error, {
          source: "Agent runtime",
          action: "Respond to worker question",
          runId: runIdForWorker(variables.workerId),
        }),
      ]));
    },
  });

  const respondPermission = useMutation({
    onMutate: (variables: {
      workerId: string;
      requestId: number;
      decision: "approve" | "deny";
      optionId?: string;
    }) => {
      const previousState = state;
      setState((current) => applyPermissionOptimisticUpdate(current, variables.workerId, variables.requestId));
      return { previousState };
    },
    mutationFn: async ({ workerId, requestId, decision, optionId }) =>
      runtimeApis.workers.answerPermission({
        workerId,
        body: optionId
          ? { requestId, decision, optionId }
          : { requestId, decision },
      }) as Promise<{ ok: true }>,
    onError: (error, variables, context) => {
      const alreadyResolved = isAlreadyResolvedHumanInputError(error);
      if (!alreadyResolved && context?.previousState) {
        setState(context.previousState);
      }
      const runId = runIdForWorker(variables.workerId);
      const descriptor = buildInlineError(error, {
        source: "Agent runtime",
        action: "Respond to permission request",
        runId,
      });
      setRuntimeErrors((current) => mergeAppErrors(current, [
        alreadyResolved
          ? {
              ...descriptor,
              source: "Agent runtime",
              action: "Respond to permission request",
              message: "This permission request is no longer open — the worker stopped waiting for a decision.",
              suggestion: "The tool call it was guarding did not run. Ask the worker to retry it if you still want it.",
              runId,
            }
          : descriptor,
      ]));
    },
  });

  const handleLoadWorkerHistory = async (workerId: string) => {
    const normalizedWorkerId = workerId.trim();
    if (!normalizedWorkerId || loadingWorkerHistoryIdsRef.current.has(normalizedWorkerId)) {
      return;
    }

    loadingWorkerHistoryIdsRef.current.add(normalizedWorkerId);
    try {
      const agent = await runtimeApis.workers.get({
        workerId: normalizedWorkerId,
        history: "full",
      }) as AgentSnapshot;

      setState((current: typeof state) => {
        const agentsByName = new Map(
          (current.agents || []).map((candidate: AgentSnapshot) => [candidate.name, candidate]),
        );
        agentsByName.set(agent.name, mergeLoadedWorkerHistoryAgent(agentsByName.get(agent.name), agent));
        return { ...current, agents: Array.from(agentsByName.values()) };
      });
    } catch (error) {
      setRuntimeErrors((current) => mergeAppErrors(current, [
        buildInlineError(error, {
          source: "Agent runtime",
          action: "Load worker history",
          suggestion: "The live stream can continue, but older worker output could not be hydrated. Try again after the agent runtime responds.",
          runId: runIdForWorker(normalizedWorkerId),
        }),
      ]));
    } finally {
      loadingWorkerHistoryIdsRef.current.delete(normalizedWorkerId);
    }
  };

  // Both entry points freeze the composer selection here, in the caller's
  // render, so the request carries the worker/model the user was looking at
  // when they hit send.
  const runCommandMutate = runCommand.mutate;
  const startConversation = useCallback((payload: {
    content: string;
    attachments: PendingChatAttachment[];
    projectPath: string | null;
    requestedRunId: string;
  }) => {
    runCommandMutate({ ...payload, launch: composerLaunchSelection });
  }, [composerLaunchSelection, runCommandMutate]);

  const runCommandMutateAsync = runCommand.mutateAsync;
  /** The spoken counterpart of `startConversation`. A failure shows up like any other failed send. */
  const startSpokenConversation = useCallback(({ content, projectPath, requestedRunId }: {
    content: string;
    projectPath: string | null;
    requestedRunId: string;
  }) => {
    // Another conversation may have been opened since; its choices aren't the ones to launch with.
    if (homeUiStateManager.getSnapshot().selectedRunId) setSelectedRunId(null);
    return runCommandMutateAsync({ content, attachments: [], projectPath, requestedRunId, keepDraft: true, launch: composerLaunchSelection })
      .then(() => true, () => false);
  }, [composerLaunchSelection, runCommandMutateAsync]);

  const sendConversationMessageMutate = sendConversationMessage.mutate;
  const sendMessageToConversation = useCallback((payload: {
    runId: string;
    content: string;
    clientMessageId: string;
    attachments: PendingChatAttachment[];
    busyAction?: BusyMessageAction;
    questionReply?: ElicitationReplyContext | null;
  }) => {
    sendConversationMessageMutate({ ...payload, launch: composerLaunchSelection });
  }, [composerLaunchSelection, sendConversationMessageMutate]);

  const recoverRunMutate = recoverRun.mutate;
  /** Rerun from a rewritten message, on the worker and model the composer shows now. */
  const sendEditedMessage = useCallback((
    payload: { runId: string; targetMessageId: string; content: string },
    options?: { onError?: () => void },
  ) => {
    recoverRunMutate({ ...payload, action: "edit", launch: composerLaunchSelection }, options);
  }, [composerLaunchSelection, recoverRunMutate]);

  return {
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
    stopWorkerTerminalProcess,
    respondElicitation,
    respondPermission,
    handleLoadWorkerHistory,
  };
}
