import { chatAttachmentKindFromMimeType, type PendingChatAttachment } from "@/lib/chat-attachments";
import { type AppErrorDescriptor, appErrorKey } from "@/lib/app-errors";
import { getBrowserLocalStorage, safeSetBrowserStorageItem } from "@/lib/browser-storage";
import { StateManager, type StateUpdate } from "@/lib/state-manager";
import { goalPlanManager } from "./GoalPlanManager";
import { COMPOSER_MODEL_STORAGE_KEY, COMPOSER_WORKER_STORAGE_KEY, DEFAULT_CONVERSATION_SIDEBAR_WIDTH, DEFAULT_SERVER_SETTINGS, DEFAULT_TERMINAL_PANEL_WIDTH, DEFAULT_WORKERS_SIDEBAR_WIDTH, FALLBACK_WORKER_MODEL_OPTIONS, PROJECT_SESSION_DISPLAY_BATCH_SIZE, getWorkerModelStorageKey } from "./constants";
import type { ComposerWorkerOption, ConversationSidebarTab, EventStreamState, MessageRecord, SettingsTab, SidebarRun } from "./types";
import { getDefaultComposerEffort, resolveDefaultWorkerModel, type CreatedConversationSnapshot } from "./utils";

const DEFAULT_COMPOSER_MODEL = resolveDefaultWorkerModel(FALLBACK_WORKER_MODEL_OPTIONS.codex, "codex");
const INITIAL_COMPOSER_EFFORT = getDefaultComposerEffort("codex");

/** The model `worker` last launched a conversation on in this browser, if any. */
export function readLastUsedWorkerModel(worker: string): string | null {
  try {
    return getBrowserLocalStorage()?.getItem(getWorkerModelStorageKey(worker))?.trim() || null;
  } catch {
    // Storage can be blocked (private mode, sandboxed frames); fall back to defaults.
    return null;
  }
}

export type ThemeMode = "day" | "night";
export type RenameSource = "sidebar" | "topbar";

export const INITIAL_EVENT_STREAM_STATE: EventStreamState = {
  messages: [],
  readMarkers: {},
  plans: [],
  runs: [],
  accounts: [],
  agents: [],
  workers: [],
  executionEvents: [],
  queuedMessages: [],
  recoveryIncidents: [],
  recoveryState: null,
  frontendErrors: [],
};

export type ComposerDraft = {
  command: string;
  commandCursor: number;
  mentionIndex: number;
  attachments: PendingChatAttachment[];
  selection: ComposerSelection;
  dirtySelectionFields: ComposerSelectionField[];
  serverSelectionVersion: string | null;
};

export type ComposerSelection = {
  worker: ComposerWorkerOption;
  accountId: string;
  model: string;
  effort: string;
  /** CLI permission mode id; "" follows the YOLO default from settings. */
  permissionMode: string;
};

export type ComposerSelectionField = keyof ComposerSelection;

/**
 * A sent message being rewritten in the composer. The composer holds the new
 * text meanwhile, so the unsent draft it replaced waits here.
 */
export type MessageEdit = {
  messageId: string;
  draft: Pick<ComposerDraft, "command" | "commandCursor" | "attachments">;
};

export const NEW_CONVERSATION_DRAFT_KEY = "__new__";

const EMPTY_COMPOSER_DRAFT: ComposerDraft = {
  command: "",
  commandCursor: 0,
  mentionIndex: 0,
  attachments: [],
  selection: {
    worker: "auto",
    accountId: "auto",
    model: DEFAULT_COMPOSER_MODEL,
    effort: INITIAL_COMPOSER_EFFORT,
    permissionMode: "",
  },
  dirtySelectionFields: [],
  serverSelectionVersion: null,
};

