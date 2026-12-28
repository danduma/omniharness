"use client";

import type React from "react";
import { memo, useEffect, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ConversationComposer } from "@/components/home/ConversationComposer";
import type { PendingChatAttachment } from "@/lib/chat-attachments";
import type { ProjectFileReference } from "@/lib/project-file-links";
import { getActiveMentionQuery, replaceActiveMention } from "@/lib/mentions";
import { shallowEqualRecord, useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import {
  isManualStopCommand,
  resolveBusyComposerBehavior,
  resolveBusyMessageActionForSubmitAction,
  type BusyMessageAction,
} from "./busy-message-behavior";
import { voiceManager } from "@/interface/voice/VoiceManager";
import { homeUiSetters, homeUiStateManager, type HomeUiState, type MessageEdit } from "./HomeUiStateManager";
import type {
  ComposerWorkerOption,
  ProjectFilesResponse,
  QueuedConversationMessageRecord,
  WorkerModelOption,
} from "./types";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import type { PlanSurfaceOwner } from "@/shared/acp-plan";
import { parseGoalComposerCommand, type GoalSnapshot } from "@/shared/goal-plan";
import { goalPlanManager } from "./GoalPlanManager";
import { promptSuggestionManager } from "./PromptSuggestionManager";
import type { PromptSuggestion } from "@/shared/prompt-suggestion";

type ComposerDraftState = Pick<HomeUiState, "command" | "commandCursor" | "mentionIndex" | "attachments"> & { messageEdit: MessageEdit | null };

function createGoalId() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `goal-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function selectComposerDraftState(s: HomeUiState): ComposerDraftState {
  return {
    command: s.command,
    commandCursor: s.commandCursor,
    mentionIndex: s.mentionIndex,
    attachments: s.attachments,
    messageEdit: s.selectedRunId ? s.messageEditsByRun[s.selectedRunId] ?? null : null,
  };
}

export interface ComposerContainerProps {
  className: string;
  commandInputRef: React.RefObject<HTMLTextAreaElement | null>;
  selectedRunId: string | null;
  currentProjectScope: string | null;
  projectFiles: string[];
  projectFilesIsFetched: boolean;
  onOpenProjectFile: (f: string | ProjectFileReference) => void;
  themeMode: "day" | "night";
  shouldLockDirectWorker: boolean;
  lockedDirectWorkerLabel: string;
  selectedCliAgent: ComposerWorkerOption;
  setSelectedCliAgent: (value: ComposerWorkerOption) => void;
  composerWorkerOptions: Array<{ value: ComposerWorkerOption; label: string }>;
  selectedWorkerAccountId: string;
  setSelectedWorkerAccountId: (value: string) => void;
  composerAccountOptions: Array<{ value: string; label: string }>;
  selectedModel: string;
  setSelectedModel: (value: string) => void;
  activeWorkerModelOptions: WorkerModelOption[];
  selectedEffort: string;
  setSelectedEffort: (value: string) => void;
  permissionModeWorkerType: string | null;
  selectedPermissionMode: string;
  setSelectedPermissionMode: (value: string) => void;
  isComposerSendBusy: boolean;
  isComposerSubmitBlocked: boolean;
  isStopConversationPending: boolean;
  isConversationStoppable: boolean;
  hasBusyConversation: boolean;
  busyMessageAction: BusyMessageAction;
  queuedMessages: QueuedConversationMessageRecord[];
  promptSuggestion: PromptSuggestion | null;
  cancellingQueuedMessageIds: Set<string>;
  interruptingQueuedMessageIds: Set<string>;
  onEditQueuedMessage: (message: QueuedConversationMessageRecord) => void;
  onInterruptQueuedMessage: (messageId: string) => void;
  onCancelQueuedMessage: (messageId: string) => void;
  onInterruptConversation: (draft: { content: string; attachments: PendingChatAttachment[] } | null) => void;
  onSendConversationMessage: (content: string, attachments: PendingChatAttachment[], busyAction?: BusyMessageAction) => void;
  onSendEditedMessage: (content: string) => void;
  onCancelMessageEdit: () => void;
  onRunCommand: (content: string, attachments: PendingChatAttachment[]) => void;
  onStopConversation: () => void;
  planSurfaceOwner: PlanSurfaceOwner;
  goal: GoalSnapshot | null;
  onGoalSnapshot: (snapshot: GoalSnapshot, eventKey: string | null) => void;
}

// Isolates high-churn draft subscriptions so keystrokes don't re-render HomeApp
function ComposerContainerInner({
  className,
  commandInputRef,
  selectedRunId,
  currentProjectScope,
  projectFiles,
  projectFilesIsFetched,
  onOpenProjectFile,
  themeMode,
  shouldLockDirectWorker,
  lockedDirectWorkerLabel,
  selectedCliAgent,
  setSelectedCliAgent,
  composerWorkerOptions,
  selectedWorkerAccountId,
  setSelectedWorkerAccountId,
  composerAccountOptions,
  selectedModel,
  setSelectedModel,
  activeWorkerModelOptions,
  selectedEffort,
  setSelectedEffort,
  permissionModeWorkerType,
  selectedPermissionMode,
  setSelectedPermissionMode,
  isComposerSendBusy,
  isComposerSubmitBlocked,
  isStopConversationPending,
  isConversationStoppable,
  hasBusyConversation,
  busyMessageAction,
  queuedMessages,
  promptSuggestion,
  cancellingQueuedMessageIds,
  interruptingQueuedMessageIds,
  onEditQueuedMessage,
  onInterruptQueuedMessage,
  onCancelQueuedMessage,
  onInterruptConversation,
  onSendConversationMessage,
  onSendEditedMessage,
  onCancelMessageEdit,
  onRunCommand,
  onStopConversation,
  planSurfaceOwner,
  goal,
  onGoalSnapshot,
}: ComposerContainerProps) {
  const runtimeApis = useRuntimeAPIs();
  const { setCommandCursor, setMentionIndex, setComposerDraft, addAttachmentFiles, addPastedImages, removeAttachment } = homeUiSetters;

  const { command, commandCursor, mentionIndex, attachments, messageEdit } = useManagerSelector(
    homeUiStateManager,
    selectComposerDraftState,
    shallowEqualRecord,
  );

  const { dismissedIds } = useManagerSnapshot(promptSuggestionManager);
  const visibleSuggestion = promptSuggestion
    && !messageEdit
    && !command
    && attachments.length === 0
    && !dismissedIds.has(promptSuggestion.id)
    ? promptSuggestion
    : null;

  const activeMention = getActiveMentionQuery(command, commandCursor);
  const projectFilesQuery = useQuery<ProjectFilesResponse>({
    queryKey: ["project-files", currentProjectScope],
    queryFn: () => runtimeApis.files.list({
      root: currentProjectScope || "",
    }) as Promise<ProjectFilesResponse>,
    enabled: Boolean(activeMention && currentProjectScope),
    staleTime: 60_000,
  });
  const availableProjectFiles = projectFilesQuery.data?.files ?? projectFiles;
  const projectFilesReady = projectFilesIsFetched || projectFilesQuery.isFetched;

  const filteredProjectFiles = useMemo(() => {
    if (!activeMention) return [];
    const needle = activeMention.query.toLowerCase();
    return availableProjectFiles
      .filter((f) => needle.length === 0 || f.toLowerCase().includes(needle))
      .slice(0, 12);
  }, [activeMention, availableProjectFiles]);

  const showMentionPicker = Boolean(
    activeMention && currentProjectScope && (filteredProjectFiles.length > 0 || projectFilesReady),
  );

  // Speech on its way counts as content, so that the button sends it rather than stops the agent.
  const isDictating = useManagerSelector(voiceManager, (state) => state.phase !== "idle");
  const composerBehavior = resolveBusyComposerBehavior({
    hasBusyConversation,
    isConversationStoppable,
    hasContent: isDictating || Boolean(command.trim() || attachments.length > 0),
    busyMessageAction,
    isEditingMessage: Boolean(messageEdit),
  });

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMention?.query, currentProjectScope, setMentionIndex]);

  const applyMention = (filePath: string) => {
    if (!activeMention) return;
    const nextValue = replaceActiveMention(command, activeMention, filePath);
    const nextCursor = activeMention.start + filePath.length + 2;
    setComposerDraft({ command: nextValue, commandCursor: nextCursor });
    requestAnimationFrame(() => {
      commandInputRef.current?.focus();
      commandInputRef.current?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  // It becomes an ordinary draft: nothing is sent until the user sends it.
  const applySuggestion = () => {
    if (!visibleSuggestion) return;
    const { text } = visibleSuggestion;
    setComposerDraft({ command: text, commandCursor: text.length });
    requestAnimationFrame(() => {
      commandInputRef.current?.focus();
      commandInputRef.current?.setSelectionRange(text.length, text.length);
    });
  };

  const executeGoalComposerCommand = (goalCommand: NonNullable<ReturnType<typeof parseGoalComposerCommand>>) => {
    if (!selectedRunId) return false;
    if (goalCommand.kind === "invalid_objective") {
      goalPlanManager.setActionError("invalid_objective");
      return true;
    }
    const createsNewGoal = !goal || goal.status === "cleared";
    const operation = goalPlanManager.beginOperation({
      runId: selectedRunId,
      goalId: createsNewGoal ? createGoalId() : goal.goalId,
      action: createsNewGoal ? "set" : "edit",
      baseRevision: goal?.revision ?? 0,
      objective: goalCommand.objective,
    });
    if (!operation) return true;
    const submittedCommand = command;
    void goalPlanManager.executeOperation({
      goalsApi: runtimeApis.goals,
      operation,
      onSnapshot: onGoalSnapshot,
    }).then((result) => {
      const currentUi = homeUiStateManager.getSnapshot();
      if (!result.ok || currentUi.selectedRunId !== selectedRunId || currentUi.command !== submittedCommand) return;
      homeUiSetters.setComposerDraft({ command: "", commandCursor: 0 });
      requestAnimationFrame(() => commandInputRef.current?.focus());
    });
    return true;
  };

  const openGoalPlanArtifact = (uri: string) => {
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === "file:") {
        onOpenProjectFile(decodeURIComponent(parsed.pathname));
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
      if (runtimeApis.native) {
        void runtimeApis.native.openExternal({ url: parsed.toString() });
        return;
      }
      window.open(parsed.toString(), "_blank", "noopener,noreferrer");
    } catch {
      // ACP URI payloads are validated before persistence. A malformed cached
      // value is ignored here rather than being treated as a project path.
    }
  };

  // Both the submit button and the Enter key send through here, so a `/goal`
  // typed into a conversation always reaches the goals API instead of the chat.
  const sendConversationMessageOrGoal = (content: string, busyAction?: BusyMessageAction) => {
    if (messageEdit) {
      onSendEditedMessage(content);
      return;
    }
    if (selectedRunId && attachments.length === 0) {
      const goalCommand = parseGoalComposerCommand(content);
      if (goalCommand && executeGoalComposerCommand(goalCommand)) return;
    }
    // Sending empties the box before the agent has withdrawn its suggestion.
    if (promptSuggestion) promptSuggestionManager.dismiss(promptSuggestion.id);
    onSendConversationMessage(content, attachments, busyAction);
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (composerBehavior.submitAction === "stop") { onStopConversation(); return; }
    if (!command.trim() && attachments.length === 0) return;
    if (selectedRunId && !messageEdit && attachments.length === 0 && isManualStopCommand(command)) {
      homeUiSetters.setComposerDraft({ command: "", commandCursor: 0 });
      onStopConversation();
      return;
    }
    if (selectedRunId) {
      sendConversationMessageOrGoal(command, resolveBusyMessageActionForSubmitAction(composerBehavior.submitAction));
      return;
    }
    onRunCommand(command, attachments);
  };

  return (
    <ConversationComposer
      className={className}
      command={command}
      setCommandCursor={setCommandCursor}
      setComposerDraft={setComposerDraft}
      commandInputRef={commandInputRef}
      handleSubmit={handleSubmit}
      selectedRunId={selectedRunId}
      showMentionPicker={showMentionPicker}
      currentProjectScope={currentProjectScope}
      workspaceProjectPath={currentProjectScope}
      filteredProjectFiles={filteredProjectFiles}
      mentionIndex={mentionIndex}
      setMentionIndex={setMentionIndex}
      applyMention={applyMention}
      onOpenProjectFile={onOpenProjectFile}
      themeMode={themeMode}
      attachments={attachments}
      handleRemoveAttachment={removeAttachment}
      onAddAttachmentFiles={addAttachmentFiles}
      onAddPastedImages={addPastedImages}
      shouldLockDirectWorker={shouldLockDirectWorker}
      lockedDirectWorkerLabel={lockedDirectWorkerLabel}
      selectedCliAgent={selectedCliAgent}
      setSelectedCliAgent={setSelectedCliAgent}
      composerWorkerOptions={composerWorkerOptions}
      selectedWorkerAccountId={selectedWorkerAccountId}
      setSelectedWorkerAccountId={setSelectedWorkerAccountId}
      composerAccountOptions={composerAccountOptions}
      selectedModel={selectedModel}
      setSelectedModel={setSelectedModel}
      activeWorkerModelOptions={activeWorkerModelOptions}
      selectedEffort={selectedEffort}
      setSelectedEffort={setSelectedEffort}
      permissionModeWorkerType={permissionModeWorkerType}
      selectedPermissionMode={selectedPermissionMode}
      setSelectedPermissionMode={setSelectedPermissionMode}
      isComposerSendBusy={isComposerSendBusy}
      isComposerSubmitBlocked={isComposerSubmitBlocked}
      isStopConversationPending={isStopConversationPending}
      isConversationStoppable={isConversationStoppable}
      composerBehavior={composerBehavior}
      busyMessageAction={busyMessageAction}
      queuedMessages={queuedMessages}
      suggestion={visibleSuggestion?.text ?? null}
      onUseSuggestion={applySuggestion}
      onDismissSuggestion={() => { if (visibleSuggestion) promptSuggestionManager.dismiss(visibleSuggestion.id); }}
      cancellingQueuedMessageIds={cancellingQueuedMessageIds}
      interruptingQueuedMessageIds={interruptingQueuedMessageIds}
      onEditQueuedMessage={onEditQueuedMessage}
      onInterruptQueuedMessage={onInterruptQueuedMessage}
      onCancelQueuedMessage={onCancelQueuedMessage}
      onInterruptComposer={() => {
        const hasDraft = Boolean(command.trim() || attachments.length > 0);
        onInterruptConversation(hasDraft ? { content: command, attachments } : null);
      }}
      onSendConversationMessage={sendConversationMessageOrGoal}
      editingMessageId={messageEdit?.messageId ?? null}
      onCancelMessageEdit={onCancelMessageEdit}
      onRunCommand={(content) => onRunCommand(content, attachments)}
      onStopConversation={onStopConversation}
      planSurfaceOwner={planSurfaceOwner}
      goal={goal}
      onGoalSnapshot={onGoalSnapshot}
      onOpenGoalPlanArtifact={openGoalPlanArtifact}
    />
  );
}

export const ComposerContainer = memo(ComposerContainerInner);
ComposerContainer.displayName = "ComposerContainer";
