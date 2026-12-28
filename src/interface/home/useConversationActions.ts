"use client";

import type React from "react";
import { useCallback } from "react";
import { mergeAppErrors } from "@/lib/app-errors";
import type { ProjectFileReference } from "@/lib/project-file-links";
import {
  GIT_AUTO_COMMIT_MILESTONES_SETTING,
  GIT_PUSH_ON_COMMIT_SETTING,
  parseBooleanSetting,
  serializeBooleanSetting,
  type ManualCommitAction,
} from "@/lib/commit-workflow";
import { homeUiSetters, homeUiStateManager } from "./HomeUiStateManager";
import { settingsDraftManager } from "./SettingsDraftManager";
import { sideWindowManager } from "./SideWindowManager";
import { gitWorkspaceManager, type GitWorkspaceLaunchRequest } from "./GitWorkspaceManager";
import { shouldOpenMobileSideWindow } from "./side-window-viewport";
import type { MessageRecord, RunRecord, SidebarRun } from "./types";
import { buildInlineError, parseProjectList, reorderExplicitProjectPaths, type ProjectDropPlacement } from "./utils";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import { retryTransportFailures } from "@/runtime-api/request";

type MutationsRef = {
  renameRun: { mutate: (vars: { runId: string; title: string }) => void; reset: () => void };
  moveRunToProject: { mutate: (vars: { runId: string; projectPath: string }) => void };
  deleteRun: { mutate: (vars: { runId: string }) => void };
  archiveRun: { mutate: (vars: { runId: string }) => void };
  recoverRun: {
    mutate: (vars: { runId: string; action: "retry" | "resume" | "edit" | "fork"; targetMessageId: string; content?: string; gitWorkspaceLaunch?: GitWorkspaceLaunchRequest; manualRecovery?: boolean }, opts?: { onError?: (err: unknown) => void }) => void;
    isPending: boolean;
  };
  sendEditedMessage: (vars: { runId: string; targetMessageId: string; content: string }, opts?: { onError?: () => void }) => void;
  resumeRunRecovery: { mutate: (vars: { runId: string }) => void };
  autoCommitChat: { mutate: (vars: { runId: string; action: ManualCommitAction }) => void; isPending: boolean };
  runPresetCommand: { mutate: (vars: { projectPath: string; presetCommandId: string }) => void; isPending: boolean };
  commitWorkflowSettings: { mutate: (vars: { key: string; value: string }) => void; error: Error | null };
  cancelQueuedMessage: { mutate: (vars: { runId: string; messageId: string }) => void };
};

export interface UseConversationActionsParams {
  mutations: MutationsRef;
  selectedRunId: string | null;
  currentProjectScope: string | null;
  explicitProjects: string[];
  runs: RunRecord[];
  latestUserCheckpoint: MessageRecord | null;
  renamingRunId?: string | null;
  apiKeys: Record<string, string>;
  commandInputRef: React.RefObject<HTMLTextAreaElement | null>;
}