export type HomeUiState = {
  command: string;
  themeMode: ThemeMode;
  showSettings: boolean;
  settingsMenuOpen: boolean;
  showOnboarding: boolean;
  showPairDeviceDialog: boolean;
  showExternalSessionsPicker: boolean;
  activeSettingsTab: SettingsTab;
  apiKeys: Record<string, string>;
  showFolderPicker: boolean;
  selectedRunId: string | null;
  leftSidebarOpen: boolean;
  leftSidebarWidth: number;
  rightSidebarOpen: boolean;
  rightSidebarWidth: number;
  isResizingLeftSidebar: boolean;
  isResizingRightSidebar: boolean;
  terminalPanelOpen: boolean;
  terminalPanelWidth: number;
  isResizingTerminalPanel: boolean;
  mobileNavOpen: boolean;
  mobileWorkersOpen: boolean;
  mobileTerminalOpen: boolean;
  searchQuery: string;
  draftProjectPath: string | null;
  commandCursor: number;
  mentionIndex: number;
  readMarkers: Record<string, string>;
  collapsedProjectPaths: Set<string>;
  visibleProjectSessionCounts: Record<string, number>;
  renamingRunId: string | null;
  renameValue: string;
  renameSource: RenameSource | null;
  renameDialogRevision: number;
  movingRunId: string | null;
  moveRunProjectPath: string;
  moveDialogRevision: number;
  messageEditsByRun: Record<string, MessageEdit>;
  expandedDirectMessageIds: Set<string>;
  routeReady: boolean;
  hasReceivedInitialEventStreamPayload: boolean;
  selectedCliAgent: ComposerWorkerOption;
  selectedWorkerAccountId: string;
  selectedModel: string;
  selectedEffort: string;
  selectedPermissionMode: string;
  hydratedRunSelectionId: string | null;
  attachments: PendingChatAttachment[];
  pairTokenFromUrl: string | null;
  authError: string | null;
  pairRedeemError: string | null;
  pairRedeemAttempted: boolean;
  runtimeErrors: AppErrorDescriptor[];
  /** Keys (`appErrorKey`) of errors the user closed; they stay hidden. */
  dismissedErrorKeys: Set<string>;
  settingsDiagnostics: AppErrorDescriptor[];
  composerDraftsByRun: Record<string, ComposerDraft>;
  conversationSidebarTab: ConversationSidebarTab;
  deletingRun: SidebarRun | null;
};

const initialHomeUiState: HomeUiState = {
  command: "",
  themeMode: "day",
  showSettings: false,
  settingsMenuOpen: true,
  showOnboarding: false,
  showPairDeviceDialog: false,
  showExternalSessionsPicker: false,
  activeSettingsTab: "general",
  apiKeys: { ...DEFAULT_SERVER_SETTINGS },
  showFolderPicker: false,
  selectedRunId: null,
  leftSidebarOpen: true,
  leftSidebarWidth: DEFAULT_CONVERSATION_SIDEBAR_WIDTH,
  rightSidebarOpen: false,
  rightSidebarWidth: DEFAULT_WORKERS_SIDEBAR_WIDTH,
  isResizingLeftSidebar: false,
  isResizingRightSidebar: false,
  terminalPanelOpen: false,
  terminalPanelWidth: DEFAULT_TERMINAL_PANEL_WIDTH,
  isResizingTerminalPanel: false,
  mobileNavOpen: false,
  mobileWorkersOpen: false,
  mobileTerminalOpen: false,
  searchQuery: "",
  draftProjectPath: null,
  commandCursor: 0,
  mentionIndex: 0,
  readMarkers: {},
  collapsedProjectPaths: new Set(),
  visibleProjectSessionCounts: {},
  renamingRunId: null,
  renameValue: "",
  renameSource: null,
  renameDialogRevision: 0,
  movingRunId: null,
  moveRunProjectPath: "",
  moveDialogRevision: 0,
  messageEditsByRun: {},
  expandedDirectMessageIds: new Set(),
  routeReady: false,
  hasReceivedInitialEventStreamPayload: false,
  selectedCliAgent: "auto",
  selectedWorkerAccountId: "auto",
  selectedModel: DEFAULT_COMPOSER_MODEL,
  selectedEffort: INITIAL_COMPOSER_EFFORT,
  selectedPermissionMode: "",
  hydratedRunSelectionId: null,
  attachments: [],
  pairTokenFromUrl: null,
  authError: null,
  pairRedeemError: null,
  pairRedeemAttempted: false,
  runtimeErrors: [],
  dismissedErrorKeys: new Set(),
  settingsDiagnostics: [],
  composerDraftsByRun: {},
  conversationSidebarTab: "projects",
  deletingRun: null,
};

export function pendingChatAttachmentFromFile(file: File, id?: string): PendingChatAttachment {
  const mimeType = file.type || "application/octet-stream";
  const kind = chatAttachmentKindFromMimeType(mimeType);
  const previewUrl = kind === "image" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
    ? URL.createObjectURL(file)
    : undefined;

  const randomId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

  return {
    id: id ?? `${Date.now()}-${randomId}`,
    kind,
    name: file.name || "attachment",
    mimeType,
    size: file.size,
    file,
    ...(previewUrl ? { previewUrl } : {}),
  };
}

export class HomeUiStateManager extends StateManager<HomeUiState> {
  private readonly acknowledgedSelectionsByRun = new Map<string, ComposerSelection>();
  // What a fresh new-conversation composer starts on: the last launch, or the
  // saved browser choice at startup. Without it, opening a conversation first
  // and then tapping "New" fell back to the hardcoded EMPTY_COMPOSER_DRAFT
  // worker and model no matter what the user had been launching.
  private newConversationSelection: ComposerSelection = { ...EMPTY_COMPOSER_DRAFT.selection };

