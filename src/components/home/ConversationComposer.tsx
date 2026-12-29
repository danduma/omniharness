import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type React from "react";
import { ArrowUp, FileText, ListPlus, LoaderCircle, Navigation, Pencil, Plus, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { WorkerLaunchControls } from "@/components/composer/WorkerLaunchControls";
import { AgentUpdateNotice } from "@/components/agent-clis/AgentUpdateNotice";
import { MobileComposerSettings } from "@/components/composer/MobileComposerSettings";
import { QueuedMessageDrawer } from "./QueuedMessageDrawer";
import { WaitingAgentMessages } from "./WaitingAgentMessages";
import { BranchWorkspaceButton } from "./BranchWorkspaceButton";
import { attachmentImagePreviewManager } from "@/components/component-state-managers";
import { modelEffortOptions } from "@/interface/home/utils";
import { isManualStopCommand, resolveBusyMessageActionForSubmitAction, type BusyComposerBehavior, type BusyMessageAction } from "@/interface/home/busy-message-behavior";
import { getComposerSubmitShortcutLabel, isAppleComposerShortcutPlatform, shouldInterruptQueuedMessageKeyDown, shouldSubmitComposerKeyDown, shouldUseAlternateComposerSubmitKeyDown } from "@/interface/home/composer-keyboard";
import type { ComposerWorkerOption, QueuedConversationMessageRecord, WorkerModelOption } from "@/interface/home/types";
import { formatBytes, type PendingChatAttachment } from "@/lib/chat-attachments";
import { collectScrolledAncestors, keepComposerEndInView, keepComposerEndInViewOnResize, resizeComposerTextarea, restoreKeyboardAfterSpellcheckReplacement } from "@/lib/composer-textarea";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { isPermissionModeForWorker, permissionModesForWorker } from "@/shared/worker-permission-modes";
import { normalizeWorkerType } from "@/shared/worker-types";
import { StateManager } from "@/lib/state-manager";
import { useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";
import { LongPressGesture } from "@/lib/long-press";
import { AcpPlanWidget } from "./AcpPlanWidget";
import type { PlanSurfaceOwner } from "@/shared/acp-plan";
import type { GoalSnapshot } from "@/shared/goal-plan";
import { GoalPlanCard } from "./GoalPlanCard";
import { voiceManager, type SendAfterDictation } from "@/interface/voice/VoiceManager";
import { ComposerVoiceButtons, ComposerVoiceStatus } from "@/components/voice/ComposerVoice";

interface ConversationComposerProps {
  className: string;
  command: string;
  setCommandCursor: (value: number) => void;
  setComposerDraft: (patch: { command?: string; commandCursor?: number }) => void;
  commandInputRef: React.RefObject<HTMLTextAreaElement | null>;
  handleSubmit: (event: React.FormEvent) => void;
  selectedRunId: string | null;
  showMentionPicker: boolean;
  currentProjectScope: string | null;
  workspaceProjectPath: string | null;
  filteredProjectFiles: string[];
  mentionIndex: number;
  setMentionIndex: React.Dispatch<React.SetStateAction<number>>;
  applyMention: (filePath: string) => void;
  onOpenProjectFile?: (filePath: string) => void;
  themeMode: "day" | "night";
  attachments: PendingChatAttachment[];
  handleRemoveAttachment: (attachmentId: string) => void;
  onAddAttachmentFiles: (files: File[]) => void;
  onAddPastedImages: (files: File[]) => void;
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
  composerBehavior: BusyComposerBehavior;
  busyMessageAction: BusyMessageAction;
  queuedMessages: QueuedConversationMessageRecord[];
  /** Offered in the empty box in place of the placeholder. */
  suggestion: string | null;
  onUseSuggestion: () => void;
  onDismissSuggestion: () => void;
  cancellingQueuedMessageIds: Set<string>;
  interruptingQueuedMessageIds: Set<string>;
  onEditQueuedMessage: (message: QueuedConversationMessageRecord) => void;
  onInterruptQueuedMessage: (messageId: string) => void;
  onCancelQueuedMessage: (messageId: string) => void;
  onInterruptComposer: () => void;
  onSendConversationMessage: (content: string, busyAction?: BusyMessageAction) => void;
  /** The sent message whose text is in the box, when it is not a new one. */
  editingMessageId: string | null;
  onCancelMessageEdit: () => void;
  onRunCommand: (content: string) => void;
  onStopConversation: () => void;
  planSurfaceOwner: PlanSurfaceOwner;
  goal: GoalSnapshot | null;
  onGoalSnapshot: (snapshot: GoalSnapshot, eventKey: string | null) => void;
  onOpenGoalPlanArtifact: (uri: string) => void;
}

function scrollToMessage(messageId: string, block: ScrollLogicalPosition) {
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.querySelector(`[data-user-message-id="${CSS.escape(messageId)}"]`)
    ?.scrollIntoView({ block, behavior: reduceMotion ? "auto" : "smooth" });
}

/** Says that the box holds a sent message, and what sending it again will do. */
function MessageEditStrip({ messageId, onCancel }: { messageId: string; onCancel: () => void }) {
  useI18nSnapshot();
  return (
    <div
      data-composer-message-edit="true"
      className="mb-3 flex items-start gap-2 border-b border-border/60 pb-2.5 text-[13px] leading-5 animate-in fade-in slide-in-from-bottom-1 duration-200 motion-reduce:animate-none"
    >
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => scrollToMessage(messageId, "center")}
        title={t("conversation.messageEdit.show")}
        className="flex min-w-0 flex-1 items-start gap-2 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
      >
        <Pencil aria-hidden="true" className="mt-[3px] h-3.5 w-3.5 shrink-0 text-primary" />
        <span className="min-w-0 [overflow-wrap:anywhere]" role="status">
          <span className="font-medium text-foreground">{t("conversation.messageEdit.title")}</span>{" "}
          <span className="text-muted-foreground">{t("conversation.messageEdit.notice")}</span>
        </span>
      </button>
      <button
        type="button"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onCancel}
        aria-label={t("conversation.messageEdit.cancel")}
        title={t("conversation.messageEdit.cancelTitle")}
        className="relative inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors after:absolute after:-inset-3 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

class ComposerUiManager extends StateManager<{ fileDragDepth: number; mobileSettingsOpen: boolean; busyActionMenuOpen: boolean }> {
  constructor() {
    super({ fileDragDepth: 0, mobileSettingsOpen: false, busyActionMenuOpen: false });
  }

  beginFileDrag = () => this.setKey("fileDragDepth", (current) => current + 1);
  endFileDrag = () => this.setKey("fileDragDepth", (current) => Math.max(current - 1, 0));
  clearFileDrag = () => this.setKey("fileDragDepth", 0);
  setMobileSettingsOpen = (mobileSettingsOpen: boolean) => this.setKey("mobileSettingsOpen", mobileSettingsOpen);
  setBusyActionMenuOpen = (busyActionMenuOpen: boolean) => this.setKey("busyActionMenuOpen", busyActionMenuOpen);
}

const composerUiManager = new ComposerUiManager();

/**
 * The permission-mode picker for the CLI the composer will launch. A mode left
 * over from another CLI is shown as the default, which is also what the send
 * path falls back to for it.
 */
function buildPermissionModeControl(args: {
  workerType: string | null;
  selected: string;
  onChange: (value: string) => void;
}) {
  const workerType = args.workerType ? normalizeWorkerType(args.workerType) : null;
  const modes = permissionModesForWorker(workerType);
  return {
    value: isPermissionModeForWorker(workerType, args.selected) ? args.selected : "",
    options: [
      { value: "", label: t("conversation.composer.permissionMode.default") },
      ...modes.map((mode) => ({ value: mode, label: t(`conversation.composer.permissionMode.${workerType}.${mode}`) })),
    ],
    onChange: args.onChange,
  };
}

function ConversationComposerInner({
  className,
  command,
  setCommandCursor,
  setComposerDraft,
  commandInputRef,
  handleSubmit,
  selectedRunId,
  showMentionPicker,
  currentProjectScope,
  workspaceProjectPath,
  filteredProjectFiles,
  mentionIndex,
  setMentionIndex,
  applyMention,
  onOpenProjectFile,
  themeMode,
  attachments,
  handleRemoveAttachment,
  onAddAttachmentFiles,
  onAddPastedImages,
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
  composerBehavior,
  busyMessageAction,
  queuedMessages,
  suggestion,
  onUseSuggestion,
  onDismissSuggestion,
  cancellingQueuedMessageIds,
  interruptingQueuedMessageIds,
  onEditQueuedMessage,
  onInterruptQueuedMessage,
  onCancelQueuedMessage,
  onInterruptComposer,
  onSendConversationMessage,
  editingMessageId,
  onCancelMessageEdit,
  onRunCommand,
  onStopConversation,
  planSurfaceOwner,
  goal,
  onGoalSnapshot,
  onOpenGoalPlanArtifact,
}: ConversationComposerProps) {
  useI18nSnapshot();
  const permissionModeControl = buildPermissionModeControl({
    workerType: permissionModeWorkerType,
    selected: selectedPermissionMode,
    onChange: setSelectedPermissionMode,
  });
  const trimmedCommand = command.trim();
  const hasAttachments = attachments.length > 0;
  const isEditingMessage = editingMessageId !== null;
  // A rewritten message keeps the files it was sent with.
  const canAttachFiles = !isEditingMessage && !isComposerSubmitBlocked;
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { fileDragDepth, mobileSettingsOpen, busyActionMenuOpen } = useManagerSnapshot(composerUiManager);
  const isFileDragActive = fileDragDepth > 0 && editingMessageId === null;
  const isStopButtonVisible = composerBehavior.buttonKind === "stop";
  const showSeparateStopButton = isConversationStoppable && !isStopButtonVisible;
  // A send already in flight is a spinner, never a lock. The transport can stay
  // pending for a whole worker turn, and blocking the composer on it meant the
  // next message could not even be typed, let alone sent. Only the conditions
  // that would make a second submit *wrong* (no run id yet, plan promotion,
  // stop) block one.
  const dictationPhase = useManagerSelector(voiceManager, (state) => state.phase);
  const isSendWaitingForText = useManagerSelector(voiceManager, (state) => state.send !== null);
  const isSendButtonBusy = (isSendWaitingForText || isComposerSendBusy) && !isStopButtonVisible;
  const isStopButtonBusy = isStopButtonVisible && isStopConversationPending;
  const isSubmitButtonDisabled = isStopButtonVisible
    ? isStopConversationPending
    : isComposerSubmitBlocked
      || isSendWaitingForText
      || dictationPhase === "starting"
      || (dictationPhase === "idle" && !trimmedCommand && !hasAttachments);
  const alternateSubmitShortcutLabel = getComposerSubmitShortcutLabel(isAppleComposerShortcutPlatform());
  const sendButtonAriaLabel = t(composerBehavior.ariaLabelKey);
  const sendButtonTitle = composerBehavior.submitAction === "send_queue"
    ? t("conversation.composer.sendButton.queueTitle", { shortcut: alternateSubmitShortcutLabel })
    : composerBehavior.submitAction === "send_steer" && composerBehavior.allowAlternateBusyAction
      ? t("conversation.composer.sendButton.steerTitle", { shortcut: alternateSubmitShortcutLabel })
      : composerBehavior.submitAction === "send_steer"
        ? sendButtonAriaLabel
        : t(`${composerBehavior.ariaLabelKey}Title`);
  // Holding the send button (or right-clicking it) while a turn is running
  // offers Steer / Queue explicitly; touch has no Cmd/Ctrl+Enter alternate.
  const canChooseBusyAction = composerBehavior.allowAlternateBusyAction && !isSubmitButtonDisabled;
  const isBusyActionMenuVisible = busyActionMenuOpen && canChooseBusyAction;
  const sendLongPress = useMemo(() => new LongPressGesture(() => composerUiManager.setBusyActionMenuOpen(true)), []);
  const sendTarget = `${selectedRunId ?? `new:${currentProjectScope ?? ""}`}${isEditingMessage ? `:edit:${editingMessageId}` : ""}`;
  /** While dictating, sending ends the recording and waits for its text. */
  const sendAfterDictation = (choice: SendAfterDictation["choice"]) => {
    if (dictationPhase === "idle") return false;
    if (!isSubmitButtonDisabled) voiceManager.finishAndSend({ target: sendTarget, choice });
    return true;
  };
  const sendMessage = (choice: SendAfterDictation["choice"]) => {
    if (!isComposerSubmitBlocked && (trimmedCommand || hasAttachments)) {
      if (selectedRunId && !isEditingMessage && !hasAttachments && isManualStopCommand(command)) {
        setComposerDraft({ command: "", commandCursor: 0 });
        onStopConversation();
        return;
      }
      if (selectedRunId) {
        onSendConversationMessage(
          command,
          choice === "steer" || choice === "queue" ? choice : resolveBusyMessageActionForSubmitAction(composerBehavior.submitAction, {
            useAlternate: composerBehavior.allowAlternateBusyAction && choice === "alternate",
          }),
        );
      } else {
        onRunCommand(command);
      }
    }
  };
  const sendWithBusyAction = (busyAction: BusyMessageAction) => {
    composerUiManager.setBusyActionMenuOpen(false);
    if (!canChooseBusyAction || sendAfterDictation(busyAction)) return;
    sendMessage(busyAction);
  };
  // Runs in the render that already has the dictated text in `command`.
  useEffect(() => {
    const due = voiceManager.takeSend();
    // After moving to another conversation the text stays a draft instead.
    if (due && due.target === sendTarget) sendMessage(due.choice);
  });
  const composerPlaceholder = selectedRunId
    ? t("conversation.composer.placeholder.direct")
    : t("conversation.composer.placeholder.default");

  useLayoutEffect(() => {
    const textarea = commandInputRef.current;
    if (textarea) {
      resizeComposerTextarea(textarea, collectScrolledAncestors(textarea));
      keepComposerEndInView(textarea);
    }
  }, [attachments.length, command, commandInputRef, editingMessageId, suggestion]);

  useEffect(() => {
    const textarea = commandInputRef.current;
    return textarea ? keepComposerEndInViewOnResize(textarea) : undefined;
  }, [commandInputRef, selectedRunId]);

  // The box grows to fit the message, which can push the original out of view.
  useEffect(() => {
    if (editingMessageId) scrollToMessage(editingMessageId, "nearest");
  }, [editingMessageId]);

  return (
  <div className={cn("relative z-20 w-full shrink-0 bg-background px-1.5 py-3 sm:p-4", className)}>
    <GoalPlanCard goal={goal} onSnapshot={onGoalSnapshot} onOpenPlanArtifact={onOpenGoalPlanArtifact} />
    {!goal?.visible ? <AcpPlanWidget owner={planSurfaceOwner} /> : null}
    <form
      data-selected-cli-harness={selectedCliAgent}
      data-selected-worker-model={selectedModel}
      data-selected-worker-effort={selectedEffort}
      onSubmit={(event) => {
        composerUiManager.setBusyActionMenuOpen(false);
        if (isStopButtonVisible) {
          event.preventDefault();
          if (isStopConversationPending) {
            return;
          }
          onStopConversation();
          return;
        }

        if (sendAfterDictation(null)) {
          event.preventDefault();
          return;
        }
        handleSubmit(event);
      }}
      className="group relative mx-auto max-w-3xl"
    >
      <WaitingAgentMessages
        messages={queuedMessages}
        cancellingMessageIds={cancellingQueuedMessageIds}
        interruptingMessageIds={interruptingQueuedMessageIds}
        onSendNow={onInterruptQueuedMessage}
        onDismiss={onCancelQueuedMessage}
      />
      <QueuedMessageDrawer
        messages={queuedMessages}
        cancellingMessageIds={cancellingQueuedMessageIds}
        interruptingMessageIds={interruptingQueuedMessageIds}
        themeMode={themeMode}
        onEdit={onEditQueuedMessage}
        onInterruptSendNow={onInterruptQueuedMessage}
        onCancel={onCancelQueuedMessage}
      />
      <div className="relative">
        {showMentionPicker && (
          <div className="absolute inset-x-0 bottom-full z-30 mb-3 overflow-hidden rounded-2xl border border-border bg-background shadow-xl">
            <div className="border-b border-border/60 px-4 py-2 text-xs text-muted-foreground">
              {currentProjectScope}
            </div>
            <div className="max-h-[min(45dvh,18rem)] overflow-y-auto p-2">
              {filteredProjectFiles.length > 0 ? (
                filteredProjectFiles.map((filePath, index) => (
                  <div
                    key={filePath}
                    className={`flex w-full items-center rounded-xl px-3 py-2 text-left text-sm transition-colors ${
                      index === mentionIndex ? "bg-primary/10 text-primary" : "text-foreground hover:bg-muted/60"
                    }`}
                  >
                    <button
                      type="button"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => applyMention(filePath)}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      {filePath}
                    </button>
                    {onOpenProjectFile ? (
                      <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpenProjectFile(filePath);
                        }}
                        className="ml-2 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                        aria-label={`Open ${filePath} in side window`}
                        title={`Open ${filePath} in side window`}
                      >
                        <FileText className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </div>
                ))
              ) : (
                <div className="px-3 py-2 text-sm text-muted-foreground">
                  No matching files in this project.
                </div>
              )}
            </div>
          </div>
        )}
        {!selectedRunId ? (
          <div
            data-composer-workspace="true"
            className="pointer-events-none absolute inset-x-0 -top-5 z-30 hidden justify-start px-3 sm:flex sm:px-4"
          >
            <div className="pointer-events-auto rounded-full border border-border/70 bg-background/95 shadow-sm backdrop-blur-sm dark:bg-[#2f2f2f]/95">
              <BranchWorkspaceButton
                projectPath={workspaceProjectPath}
                disabled={isComposerSubmitBlocked}
                themeMode={themeMode}
              />
            </div>
          </div>
        ) : null}
        <div
          data-composer-dropzone="true"
          onDragEnter={(event) => {
            if (!event.dataTransfer.types.includes("Files")) {
              return;
            }
            event.preventDefault();
            composerUiManager.beginFileDrag();
          }}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes("Files")) {
              return;
            }
            event.preventDefault();
            event.dataTransfer.dropEffect = canAttachFiles ? "copy" : "none";
          }}
          onDragLeave={(event) => {
            const relatedTarget = event.relatedTarget;
            if (!relatedTarget || !(relatedTarget instanceof Node) || !event.currentTarget.contains(relatedTarget)) {
              composerUiManager.endFileDrag();
            }
          }}
          onDrop={(event) => {
            event.preventDefault();
            composerUiManager.clearFileDrag();
            if (!canAttachFiles) {
              return;
            }
            const files = Array.from(event.dataTransfer.files);
            if (files.length > 0) {
              onAddAttachmentFiles(files);
            }
          }}
          className={cn(
            "relative rounded-[1.5rem] px-2 pb-0 pt-4 transition-all sm:px-5 sm:pb-0 sm:pt-5",
            isFileDragActive && "ring-2 ring-primary/35",
            themeMode === "night"
              ? "border border-transparent bg-muted/80 shadow-[0_18px_50px_-24px_rgba(0,0,0,0.45)] focus-within:bg-muted/90 dark:bg-[#2f2f2f] dark:focus-within:bg-[#343434]"
              : "rounded-[2rem] border border-[#dededd] bg-[#fdfdfc] shadow-none focus-within:border-[#d2d2d0] focus-within:bg-[#fdfdfc] dark:border-transparent dark:bg-[#2f2f2f] dark:shadow-[0_18px_50px_-24px_rgba(0,0,0,0.45)] dark:focus-within:bg-[#343434] sm:rounded-[2.35rem]",
          )}
        >
          {isFileDragActive ? (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] bg-primary/[0.08]">
              <span className="rounded-full border border-primary/25 bg-background/95 px-3 py-1.5 text-xs font-medium text-primary shadow-sm">
                {t("conversation.composer.dropFilesActive")}
              </span>
            </div>
          ) : null}
          {editingMessageId ? <MessageEditStrip messageId={editingMessageId} onCancel={onCancelMessageEdit} /> : null}
          <textarea
          data-composer-input="true"
          aria-label={isEditingMessage ? t("conversation.messageEdit.ariaLabel") : undefined}
          ref={commandInputRef}
          value={command}
          onChange={(e) => {
            setComposerDraft({
              command: e.target.value,
              commandCursor: e.target.selectionStart ?? e.target.value.length,
            });
            const inputType = (e.nativeEvent as InputEvent).inputType;
            if (inputType === "insertReplacementText") {
              const textarea = e.currentTarget;
              // Let Chrome finish dismissing its suggestion menu first.
              requestAnimationFrame(() => {
                restoreKeyboardAfterSpellcheckReplacement(textarea, inputType, {
                  virtualKeyboard: (navigator as Navigator & { virtualKeyboard?: { show(): void } }).virtualKeyboard,
                  isActiveElement: () => document.activeElement === textarea,
                });
              });
            }
          }}
          onClick={(e) => setCommandCursor(e.currentTarget.selectionStart ?? 0)}
          onKeyUp={(e) => setCommandCursor(e.currentTarget.selectionStart ?? 0)}
          onPaste={(event) => {
            const pastedImages = Array.from(event.clipboardData.items)
              .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
              .map((item) => item.getAsFile())
              .filter((file): file is File => Boolean(file));

            if (pastedImages.length > 0) {
              event.preventDefault();
              if (!isEditingMessage) onAddPastedImages(pastedImages);
            }
          }}
          onKeyDown={(e) => {
            if (showMentionPicker) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((current) => (current + 1) % Math.max(filteredProjectFiles.length, 1));
                return;
              }

              if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex((current) =>
                  current === 0 ? Math.max(filteredProjectFiles.length - 1, 0) : current - 1
                );
                return;
              }

              if ((e.key === "Enter" || e.key === "Tab") && filteredProjectFiles[mentionIndex]) {
                e.preventDefault();
                applyMention(filteredProjectFiles[mentionIndex]);
                return;
              }

              if (e.key === "Escape") {
                e.preventDefault();
                setCommandCursor(0);
                return;
              }
            }

            if (isEditingMessage && e.key === "Escape" && !e.nativeEvent.isComposing && dictationPhase === "idle") {
              e.preventDefault();
              onCancelMessageEdit();
              return;
            }

            // Claude Code-style Escape: interrupt the active turn and deliver
            // the busy-composer draft or oldest pending queued message. The
            // mention picker (handled above) keeps Escape priority.
            if (shouldInterruptQueuedMessageKeyDown({
              key: e.key,
              shiftKey: e.shiftKey,
              metaKey: e.metaKey,
              ctrlKey: e.ctrlKey,
              altKey: e.altKey,
              isComposing: e.nativeEvent.isComposing,
            })) {
              const hasDraft = Boolean(trimmedCommand || hasAttachments);
              const hasPendingQueued = queuedMessages.some((message) => message.status === "pending" && !message.peerSender);
              const canInterrupt = Boolean(selectedRunId)
                && isConversationStoppable
                && !showMentionPicker
                && !isComposerSubmitBlocked
                && !isStopConversationPending
                && dictationPhase === "idle"
                && (hasDraft || hasPendingQueued);
              if (canInterrupt) {
                e.preventDefault();
                onInterruptComposer();
                return;
              }
            }

            // Shift+Tab, and Tab once the suggestion is gone, still move the focus.
            const isPlainKey = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing;
            if (suggestion && isPlainKey && (e.key === "Tab" || e.key === "Escape")) {
              e.preventDefault();
              if (e.key === "Tab") onUseSuggestion();
              else onDismissSuggestion();
              return;
            }

            if (shouldSubmitComposerKeyDown({
              key: e.key,
              shiftKey: e.shiftKey,
              isMobileViewport: window.matchMedia("(max-width: 639px)").matches,
            })) {
              e.preventDefault();
              const useAlternateBusyAction = shouldUseAlternateComposerSubmitKeyDown({
                key: e.key,
                shiftKey: e.shiftKey,
                metaKey: e.metaKey,
                ctrlKey: e.ctrlKey,
                isApplePlatform: isAppleComposerShortcutPlatform(),
              });
              if (isStopButtonVisible) {
                if (!trimmedCommand && !isStopConversationPending) {
                  onStopConversation();
                }
                return;
              }

              const choice = useAlternateBusyAction ? "alternate" : null;
              if (!sendAfterDictation(choice)) sendMessage(choice);
            }
          }}
          placeholder={suggestion ?? composerPlaceholder}
          aria-description={suggestion ? t("conversation.composer.suggestion.description", { suggestion }) : undefined}
          rows={1}
          className={cn(
            "omni-composer-input w-full resize-none bg-transparent outline-none",
            "min-h-[56px] sm:min-h-[72px] overflow-y-auto",
            suggestion && "pr-16",
            isEditingMessage
              // Rewriting needs the whole message in sight, not its last lines.
              ? "max-h-[min(45dvh,max(5rem,calc(var(--omni-viewport-height,100dvh)-18rem)))] sm:max-h-[min(40dvh,24rem)]"
              : selectedRunId ? "max-h-[100px] sm:max-h-[120px]" : "max-h-[min(50dvh,max(5rem,calc(var(--omni-viewport-height,100dvh)-15rem)))] sm:max-h-[120px]",
            themeMode === "night"
              ? "text-foreground placeholder:text-muted-foreground/80"
              : "text-[#454545] placeholder:text-[#c4c4c2] dark:text-foreground dark:placeholder:text-muted-foreground/80",
          )}
        />
          {suggestion ? (
            <button
              type="button"
              data-composer-suggestion="true"
              // Keep the typing position, and the phone's keyboard, where they are.
              onMouseDown={(event) => event.preventDefault()}
              onClick={onUseSuggestion}
              aria-label={t("conversation.composer.suggestion.use", { suggestion })}
              title={t("conversation.composer.suggestion.title")}
              className="absolute right-3 top-3 rounded-md border border-border bg-background/60 px-2 py-0.5 text-xs text-muted-foreground transition-colors after:absolute after:-inset-2.5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 sm:right-5 sm:top-4"
            >
              <span className="hidden sm:inline">{t("conversation.composer.suggestion.key")}</span>
              <span className="sm:hidden">{t("conversation.composer.suggestion.short")}</span>
            </button>
          ) : null}

        {attachments.length > 0 ? (
          // One row to swipe through: stacked chips would push the text out of view on a phone.
          <div data-composer-attachments="true" className="-mx-1 mt-2 flex gap-2 overflow-x-auto overscroll-x-contain p-1 [scrollbar-width:thin]">
            {attachments.map((attachment) => {
              const { previewUrl } = attachment;
              const details = (
                <>
                  <span className="truncate">{attachment.name}</span>
                  <span className="shrink-0 text-[10px] opacity-60">{formatBytes(attachment.size)}</span>
                </>
              );
              return (
              <div
                key={attachment.id}
                className={cn(
                  attachment.kind === "image"
                    ? "inline-flex items-center gap-2 rounded-2xl px-2 py-1.5 text-xs shadow-sm"
                    : "inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs shadow-sm",
                  "shrink-0",
                  attachments.length > 1 ? "max-w-52" : "max-w-full",
                  themeMode === "night"
                    ? "bg-background/65 text-foreground dark:bg-black/20"
                    : "border border-[#e2e2df] bg-white/95 text-[#4d4d4d] dark:border-transparent dark:bg-black/20 dark:text-foreground",
                )}
              >
                {attachment.kind === "image" && previewUrl ? (
                  <button
                    type="button"
                    onClick={() => attachmentImagePreviewManager.open(
                      { url: previewUrl, name: attachment.name, size: attachment.size },
                      attachments.flatMap((other) => other.kind === "image" && other.previewUrl
                        ? [{ url: other.previewUrl, name: other.name, size: other.size }]
                        : []),
                    )}
                    aria-label={t("attachment.preview.openAria", { attachment: attachment.name })}
                    title={t("attachment.preview.openAria", { attachment: attachment.name })}
                    className="flex min-w-0 items-center gap-2 rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45"
                  >
                    <img
                      src={previewUrl}
                      alt=""
                      width={40}
                      height={40}
                      className="h-10 w-10 shrink-0 rounded-xl object-cover"
                    />
                    {details}
                  </button>
                ) : details}
                <button
                  type="button"
                  onClick={() => handleRemoveAttachment(attachment.id)}
                  className={cn(
                    "relative inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors after:absolute after:-inset-2",
                    themeMode === "night"
                      ? "text-muted-foreground hover:bg-background/60 hover:text-foreground"
                      : "text-[#8f8f8f] hover:bg-black/5 hover:text-[#5c5c5c] dark:text-muted-foreground dark:hover:bg-background/60 dark:hover:text-foreground",
                  )}
                  aria-label={t("conversation.composer.removeAttachment", { attachment: attachment.name })}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              );
            })}
          </div>
        ) : null}

        <ComposerVoiceStatus runId={selectedRunId} />

        <div data-composer-controls="true" className="mt-0 flex min-w-0 items-center gap-1 pb-2 sm:gap-2">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="sr-only"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              if (files.length > 0) {
                onAddAttachmentFiles(files);
              }
              event.currentTarget.value = "";
            }}
          />
          {isEditingMessage ? null : <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={() => fileInputRef.current?.click()}
              className={cn(
                "h-8 w-8 shrink-0 rounded-full",
                themeMode === "night"
                  ? "text-muted-foreground hover:bg-background/45 hover:text-foreground"
                  : "text-[#959595] hover:bg-black/[0.04] hover:text-[#666666] dark:text-muted-foreground dark:hover:bg-background/45 dark:hover:text-foreground",
              )}
              aria-label={t("conversation.composer.attachFiles")}
            >
              <Plus className="h-[18px] w-[18px]" />
            </Button>}

          <AgentUpdateNotice compact className="sm:hidden" />

          <MobileComposerSettings
            selectedRunId={selectedRunId}
            workspaceProjectPath={workspaceProjectPath}
            themeMode={themeMode}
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
            permissionMode={permissionModeControl}
            disabled={isComposerSubmitBlocked}
            settingsOpen={mobileSettingsOpen}
            onSettingsOpenChange={composerUiManager.setMobileSettingsOpen}
          />

          {/* Desktop selectors — hidden on mobile */}
          <div data-composer-settings="true" className="ml-auto hidden min-w-0 flex-1 flex-wrap items-center justify-end gap-x-1 gap-y-1 sm:flex sm:gap-x-2">
            <AgentUpdateNotice />
            <WorkerLaunchControls
              themeMode={themeMode}
              lockedWorkerLabel={shouldLockDirectWorker ? lockedDirectWorkerLabel : null}
              worker={{
                value: selectedCliAgent,
                options: composerWorkerOptions,
                onChange: (value) => setSelectedCliAgent(value as ComposerWorkerOption),
              }}
              account={{ value: selectedWorkerAccountId, options: composerAccountOptions, onChange: setSelectedWorkerAccountId }}
              model={{ value: selectedModel, options: activeWorkerModelOptions, onChange: setSelectedModel }}
              effort={{ value: selectedEffort, options: modelEffortOptions(activeWorkerModelOptions, selectedModel).map(value => ({ value, label: value })), onChange: setSelectedEffort }}
              permissionMode={permissionModeControl}
            />
          </div>

          <ComposerVoiceButtons
            commandInputRef={commandInputRef}
            runId={selectedRunId}
            busyAction={busyMessageAction}
            hasDraft={isEditingMessage || Boolean(trimmedCommand) || hasAttachments}
          />

          {showSeparateStopButton && (
            <Button
              type="button"
              size="icon"
              // It sits beside the square that ends a recording and is easily hit instead of it.
              disabled={isStopConversationPending || dictationPhase !== "idle"}
              aria-label={t("conversation.composer.sendButton.stop")}
              title={t("conversation.composer.sendButton.stopTitle")}
              onClick={onStopConversation}
              className={cn(
                "h-8 w-8 shrink-0 rounded-full transition-all",
                themeMode === "night"
                  ? "border border-red-300/15 bg-red-400/[0.06] text-red-100/85 hover:bg-red-400/[0.12] disabled:opacity-50"
                  : "border border-stone-300/80 bg-stone-100/40 text-stone-500 hover:border-rose-300/70 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 dark:border-red-300/15 dark:bg-red-400/[0.06] dark:text-red-100/85 dark:hover:bg-red-400/[0.12]",
              )}
            >
              {isStopConversationPending ? (
                <LoaderCircle className="h-[17px] w-[17px] animate-spin" />
              ) : (
                <Square className="h-[13.6px] w-[13.6px] fill-current" />
              )}
            </Button>
          )}

          <div className="relative shrink-0">
          <Button
            type="submit"
            size="icon"
            disabled={isSubmitButtonDisabled}
            aria-label={sendButtonAriaLabel}
            aria-haspopup={canChooseBusyAction ? "menu" : undefined}
            aria-expanded={canChooseBusyAction ? isBusyActionMenuVisible : undefined}
            title={sendButtonTitle}
            onPointerDown={(event) => {
              if (canChooseBusyAction && event.button === 0) sendLongPress.start(event.clientX, event.clientY);
              else sendLongPress.reset();
            }}
            onPointerMove={(event) => sendLongPress.move(event.clientX, event.clientY)}
            onPointerUp={() => sendLongPress.cancel()}
            onPointerCancel={() => sendLongPress.cancel()}
            onPointerLeave={() => sendLongPress.cancel()}
            onContextMenu={(event) => {
              if (!canChooseBusyAction) return;
              event.preventDefault();
              sendLongPress.cancel();
              composerUiManager.setBusyActionMenuOpen(true);
            }}
            onClick={(event) => {
              if (sendLongPress.consumeClick()) event.preventDefault();
            }}
            className={cn(
              "h-8 w-8 shrink-0 touch-manipulation select-none rounded-full transition-all [-webkit-touch-callout:none]",
              themeMode === "night"
                ? "bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-primary/[0.45]"
                : "bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-primary/[0.45]",
            )}
          >
            {isSendButtonBusy || isStopButtonBusy ? (
              <LoaderCircle className="h-[17px] w-[17px] animate-spin" />
            ) : isStopButtonVisible ? (
              <Square className="h-[13.6px] w-[13.6px] fill-current" />
            ) : (
              <ArrowUp className="h-[17px] w-[17px]" />
            )}
          </Button>
          {isBusyActionMenuVisible ? (
            <>
              <button
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                className="fixed inset-0 z-40 cursor-default"
                onClick={() => composerUiManager.setBusyActionMenuOpen(false)}
              />
              <div
                role="menu"
                aria-label={t("conversation.composer.sendButton.busyActionMenu")}
                className="absolute bottom-full right-0 z-50 mb-2 flex min-w-[11rem] flex-col rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => sendWithBusyAction("steer")}
                  className="flex items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none"
                >
                  <Navigation className="h-4 w-4 shrink-0" />
                  {t("conversation.composer.sendButton.steer")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => sendWithBusyAction("queue")}
                  className="flex items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none"
                >
                  <ListPlus className="h-4 w-4 shrink-0" />
                  {t("conversation.composer.sendButton.queue")}
                </button>
              </div>
            </>
          ) : null}
          </div>
        </div>
        </div>
      </div>
    </form>
    </div>
  );
}

export const ConversationComposer = memo(ConversationComposerInner);
ConversationComposer.displayName = "ConversationComposer";