export function useConversationActions({
  mutations,
  selectedRunId,
  currentProjectScope,
  explicitProjects,
  runs,
  latestUserCheckpoint,
  apiKeys,
  commandInputRef,
}: UseConversationActionsParams) {
  const runtimeApis = useRuntimeAPIs();
  const {
    setSelectedRunId,
    setDraftProjectPath,
    setCommand,
    setCommandCursor,
    clearAttachments,
    setMobileNavOpen,
    setRenamingRunId,
    setRenameValue,
    setRenameSource,
    setMovingRunId,
    setMoveRunProjectPath,
    setExpandedDirectMessageIds,
    setProjectExpanded,
    revealMoreProjectSessions,
    setRightSidebarOpen,
    setMobileWorkersOpen,
    setApiKeys,
    setRuntimeErrors,
    setDeletingRun,
  } = homeUiSetters;

  const autoCommitMilestonesEnabled = parseBooleanSetting(apiKeys[GIT_AUTO_COMMIT_MILESTONES_SETTING], false);
  const pushOnCommitEnabled = parseBooleanSetting(apiKeys[GIT_PUSH_ON_COMMIT_SETTING], false);

  // `selectRun(null)` swaps in the unsent new-conversation draft. Clearing the
  // composer afterwards would wipe the one thing the user cannot get back.
  const handleStartNewPlan = () => {
    setSelectedRunId(null);
    setDraftProjectPath(currentProjectScope);
    setMobileNavOpen(false);
  };

  // Save only the project list: posting every setting back would also restore
  // stale copies of settings changed elsewhere.
  const saveProjects = (update: (projects: string[]) => string[]) => {
    const previous = homeUiStateManager.getSnapshot().apiKeys.PROJECTS ?? "[]";
    const currentProjects = parseProjectList(previous);
    const nextProjects = update(currentProjects);
    if (nextProjects === currentProjects) return;

    const PROJECTS = JSON.stringify(nextProjects);
    setApiKeys((current) => ({ ...current, PROJECTS }));
    // The draft holds the edit too, so a settings refresh already in flight
    // cannot put the old list back.
    settingsDraftManager.setField("PROJECTS", PROJECTS);
    const latestEdit = () => settingsDraftManager.getSnapshot().fieldRevisions.PROJECTS;
    const edit = latestEdit();
    // Switching servers clears the revision. That is not a newer edit, so this
    // save still goes through to the server it was made on.
    const isSuperseded = () => latestEdit() !== undefined && latestEdit() !== edit;
    // Each save carries the whole list, so repeating one is harmless.
    retryTransportFailures(() => runtimeApis.settings.save({ PROJECTS }), () => !isSuperseded()).then(() => {
      if (latestEdit() === edit) settingsDraftManager.markFieldsSaved({ PROJECTS });
    }, (error: unknown) => {
      // The newer save has the full list and reports its own outcome.
      if (isSuperseded()) return;
      if (latestEdit() === edit) {
        // `previous` may itself be an edit that never reached the server.
        const { baseline, hydrated } = settingsDraftManager.getSnapshot();
        const saved = hydrated ? baseline.PROJECTS ?? "[]" : previous;
        settingsDraftManager.setField("PROJECTS", saved);
        setApiKeys((current) => ({ ...current, PROJECTS: saved }));
      }
      setRuntimeErrors((current) => mergeAppErrors(current, [
        buildInlineError(error, { source: "Settings", action: "Save project list" }),
      ]));
    });
  };

  const handleAddProject = (newPath: string) => {
    saveProjects((projects) => projects.includes(newPath) ? projects : [...projects, newPath]);
  };

  const handleRemoveProject = (pathToRemove: string) => {
    saveProjects((projects) => projects.filter((project) => project !== pathToRemove));
  };

  const handleReorderProjects = (
    draggedPath: string,
    targetPath: string,
    placement: ProjectDropPlacement,
  ) => {
    saveProjects((projects) => reorderExplicitProjectPaths(projects, {
      draggedPath,
      targetPath,
      placement,
    }));
  };

  const updateCommitWorkflowSetting = (key: string, value: boolean) => {
    mutations.commitWorkflowSettings.mutate({ key, value: serializeBooleanSetting(value) });
  };

  const handleManualCommitChat = (action: ManualCommitAction = pushOnCommitEnabled ? "commit-push" : "commit") => {
    if (!selectedRunId) return;
    mutations.autoCommitChat.mutate({ runId: selectedRunId, action });
  };

  const handleRunPresetCommand = (projectPath: string, presetCommandId: string) => {
    mutations.runPresetCommand.mutate({ projectPath, presetCommandId });
  };

  const beginConversationInProject = (projectPath: string) => {
    setSelectedRunId(null);
    setDraftProjectPath(projectPath);
    setMobileNavOpen(false);
    const { commandCursor } = homeUiStateManager.getSnapshot();
    requestAnimationFrame(() => {
      commandInputRef.current?.focus();
      commandInputRef.current?.setSelectionRange(commandCursor, commandCursor);
    });
  };

  const handleSelectRun = (runId: string) => {
    setSelectedRunId(runId);
    setDraftProjectPath(null);
    setMobileNavOpen(false);
  };

  const handleStartRenamingRun = (run: SidebarRun) => {
    mutations.renameRun.reset();
    setRenamingRunId(run.id);
    setRenameValue(run.title);
    setRenameSource("sidebar");
  };

  const handleStartTopBarRenamingRun = (run: SidebarRun) => {
    mutations.renameRun.reset();
    setRenamingRunId(run.id);
    setRenameValue(run.title);
    setRenameSource("topbar");
  };

  const handleCancelRenamingRun = () => {
    mutations.renameRun.reset();
    setRenamingRunId(null);
    setRenameValue("");
    setRenameSource(null);
  };

  const handleCommitRenamingRun = (runId: string, currentRenameValue: string, state: { runs?: RunRecord[] }) => {
    const nextTitle = currentRenameValue.trim().replace(/\s+/g, " ");
    const existingRun = (state.runs || []).find((run: RunRecord) => run.id === runId);
    if (!nextTitle || nextTitle === (existingRun?.title || "New conversation")) {
      handleCancelRenamingRun();
      return;
    }

    mutations.renameRun.mutate({ runId, title: nextTitle });
  };

  const handleStartMovingRun = (run: SidebarRun) => {
    setMovingRunId(run.id);
    setMoveRunProjectPath("");
  };

  const handleCancelMovingRun = () => {
    setMovingRunId(null);
    setMoveRunProjectPath("");
  };

  const handleConfirmMoveRunToProject = () => {
    const snap = homeUiStateManager.getSnapshot();
    const runId = snap.movingRunId;
    const projectPath = snap.moveRunProjectPath.trim();
    if (!runId || !projectPath || !explicitProjects.includes(projectPath)) {
      return;
    }
    const existingRun = runs.find((run: RunRecord) => run.id === runId);
    if (existingRun?.projectPath === projectPath) {
      handleCancelMovingRun();
      return;
    }
    mutations.moveRunToProject.mutate({ runId, projectPath });
  };

  const handleDeleteRun = (run: SidebarRun) => {
    setDeletingRun(run);
  };

  const handleCancelDeleteRun = () => {
    setDeletingRun(null);
  };

  const handleConfirmDeleteRun = () => {
    const snap = homeUiStateManager.getSnapshot();
    const run = snap.deletingRun;
    if (!run) return;

    mutations.deleteRun.mutate({ runId: run.id });
    setDeletingRun(null);
  };

  const handleArchiveRun = (run: SidebarRun) => {
    mutations.archiveRun.mutate({ runId: run.id });
  };

  const handleRetryMessage = (messageId: string) => {
    if (!selectedRunId) return;
    // A retry can discard the very message being rewritten.
    homeUiStateManager.endMessageEdit(selectedRunId);
    mutations.recoverRun.mutate({ runId: selectedRunId, action: "retry", targetMessageId: messageId, manualRecovery: true });
  };

  const handleResumeRunRecovery = () => {
    if (!selectedRunId) return;
    mutations.resumeRunRecovery.mutate({ runId: selectedRunId });
  };

  const focusComposerAtEnd = () => {
    const input = commandInputRef.current;
    // Synchronous, or a phone will not raise its keyboard for the tap.
    input?.focus();
    requestAnimationFrame(() => input?.setSelectionRange(input.value.length, input.value.length));
  };

  const handleStartEditingMessage = (message: Pick<MessageRecord, "id" | "content">) => {
    if (!selectedRunId) return;
    homeUiStateManager.beginMessageEdit({ runId: selectedRunId, messageId: message.id, content: message.content });
    focusComposerAtEnd();
  };

  const handleCancelEditingMessage = () => {
    if (!selectedRunId) return;
    homeUiStateManager.endMessageEdit(selectedRunId);
    focusComposerAtEnd();
  };

  const handleSendEditedMessage = (nextContent: string) => {
    const content = nextContent.trim();
    if (!selectedRunId || !content) return;
    const edit = homeUiStateManager.endMessageEdit(selectedRunId);
    if (!edit) return;
    mutations.sendEditedMessage(
      { runId: selectedRunId, targetMessageId: edit.messageId, content },
      { onError: () => homeUiStateManager.reopenMessageEdit(selectedRunId, edit, content) },
    );
  };

  const handleForkMessage = (message: Pick<MessageRecord, "id" | "content">) => {
    if (!selectedRunId) return;
    mutations.recoverRun.mutate({ runId: selectedRunId, action: "fork", targetMessageId: message.id });
  };

  const handleForkMessageIntoWorktree = (message: Pick<MessageRecord, "id" | "content">) => {
    if (!selectedRunId) return;
    const selectedRun = runs.find((run) => run.id === selectedRunId);
    const projectPath = selectedRun?.projectPath || currentProjectScope;
    if (!projectPath) return;
    gitWorkspaceManager.requestForkMessageWorktree(projectPath, selectedRunId, message.id);
  };

  const handleForkSessionIntoWorktree = () => {
    if (!selectedRunId || !latestUserCheckpoint) return;
    const selectedRun = runs.find((run) => run.id === selectedRunId);
    const projectPath = selectedRun?.projectPath || currentProjectScope;
    if (!projectPath) return;
    gitWorkspaceManager.requestForkSessionWorktree(projectPath, selectedRunId);
  };

  const handleForkSession = () => {
    if (!selectedRunId || !latestUserCheckpoint) return;
    mutations.recoverRun.mutate({
      runId: selectedRunId,
      action: "fork",
      targetMessageId: "",
    });
  };

  const handleConfirmForkMessageIntoWorktree = (request: GitWorkspaceLaunchRequest & {
    runId: string;
    targetMessageId: string;
  }) => {
    mutations.recoverRun.mutate({
      runId: request.runId,
      action: "fork",
      targetMessageId: request.targetMessageId,
      gitWorkspaceLaunch: request,
    });
    gitWorkspaceManager.setKey("activeDialog", null);
  };

  const handleEditQueuedMessage = (message: { id: string; runId: string; content: string }) => {
    const nextCommand = message.content;
    setCommand(nextCommand);
    setCommandCursor(nextCommand.length);
    clearAttachments();
    mutations.cancelQueuedMessage.mutate({ runId: message.runId, messageId: message.id });
    requestAnimationFrame(() => {
      commandInputRef.current?.focus();
      commandInputRef.current?.setSelectionRange(nextCommand.length, nextCommand.length);
    });
  };

  const handleOpenProjectFile = useCallback((filePathOrReference: string | ProjectFileReference) => {
    const file = typeof filePathOrReference === "string"
      ? currentProjectScope
        ? { root: currentProjectScope, relativePath: filePathOrReference }
        : null
      : filePathOrReference;

    if (!file?.root || !file.relativePath) return;

    const browserRoot = sideWindowManager.getSnapshot().layout.projectRoot;
    if (browserRoot && browserRoot !== file.root) sideWindowManager.closeWorkspace();
    if (!sideWindowManager.openFile(file)) return;
    if (shouldOpenMobileSideWindow()) {
      setMobileWorkersOpen(true);
      return;
    }

    setRightSidebarOpen(true);
  }, [currentProjectScope, setMobileWorkersOpen, setRightSidebarOpen]);

  const handleProjectOpenChange = (projectPath: string, open: boolean) => {
    homeUiStateManager.resetProjectSessionDisplayLimit(projectPath);
    setProjectExpanded(projectPath, open);
  };

  const handleShowMoreProjectSessions = (projectPath: string) => {
    revealMoreProjectSessions(projectPath);
  };

  const toggleDirectMessageExpansion = (messageId: string) => {
    setExpandedDirectMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  };

  return {
    autoCommitMilestonesEnabled,
    pushOnCommitEnabled,
    handleStartNewPlan,
    handleAddProject,
    handleRemoveProject,
    handleReorderProjects,
    updateCommitWorkflowSetting,
    handleManualCommitChat,
    handleRunPresetCommand,
    beginConversationInProject,
    handleSelectRun,
    handleStartRenamingRun,
    handleStartTopBarRenamingRun,
    handleCancelRenamingRun,
    handleCommitRenamingRun,
    handleStartMovingRun,
    handleCancelMovingRun,
    handleConfirmMoveRunToProject,
    handleDeleteRun,
    handleCancelDeleteRun,
    handleConfirmDeleteRun,
    handleArchiveRun,
    handleRetryMessage,
    handleResumeRunRecovery,
    handleStartEditingMessage,
    handleCancelEditingMessage,
    handleSendEditedMessage,
    handleForkMessage,
    handleForkMessageIntoWorktree,
    handleForkSessionIntoWorktree,
    handleForkSession,
    handleConfirmForkMessageIntoWorktree,
    handleEditQueuedMessage,
    handleOpenProjectFile,
    handleProjectOpenChange,
    handleShowMoreProjectSessions,
    toggleDirectMessageExpansion,
  };
}