  constructor() {
    super(initialHomeUiState);
  }

  private revokeAttachmentPreview(attachment: PendingChatAttachment) {
    if (attachment.previewUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(attachment.previewUrl);
    }
  }

  addAttachmentFiles(files: File[]) {
    if (files.length === 0) {
      return;
    }

    this.setKey("attachments", (current) => [
      ...current,
      ...files.map((file) => pendingChatAttachmentFromFile(file)),
    ]);
  }

  addPastedImages(files: File[]) {
    this.addAttachmentFiles(files.map((file, index) => {
      if (file.name) {
        return file;
      }

      const extension = file.type.split("/")[1]?.split(";")[0] || "png";
      return new File([file], `pasted-image-${Date.now()}-${index}.${extension}`, {
        type: file.type || "image/png",
        lastModified: file.lastModified || Date.now(),
      });
    }));
  }

  removeAttachment(id: string) {
    this.setKey("attachments", (current) => {
      const removed = current.find((attachment) => attachment.id === id);
      if (removed) {
        this.revokeAttachmentPreview(removed);
      }
      return current.filter((attachment) => attachment.id !== id);
    });
  }

  clearAttachments() {
    this.revokeAttachmentPreviews(this.getSnapshot().attachments);
    this.setKey("attachments", []);
  }

  revokeAttachmentPreviews(attachments: PendingChatAttachment[]) {
    attachments.forEach((attachment) => this.revokeAttachmentPreview(attachment));
  }

  setComposerDraft(patch: Partial<ComposerDraft>) {
    this.update((current) => {
      const command = patch.command ?? current.command;
      const commandCursor = patch.commandCursor ?? current.commandCursor;
      const mentionIndex = patch.mentionIndex ?? current.mentionIndex;
      const attachments = patch.attachments ?? current.attachments;

      if (
        Object.is(command, current.command)
        && Object.is(commandCursor, current.commandCursor)
        && Object.is(mentionIndex, current.mentionIndex)
        && Object.is(attachments, current.attachments)
      ) {
        return current;
      }

      return {
        ...current,
        command,
        commandCursor,
        mentionIndex,
        attachments,
      };
    });
  }

  private activeSelection(state: HomeUiState): ComposerSelection {
    return {
      worker: state.selectedCliAgent,
      accountId: state.selectedWorkerAccountId,
      model: state.selectedModel,
      effort: state.selectedEffort,
      permissionMode: state.selectedPermissionMode,
    };
  }

  setComposerSelectionField<TKey extends ComposerSelectionField>(
    field: TKey,
    value: StateUpdate<ComposerSelection[TKey]>,
    options: { userEdited?: boolean } = {},
  ) {
    this.update((current) => {
      const currentSelection = this.activeSelection(current);
      const nextValue = typeof value === "function"
        ? (value as (previous: ComposerSelection[TKey]) => ComposerSelection[TKey])(currentSelection[field])
        : value;
      if (Object.is(currentSelection[field], nextValue)) return current;

      const key = current.selectedRunId ?? NEW_CONVERSATION_DRAFT_KEY;
      const stored = current.composerDraftsByRun[key];
      const dirtySelectionFields = new Set(stored?.dirtySelectionFields ?? []);
      if (options.userEdited !== false) {
        const acknowledgedValue = current.selectedRunId
          ? this.acknowledgedSelectionsByRun.get(current.selectedRunId)?.[field]
          : undefined;
        if (current.selectedRunId && Object.is(nextValue, acknowledgedValue)) {
          dirtySelectionFields.delete(field);
        } else {
          dirtySelectionFields.add(field);
        }
      }
      const selection = { ...(stored?.selection ?? currentSelection), [field]: nextValue };
      const draft: ComposerDraft = {
        command: current.command,
        commandCursor: current.commandCursor,
        mentionIndex: current.mentionIndex,
        attachments: current.attachments,
        selection,
        dirtySelectionFields: [...dirtySelectionFields],
        serverSelectionVersion: stored?.serverSelectionVersion ?? null,
      };

      const selectionStatePatch: Partial<HomeUiState> = field === "worker"
        ? { selectedCliAgent: nextValue as ComposerWorkerOption }
        : field === "accountId"
          ? { selectedWorkerAccountId: nextValue as string }
          : field === "model"
            ? { selectedModel: nextValue as string }
            : field === "permissionMode"
              ? { selectedPermissionMode: nextValue as string }
              : { selectedEffort: nextValue as string };

      return {
        ...current,
        ...selectionStatePatch,
        composerDraftsByRun: { ...current.composerDraftsByRun, [key]: draft },
      };
    });
  }

  setComposerWorkerSelection(
    worker: ComposerWorkerOption,
    model: string,
    options: { userEdited?: boolean } = {},
  ) {
    this.update((current) => {
      const currentSelection = this.activeSelection(current);
      const workerChanged = currentSelection.worker !== worker;
      const modelChanged = currentSelection.model !== model;
      if (!workerChanged && !modelChanged) return current;

      const key = current.selectedRunId ?? NEW_CONVERSATION_DRAFT_KEY;
      const stored = current.composerDraftsByRun[key];
      const dirtySelectionFields = new Set(stored?.dirtySelectionFields ?? []);
      const acknowledged = current.selectedRunId
        ? this.acknowledgedSelectionsByRun.get(current.selectedRunId)
        : undefined;

      if (options.userEdited === false) {
        // The app reconciling its own composer is not the user choosing, so it
        // must not promote these fields to "defend against server hydration".
        // It does have to clear a dirty marker the reconciliation just
        // invalidated, or the stale choice keeps winning every hydration.
        if (workerChanged) dirtySelectionFields.delete("worker");
        if (modelChanged) dirtySelectionFields.delete("model");
      } else {
        if (workerChanged) {
          if (current.selectedRunId && acknowledged?.worker === worker) {
            dirtySelectionFields.delete("worker");
          } else {
            dirtySelectionFields.add("worker");
          }
        }
        if (modelChanged) {
          if (current.selectedRunId && acknowledged?.model === model) {
            dirtySelectionFields.delete("model");
          } else {
            dirtySelectionFields.add("model");
          }
        }
      }

      const selection = { ...currentSelection, worker, model };
      const draft: ComposerDraft = {
        command: current.command,
        commandCursor: current.commandCursor,
        mentionIndex: current.mentionIndex,
        attachments: current.attachments,
        selection,
        dirtySelectionFields: [...dirtySelectionFields],
        serverSelectionVersion: stored?.serverSelectionVersion ?? null,
      };

      return {
        ...current,
        selectedCliAgent: worker,
        selectedModel: model,
        composerDraftsByRun: { ...current.composerDraftsByRun, [key]: draft },
      };
    });
  }

  hydrateComposerSelection(args: {
    runId: string;
    selection: ComposerSelection;
    serverVersion: string;
  }) {
    this.acknowledgedSelectionsByRun.set(args.runId, { ...args.selection });
    this.update((current) => {
      const key = args.runId;
      const active = current.selectedRunId === args.runId;
      const currentSelection = active
        ? this.activeSelection(current)
        : current.composerDraftsByRun[key]?.selection ?? args.selection;
      const stored = current.composerDraftsByRun[key];
      if (
        stored?.serverSelectionVersion === args.serverVersion
        && stored.dirtySelectionFields.length === 0
      ) return current;

      const dirtyFields = new Set(stored?.dirtySelectionFields ?? []);
      const nextSelection = { ...currentSelection };
      for (const field of Object.keys(args.selection) as ComposerSelectionField[]) {
        if (dirtyFields.has(field)) {
          if (Object.is(currentSelection[field], args.selection[field])) dirtyFields.delete(field);
          continue;
        }
        (nextSelection[field] as ComposerSelection[typeof field]) = args.selection[field];
      }

      const draft: ComposerDraft = {
        command: active ? current.command : stored?.command ?? "",
        commandCursor: active ? current.commandCursor : stored?.commandCursor ?? 0,
        mentionIndex: active ? current.mentionIndex : stored?.mentionIndex ?? 0,
        attachments: active ? current.attachments : stored?.attachments ?? [],
        selection: nextSelection,
        dirtySelectionFields: [...dirtyFields],
        serverSelectionVersion: args.serverVersion,
      };

      return {
        ...current,
        ...(active ? {
          selectedCliAgent: nextSelection.worker,
          selectedWorkerAccountId: nextSelection.accountId,
          selectedModel: nextSelection.model,
          selectedEffort: nextSelection.effort,
          selectedPermissionMode: nextSelection.permissionMode,
          hydratedRunSelectionId: args.runId,
        } : {}),
        composerDraftsByRun: { ...current.composerDraftsByRun, [key]: draft },
      };
    });
  }

  /**
   * Hand the composer's current selection to the conversation it just created.
   *
   * `selectRun` restores the target run's draft, and a run created a moment ago
   * has none, so the composer fell back to the generic new-conversation
   * defaults and then hydrated from an optimistic run record that carries no
   * model — which resolves to the first model in the worker's catalogue. A
   * conversation launched on Fable 5.1 came back showing Opus 5, and the next
   * message went out on Opus 5. Seeding the new run's draft keeps the launch
   * selection attached to the conversation it launched.
   */
  setNewConversationDefaults(patch: Partial<Pick<ComposerSelection, "worker" | "model" | "effort" | "permissionMode">>) {
    this.newConversationSelection = { ...this.newConversationSelection, ...patch };
  }

  adoptSelectionForCreatedRun(runId: string) {
    const launched = this.activeSelection(this.getSnapshot());
    this.setNewConversationDefaults({
      worker: launched.worker,
      model: launched.model,
      effort: launched.effort,
      permissionMode: launched.permissionMode,
    });
    const storage = getBrowserLocalStorage();
    safeSetBrowserStorageItem(storage, COMPOSER_WORKER_STORAGE_KEY, launched.worker);
    safeSetBrowserStorageItem(storage, COMPOSER_MODEL_STORAGE_KEY, launched.model);
    if (launched.worker !== "auto" && launched.model) {
      safeSetBrowserStorageItem(storage, getWorkerModelStorageKey(launched.worker), launched.model);
    }

    this.update((current) => {
      if (current.composerDraftsByRun[runId]) return current;

      return {
        ...current,
        composerDraftsByRun: {
          ...current.composerDraftsByRun,
          [runId]: {
            command: "",
            commandCursor: 0,
            mentionIndex: 0,
            attachments: [],
            selection: this.activeSelection(current),
            dirtySelectionFields: [],
            serverSelectionVersion: null,
          },
        },
      };
    });
  }

  /**
   * Put a message the server just handed back for editing into its own
   * conversation's composer. The reply can be slow, so the user may have typed
   * something new or switched away meanwhile; an existing draft is kept below.
   */
  placeTextForEditing(args: { runId: string; content: string }) {
    this.update((current) => {
      const edit = current.messageEditsByRun[args.runId];
      if (edit) {
        // The composer is busy rewriting a sent message; this joins the draft behind it.
        const waiting = edit.draft.command;
        const draft = {
          ...edit.draft,
          command: waiting.trim() ? `${args.content}\n\n${waiting}` : args.content,
          commandCursor: args.content.length,
        };
        return { ...current, messageEditsByRun: { ...current.messageEditsByRun, [args.runId]: { ...edit, draft } } };
      }
      const isSelected = current.selectedRunId === args.runId;
      const existing = isSelected ? current.command : current.composerDraftsByRun[args.runId]?.command ?? "";
      const next = {
        command: existing.trim() ? `${args.content}\n\n${existing}` : args.content,
        commandCursor: args.content.length,
        mentionIndex: 0,
      };
      return isSelected
        ? { ...current, ...next }
        : {
          ...current,
          composerDraftsByRun: {
            ...current.composerDraftsByRun,
            [args.runId]: { ...EMPTY_COMPOSER_DRAFT, ...current.composerDraftsByRun[args.runId], ...next },
          },
        };
    });
  }

  private composerContent(state: HomeUiState, runId: string): MessageEdit["draft"] {
    const { command, commandCursor, attachments } = state.selectedRunId === runId
      ? state
      : state.composerDraftsByRun[runId] ?? EMPTY_COMPOSER_DRAFT;
    return { command, commandCursor, attachments };
  }

  private withComposerContent(state: HomeUiState, runId: string, content: MessageEdit["draft"]): HomeUiState {
    const next = { ...content, mentionIndex: 0 };
    if (state.selectedRunId === runId) return { ...state, ...next };
    return {
      ...state,
      composerDraftsByRun: {
        ...state.composerDraftsByRun,
        [runId]: { ...EMPTY_COMPOSER_DRAFT, ...state.composerDraftsByRun[runId], ...next },
      },
    };
  }

  /** Put a sent message in the composer for rewriting and set the unsent draft aside. */
  beginMessageEdit(args: { runId: string; messageId: string; content: string }) {
    this.update((current) => {
      const active = current.messageEditsByRun[args.runId];
      if (active?.messageId === args.messageId) return current;
      const draft = active?.draft ?? this.composerContent(current, args.runId);
      return {
        ...this.withComposerContent(current, args.runId, {
          command: args.content,
          commandCursor: args.content.length,
          attachments: [],
        }),
        messageEditsByRun: { ...current.messageEditsByRun, [args.runId]: { messageId: args.messageId, draft } },
      };
    });
  }

  /** Leave editing and bring the unsent draft back. Returns the edit that ended. */
  endMessageEdit(runId: string): MessageEdit | null {
    const edit = this.getSnapshot().messageEditsByRun[runId] ?? null;
    if (!edit) return null;
    this.update((current) => {
      const { [runId]: _ended, ...messageEditsByRun } = current.messageEditsByRun;
      return { ...this.withComposerContent(current, runId, edit.draft), messageEditsByRun };
    });
    return edit;
  }

  /**
   * Bring back an edit whose send failed. The failure can arrive a whole turn
   * later, so anything typed since then is left alone.
   */
  reopenMessageEdit(runId: string, edit: MessageEdit, content: string) {
    const current = this.getSnapshot();
    const composer = this.composerContent(current, runId);
    if (
      current.messageEditsByRun[runId]
      || composer.command !== edit.draft.command
      || composer.attachments !== edit.draft.attachments
    ) return;
    this.beginMessageEdit({ runId, messageId: edit.messageId, content });
  }

  selectRun(nextRunId: string | null, notify = true) {
    this.update((current) => {
      if (current.selectedRunId === nextRunId) return current;
      const prevKey = current.selectedRunId ?? NEW_CONVERSATION_DRAFT_KEY;
      const nextKey = nextRunId ?? NEW_CONVERSATION_DRAFT_KEY;
      const nextDraft = current.composerDraftsByRun[nextKey]
        ?? (nextKey === NEW_CONVERSATION_DRAFT_KEY
          ? { ...EMPTY_COMPOSER_DRAFT, selection: { ...this.newConversationSelection } }
          : EMPTY_COMPOSER_DRAFT);
      const drafts: Record<string, ComposerDraft> = { ...current.composerDraftsByRun };
      const hasContent = current.command.length > 0
        || current.commandCursor !== 0
        || current.mentionIndex !== 0
        || current.attachments.length > 0
        || (current.composerDraftsByRun[prevKey]?.dirtySelectionFields.length ?? 0) > 0;
      // A clean, server-hydrated selection is still the session's compound
      // composer state. Keep it in memory so switching back restores the
      // model/effort/worker atomically instead of flashing the generic new-run
      // defaults until the hydration effect runs again.
      if (hasContent || current.composerDraftsByRun[prevKey]) {
        drafts[prevKey] = {
          command: current.command,
          commandCursor: current.commandCursor,
          mentionIndex: current.mentionIndex,
          attachments: current.attachments,
          selection: this.activeSelection(current),
          dirtySelectionFields: current.composerDraftsByRun[prevKey]?.dirtySelectionFields ?? [],
          serverSelectionVersion: current.composerDraftsByRun[prevKey]?.serverSelectionVersion ?? null,
        };
      } else {
        delete drafts[prevKey];
      }
      if (!current.composerDraftsByRun[nextKey]) {
        delete drafts[nextKey];
      }
      return {
        ...current,
        selectedRunId: nextRunId,
        composerDraftsByRun: drafts,
        command: nextDraft.command,
        commandCursor: nextDraft.commandCursor,
        mentionIndex: nextDraft.mentionIndex,
        attachments: nextDraft.attachments,
        selectedCliAgent: nextDraft.selection.worker,
        selectedWorkerAccountId: nextDraft.selection.accountId,
        selectedModel: nextDraft.selection.model,
        selectedEffort: nextDraft.selection.effort,
        selectedPermissionMode: nextDraft.selection.permissionMode ?? "",
        hydratedRunSelectionId: nextRunId && nextDraft.serverSelectionVersion ? nextRunId : null,
      };
    }, notify);
  }

  setRenamingRunId(runId: string | null) {
    this.patch((current) => current.renamingRunId === runId
      ? {}
      : { renamingRunId: runId, renameDialogRevision: current.renameDialogRevision + 1 });
  }

  setMovingRunId(runId: string | null) {
    this.patch((current) => current.movingRunId === runId
      ? {}
      : { movingRunId: runId, moveDialogRevision: current.moveDialogRevision + 1 });
  }

  revealMoreProjectSessions(projectPath: string) {
    this.setKey("visibleProjectSessionCounts", (current) => ({
      ...current,
      [projectPath]: (current[projectPath] ?? PROJECT_SESSION_DISPLAY_BATCH_SIZE) + PROJECT_SESSION_DISPLAY_BATCH_SIZE,
    }));
  }

  resetProjectSessionDisplayLimit(projectPath: string) {
    this.setKey("visibleProjectSessionCounts", (current) => {
      if (!(projectPath in current)) {
        return current;
      }

      const next = { ...current };
      delete next[projectPath];
      return next;
    });
  }

  setProjectExpanded(projectPath: string, expanded: boolean) {
    this.setKey("collapsedProjectPaths", (current) => {
      const next = new Set(current);
      if (expanded) {
        if (!next.has(projectPath)) return current;
        next.delete(projectPath);
      } else {
        if (next.has(projectPath)) return current;
        next.add(projectPath);
      }
      return next;
    });
  }

  collapseProjects(projectPaths: string[]) {
    if (projectPaths.length === 0) return;

    this.update((current) => {
      const collapsedProjectPaths = new Set(current.collapsedProjectPaths);
      let changed = false;
      for (const projectPath of projectPaths) {
        if (!collapsedProjectPaths.has(projectPath)) {
          collapsedProjectPaths.add(projectPath);
          changed = true;
        }
      }

      if (!changed) return current;

      const visibleProjectSessionCounts = { ...current.visibleProjectSessionCounts };
      for (const projectPath of projectPaths) {
        delete visibleProjectSessionCounts[projectPath];
      }

      return {
        ...current,
        collapsedProjectPaths,
        visibleProjectSessionCounts,
      };
    });
  }

  /**
   * Runtime errors are stamped with `occurredAt` when first added. A fresh
   * occurrence of an error the user previously closed shows again, because it
   * is a new failure rather than the one they dismissed.
   */
  setRuntimeErrors(value: StateUpdate<AppErrorDescriptor[]>) {
    this.update((current) => {
      const next = typeof value === "function" ? value(current.runtimeErrors) : value;
      const now = Date.now();
      let dismissedErrorKeys = current.dismissedErrorKeys;
      const runtimeErrors = next.map((error) => {
        if (error.occurredAt !== undefined) {
          return error;
        }
        const key = appErrorKey(error);
        if (dismissedErrorKeys.has(key)) {
          dismissedErrorKeys = new Set(dismissedErrorKeys);
          dismissedErrorKeys.delete(key);
        }
        return { ...error, occurredAt: now };
      });
      return { ...current, runtimeErrors, dismissedErrorKeys };
    });
  }

  dismissAppError(key: string) {
    this.update((current) => {
      const dismissedErrorKeys = new Set(current.dismissedErrorKeys);
      dismissedErrorKeys.add(key);
      return {
        ...current,
        dismissedErrorKeys,
        runtimeErrors: current.runtimeErrors.filter((error) => appErrorKey(error) !== key),
      };
    });
  }

  createSetter<TKey extends keyof HomeUiState>(key: TKey) {
    return (value: StateUpdate<HomeUiState[TKey]>) => {
      this.setKey(key, value);
    };
  }
}

export const homeUiStateManager = new HomeUiStateManager();

export const homeUiSetters = {
  setCommand: homeUiStateManager.createSetter("command"),
  setThemeMode: homeUiStateManager.createSetter("themeMode"),
  setShowSettings: (value: StateUpdate<boolean>) => {
    homeUiStateManager.patch((current) => {
      const showSettings = typeof value === "function" ? value(current.showSettings) : value;
      return { showSettings, settingsMenuOpen: !showSettings || current.settingsMenuOpen };
    });
  },
  setShowOnboarding: homeUiStateManager.createSetter("showOnboarding"),
  setShowPairDeviceDialog: homeUiStateManager.createSetter("showPairDeviceDialog"),
  setShowExternalSessionsPicker: homeUiStateManager.createSetter("showExternalSessionsPicker"),
  setActiveSettingsTab: (value: StateUpdate<SettingsTab>) => {
    homeUiStateManager.patch((current) => ({
      activeSettingsTab: typeof value === "function" ? value(current.activeSettingsTab) : value,
      settingsMenuOpen: false,
    }));
  },
  setApiKeys: homeUiStateManager.createSetter("apiKeys"),
  setShowFolderPicker: homeUiStateManager.createSetter("showFolderPicker"),
  setSelectedRunId: (value: string | null) => {
    goalPlanManager.switchRun(value);
    homeUiStateManager.selectRun(value);
  },
  adoptSelectionForCreatedRun: (runId: string) => homeUiStateManager.adoptSelectionForCreatedRun(runId),
  setLeftSidebarOpen: homeUiStateManager.createSetter("leftSidebarOpen"),
  setLeftSidebarWidth: homeUiStateManager.createSetter("leftSidebarWidth"),
  setRightSidebarOpen: homeUiStateManager.createSetter("rightSidebarOpen"),
  setRightSidebarWidth: homeUiStateManager.createSetter("rightSidebarWidth"),
  setIsResizingLeftSidebar: homeUiStateManager.createSetter("isResizingLeftSidebar"),
  setIsResizingRightSidebar: homeUiStateManager.createSetter("isResizingRightSidebar"),
  setTerminalPanelOpen: homeUiStateManager.createSetter("terminalPanelOpen"),
  setTerminalPanelWidth: homeUiStateManager.createSetter("terminalPanelWidth"),
  setIsResizingTerminalPanel: homeUiStateManager.createSetter("isResizingTerminalPanel"),
  setMobileNavOpen: homeUiStateManager.createSetter("mobileNavOpen"),
  setMobileWorkersOpen: homeUiStateManager.createSetter("mobileWorkersOpen"),
  setMobileTerminalOpen: homeUiStateManager.createSetter("mobileTerminalOpen"),
  setSearchQuery: homeUiStateManager.createSetter("searchQuery"),
  setDraftProjectPath: homeUiStateManager.createSetter("draftProjectPath"),
  setCommandCursor: homeUiStateManager.createSetter("commandCursor"),
  setMentionIndex: homeUiStateManager.createSetter("mentionIndex"),
  setReadMarkers: homeUiStateManager.createSetter("readMarkers"),
  setCollapsedProjectPaths: homeUiStateManager.createSetter("collapsedProjectPaths"),
  setProjectExpanded: (projectPath: string, expanded: boolean) => homeUiStateManager.setProjectExpanded(projectPath, expanded),
  collapseProjects: (projectPaths: string[]) => homeUiStateManager.collapseProjects(projectPaths),
  setVisibleProjectSessionCounts: homeUiStateManager.createSetter("visibleProjectSessionCounts"),
  revealMoreProjectSessions: (projectPath: string) => homeUiStateManager.revealMoreProjectSessions(projectPath),
  resetProjectSessionDisplayLimit: (projectPath: string) => homeUiStateManager.resetProjectSessionDisplayLimit(projectPath),
  setRenamingRunId: (value: string | null) => homeUiStateManager.setRenamingRunId(value),
  setRenameValue: homeUiStateManager.createSetter("renameValue"),
  setRenameSource: homeUiStateManager.createSetter("renameSource"),
  setMovingRunId: (value: string | null) => homeUiStateManager.setMovingRunId(value),
  setMoveRunProjectPath: homeUiStateManager.createSetter("moveRunProjectPath"),
  setExpandedDirectMessageIds: homeUiStateManager.createSetter("expandedDirectMessageIds"),
  setRouteReady: homeUiStateManager.createSetter("routeReady"),
  setHasReceivedInitialEventStreamPayload: homeUiStateManager.createSetter("hasReceivedInitialEventStreamPayload"),
  setSelectedCliAgent: (value: StateUpdate<ComposerWorkerOption>) => homeUiStateManager.setComposerSelectionField("worker", value),
  setSelectedWorkerAccountId: (value: StateUpdate<string>) => homeUiStateManager.setComposerSelectionField("accountId", value),
  setSelectedModel: (value: StateUpdate<string>) => homeUiStateManager.setComposerSelectionField("model", value),
  setSelectedEffort: (value: StateUpdate<string>) => homeUiStateManager.setComposerSelectionField("effort", value),
  setSelectedPermissionMode: (value: StateUpdate<string>) => homeUiStateManager.setComposerSelectionField("permissionMode", value),
  initializeComposerSelection: <TKey extends ComposerSelectionField>(field: TKey, value: StateUpdate<ComposerSelection[TKey]>) => homeUiStateManager.setComposerSelectionField(field, value, { userEdited: false }),
  hydrateComposerSelection: (args: Parameters<HomeUiStateManager["hydrateComposerSelection"]>[0]) => homeUiStateManager.hydrateComposerSelection(args),
  setHydratedRunSelectionId: homeUiStateManager.createSetter("hydratedRunSelectionId"),
  setAttachments: homeUiStateManager.createSetter("attachments"),
  setComposerDraft: (patch: Partial<ComposerDraft>) => homeUiStateManager.setComposerDraft(patch),
  addAttachmentFiles: (files: File[]) => homeUiStateManager.addAttachmentFiles(files),
  addPastedImages: (files: File[]) => homeUiStateManager.addPastedImages(files),
  removeAttachment: (id: string) => homeUiStateManager.removeAttachment(id),
  clearAttachments: () => homeUiStateManager.clearAttachments(),
  setPairTokenFromUrl: homeUiStateManager.createSetter("pairTokenFromUrl"),
  setAuthError: homeUiStateManager.createSetter("authError"),
  setPairRedeemError: homeUiStateManager.createSetter("pairRedeemError"),
  setPairRedeemAttempted: homeUiStateManager.createSetter("pairRedeemAttempted"),
  setRuntimeErrors: (value: StateUpdate<AppErrorDescriptor[]>) => homeUiStateManager.setRuntimeErrors(value),
  dismissAppError: (key: string) => homeUiStateManager.dismissAppError(key),
  setSettingsDiagnostics: homeUiStateManager.createSetter("settingsDiagnostics"),
  setConversationSidebarTab: homeUiStateManager.createSetter("conversationSidebarTab"),
  setDeletingRun: homeUiStateManager.createSetter("deletingRun"),
};

export type HomePendingCreatedConversationSnapshots = Map<string, CreatedConversationSnapshot>;
export type HomePendingSentConversationMessages = Map<string, MessageRecord>;
