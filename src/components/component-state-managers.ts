import { StateManager, type StateUpdate } from "@/lib/state-manager";
import { safeSetBrowserStorageItem } from "@/lib/browser-storage";

export const loginShellManager = new class extends StateManager<{ password: string }> {
  constructor() {
    super({ password: "" });
  }

  setPassword = (password: string) => this.setKey("password", password);
}();

type FolderPickerState = {
  currentPath: string;
  search: string;
  isCreatingDirectory: boolean;
  creationParentPath: string | null;
  creationOperationId: number | null;
  newFolderName: string;
};

export const folderPickerManager = new class extends StateManager<FolderPickerState> {
  private creationOperationSequence = 0;

  constructor() {
    super({
      currentPath: "",
      search: "",
      isCreatingDirectory: false,
      creationParentPath: null,
      creationOperationId: null,
      newFolderName: "",
    });
  }

  setSearch = (search: string) => this.setKey("search", search);

  setNewFolderName = (newFolderName: string) => this.setKey("newFolderName", newFolderName);

  startDirectoryCreation = (creationParentPath: string) => {
    const creationOperationId = ++this.creationOperationSequence;
    this.patch({
      isCreatingDirectory: true,
      creationParentPath,
      creationOperationId,
      newFolderName: "",
    });
    return creationOperationId;
  };

  cancelDirectoryCreation = () => this.patch({
    isCreatingDirectory: false,
    creationParentPath: null,
    creationOperationId: null,
    newFolderName: "",
  });

  completeDirectoryCreation = (
    creationOperationId: number,
    creationParentPath: string,
    currentPath: string,
  ) => this.patch((current) => (
    current.isCreatingDirectory
      && current.creationOperationId === creationOperationId
      && current.creationParentPath === creationParentPath
      ? {
          currentPath,
          search: "",
          isCreatingDirectory: false,
          creationParentPath: null,
          creationOperationId: null,
          newFolderName: "",
        }
      : {}
  ));

  navigate = (currentPath: string) => this.patch({
    currentPath,
    search: "",
    isCreatingDirectory: false,
    creationParentPath: null,
    creationOperationId: null,
    newFolderName: "",
  });
}();

export const fileAttachmentPickerManager = new class extends StateManager<{ search: string; selectedFiles: string[] }> {
  constructor() {
    super({ search: "", selectedFiles: [] });
  }

  setSearch = (search: string) => this.setKey("search", search);

  reset = () => this.patch({ search: "", selectedFiles: [] });

  toggleFile = (filePath: string) => this.setKey("selectedFiles", (current) =>
    current.includes(filePath)
      ? current.filter((candidate) => candidate !== filePath)
      : [...current, filePath]
  );
}();

export type AttachmentImagePreview = {
  url: string;
  name: string;
  size: number;
};

export const attachmentImagePreviewManager = new class extends StateManager<{ images: AttachmentImagePreview[]; index: number }> {
  constructor() {
    super({ images: [], index: 0 });
  }

  /** `gallery` holds the images shown beside this one, which the viewer can move between. */
  open = (preview: AttachmentImagePreview, gallery: AttachmentImagePreview[] = [preview]) =>
    this.patch({ images: gallery, index: Math.max(0, gallery.findIndex((image) => image.url === preview.url)) });

  select = (index: number) => this.setKey("index", index);

  close = () => this.patch({ images: [], index: 0 });
}();

export type PairingState<TPairing, TStatus> = {
  pairing: TPairing | null;
  pairingStatus: TStatus | null;
  qrDataUrl: string | null;
  isLoading: boolean;
  isActivating: boolean;
  error: string | null;
  copyNotice: string | null;
  nowMs: number;
};

function pairingIdentifier(pairing: unknown) {
  if (!pairing || typeof pairing !== "object") {
    return null;
  }
  const candidate = pairing as { pairingId?: unknown; id?: unknown };
  return typeof candidate.pairingId === "string"
    ? candidate.pairingId
    : typeof candidate.id === "string"
      ? candidate.id
      : null;
}

export class PairDeviceStateManager extends StateManager<PairingState<unknown, string>> {
  private statusPollSeq = 0;
  private activeStatusPoll: { pairingId: string; requestId: number } | null = null;

  constructor() {
    super({
      pairing: null,
      pairingStatus: null,
      qrDataUrl: null,
      isLoading: false,
      isActivating: false,
      error: null,
      copyNotice: null,
      nowMs: Date.now(),
    });
  }

  patchIfCurrentPairing = (
    pairingId: string,
    patch: Partial<PairingState<unknown, string>> | ((current: PairingState<unknown, string>) => Partial<PairingState<unknown, string>>),
  ) => this.patch((current) => (
    pairingIdentifier(current.pairing) === pairingId
      ? typeof patch === "function"
        ? patch(current)
        : patch
      : {}
  ));

  beginStatusPoll = (pairingId: string) => {
    const requestId = ++this.statusPollSeq;
    this.activeStatusPoll = pairingIdentifier(this.getSnapshot().pairing) === pairingId
      ? { pairingId, requestId }
      : null;
    return requestId;
  };

  patchIfCurrentStatusPoll = (
    pairingId: string,
    requestId: number,
    patch: Partial<PairingState<unknown, string>> | ((current: PairingState<unknown, string>) => Partial<PairingState<unknown, string>>),
  ) => this.patch((current) => (
    pairingIdentifier(current.pairing) === pairingId
      && this.activeStatusPoll?.pairingId === pairingId
      && this.activeStatusPoll.requestId === requestId
      ? typeof patch === "function"
        ? patch(current)
        : patch
      : {}
  ));

  reset = () => this.patch({
    pairing: null,
    pairingStatus: null,
    qrDataUrl: null,
    isActivating: false,
    error: null,
    copyNotice: null,
  });
}

export const pairDeviceManager = new PairDeviceStateManager();

export const planningArtifactsManager = new class extends StateManager<{ selectedPlanPath: string | null }> {
  constructor() {
    super({ selectedPlanPath: null });
  }

  setSelectedPlanPath = (selectedPlanPath: string | null) => this.setKey("selectedPlanPath", selectedPlanPath);
}();

const FILE_VIEWER_RENDER_MARKDOWN_STORAGE_KEY = "omni-file-viewer-render-markdown";
const FILE_VIEWER_RENDER_HTML_STORAGE_KEY = "omni-file-viewer-render-html";

export type SitePreviewWidth = "fill" | "tablet" | "phone";

/** Pixel widths of the fixed site preview presets; `fill` uses the panel width. */
export const SITE_PREVIEW_WIDTH_PX: Record<Exclude<SitePreviewWidth, "fill">, number> = {
  tablet: 834,
  phone: 390,
};

/** What the browser made of an image the viewer handed it, once it settled. */
export type FileViewerImageState = {
  width: number;
  height: number;
  failed: boolean;
};

export class FileViewerPanelManager extends StateManager<{
  wordWrap: boolean;
  renderMarkdown: boolean;
  renderHtml: boolean;
  sitePreviewWidth: SitePreviewWidth;
  /** Bumped per document to reload its site preview frame. */
  sitePreviewReloadByKey: Record<string, number>;
  actualSize: boolean;
  imageByKey: Record<string, FileViewerImageState>;
  videoFailedByKey: Record<string, boolean>;
}> {
  constructor() {
    super({
      wordWrap: true,
      renderMarkdown: true,
      renderHtml: true,
      sitePreviewWidth: "fill",
      sitePreviewReloadByKey: {},
      actualSize: false,
      imageByKey: {},
      videoFailedByKey: {},
    });
  }

  hydrateFromLocalStorage() {
    if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
      return;
    }
    const stored = window.localStorage.getItem(FILE_VIEWER_RENDER_MARKDOWN_STORAGE_KEY);
    if (stored === "true" || stored === "false") {
      this.setKey("renderMarkdown", stored === "true");
    }
    const storedHtml = window.localStorage.getItem(FILE_VIEWER_RENDER_HTML_STORAGE_KEY);
    if (storedHtml === "true" || storedHtml === "false") {
      this.setKey("renderHtml", storedHtml === "true");
    }
  }

  toggleRenderHtml = () => {
    this.setKey("renderHtml", (current) => {
      const next = !current;
      if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
        safeSetBrowserStorageItem(window.localStorage, FILE_VIEWER_RENDER_HTML_STORAGE_KEY, String(next));
      }
      return next;
    });
  };

  setSitePreviewWidth = (width: SitePreviewWidth) => this.setKey("sitePreviewWidth", width);

  reloadSitePreview = (key: string) => this.setKey("sitePreviewReloadByKey", (current) => (
    { ...current, [key]: (current[key] ?? 0) + 1 }
  ));

  setWordWrap = (wordWrap: boolean) => this.setKey("wordWrap", wordWrap);

  toggleWordWrap = () => this.setKey("wordWrap", (current) => !current);

  toggleRenderMarkdown = () => {
    this.setKey("renderMarkdown", (current) => {
      const next = !current;
      if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
        safeSetBrowserStorageItem(window.localStorage, FILE_VIEWER_RENDER_MARKDOWN_STORAGE_KEY, String(next));
      }
      return next;
    });
  };

  toggleActualSize = () => this.setKey("actualSize", (current) => !current);

  markVideoFailed = (key: string) => this.setKey("videoFailedByKey", (current) => (
    current[key] ? current : { ...current, [key]: true }
  ));

  markImageLoaded = (key: string, width: number, height: number) => this.setKey("imageByKey", (current) => (
    current[key]?.width === width && current[key]?.height === height && !current[key]?.failed
      ? current
      : { ...current, [key]: { width, height, failed: false } }
  ));

  markImageFailed = (key: string) => this.setKey("imageByKey", (current) => (
    current[key]?.failed
      ? current
      : { ...current, [key]: { width: 0, height: 0, failed: true } }
  ));

  /** Drop a remembered result so a refetched image is measured again. */
  forgetImage = (key: string) => this.setKey("imageByKey", (current) => {
    if (!(key in current)) {
      return current;
    }
    const { [key]: _removed, ...rest } = current;
    return rest;
  });
}

export const fileViewerPanelManager = new FileViewerPanelManager();

export const conversationMainManager = new class extends StateManager<{
  fullOutputOpenByMessageId: Record<string, boolean>;
  runLogOpenByRunId: Record<string, boolean>;
  hasOutputBelow: boolean;
}> {
  constructor() {
    super({ fullOutputOpenByMessageId: {}, runLogOpenByRunId: {}, hasOutputBelow: false });
  }

  setFullOutputOpen = (messageId: string, open: boolean) => this.setKey("fullOutputOpenByMessageId", (current) => ({
    ...current,
    [messageId]: open,
  }));

  setRunLogOpen = (runId: string, open: boolean) => this.setKey("runLogOpenByRunId", (current) => ({
    ...current,
    [runId]: open,
  }));

  setHasOutputBelow = (hasOutputBelow: boolean) => this.update((current) => (
    current.hasOutputBelow === hasOutputBelow
      ? current
      : { ...current, hasOutputBelow }
  ));
}();

export class ConversationCopyNoticeManager extends StateManager<{ copiedMessageId: string | null }> {
  private clearTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    super({ copiedMessageId: null });
  }

  showCopiedMessage = (messageId: string) => {
    if (this.clearTimer) {
      clearTimeout(this.clearTimer);
    }

    this.setKey("copiedMessageId", messageId);
    this.clearTimer = setTimeout(() => {
      this.clearCopiedMessage(messageId);
    }, 1_800);
  };

  clearCopiedMessage = (messageId: string) => {
    if (this.getSnapshot().copiedMessageId !== messageId) {
      return;
    }

    this.setKey("copiedMessageId", null);
  };
}

export const conversationCopyNoticeManager = new ConversationCopyNoticeManager();

/** Which rendered markdown block (quote or code) last had its own text copied. */
export class MarkdownBlockCopyManager extends StateManager<{ copiedBlockId: string | null }> {
  private clearTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    super({ copiedBlockId: null });
  }

  copyBlock = async (blockId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
    } catch (error) {
      console.error("Copy markdown block failed:", error);
      return;
    }

    if (this.clearTimer) {
      clearTimeout(this.clearTimer);
    }
    this.setKey("copiedBlockId", blockId);
    this.clearTimer = setTimeout(() => {
      if (this.getSnapshot().copiedBlockId === blockId) {
        this.setKey("copiedBlockId", null);
      }
    }, 1_800);
  };
}

export const markdownBlockCopyManager = new MarkdownBlockCopyManager();

export const workersSidebarManager = new class extends StateManager<{
  activeTab: "active" | "finished";
  focusedWorkerId: string | null;
}> {
  constructor() {
    super({ activeTab: "active", focusedWorkerId: null });
  }

  setActiveTab = (activeTab: "active" | "finished") => this.patch({ activeTab, focusedWorkerId: null });

  setFocusedWorker = (focusedWorkerId: string | null) => this.setKey("focusedWorkerId", focusedWorkerId);

  toggleFocusedWorker = (workerId: string) => this.setKey("focusedWorkerId", (current) => current === workerId ? null : workerId);
}();

export const workerCardManager = new class extends StateManager<{
  openByWorkerId: Record<string, boolean>;
  permissionOpenByWorkerId: Record<string, boolean>;
  elicitationOpenByWorkerId: Record<string, boolean>;
  elicitationDraftsByKey: Record<string, string>;
  terminalProcessesOpenByWorkerId: Record<string, boolean>;
}> {
  constructor() {
    super({
      openByWorkerId: {},
      permissionOpenByWorkerId: {},
      elicitationOpenByWorkerId: {},
      elicitationDraftsByKey: {},
      terminalProcessesOpenByWorkerId: {},
    });
  }

  setOpen = (workerId: string, open: boolean) => this.setKey("openByWorkerId", (current) => ({
    ...current,
    [workerId]: open,
  }));

  togglePermission = (workerId: string) => this.setKey("permissionOpenByWorkerId", (current) => ({
    ...current,
    [workerId]: !current[workerId],
  }));

  closePermission = (workerId: string) => this.setKey("permissionOpenByWorkerId", (current) => ({
    ...current,
    [workerId]: false,
  }));

  toggleElicitation = (workerId: string) => this.setKey("elicitationOpenByWorkerId", (current) => ({
    ...current,
    [workerId]: !current[workerId],
  }));

  closeElicitation = (workerId: string) => this.setKey("elicitationOpenByWorkerId", (current) => ({
    ...current,
    [workerId]: false,
  }));

  /**
   * Pending sessionStorage writes, flushed off the interaction path.
   *
   * `sessionStorage.setItem` is synchronous and can hit disk. Doing it inline
   * meant every keystroke and every option click in an elicitation form paid
   * for a storage write *before* the state update that repaints the control,
   * which showed up as input lag. The in-memory draft is the source of truth
   * for rendering; storage is only a reload-survival backup, so it can lag by
   * a frame.
   */
  private pendingElicitationDraftWrites = new Map<string, string>();
  private elicitationDraftFlushHandle: ReturnType<typeof setTimeout> | null = null;

  private scheduleElicitationDraftFlush() {
    if (this.elicitationDraftFlushHandle !== null || typeof window === "undefined") {
      return;
    }
    this.elicitationDraftFlushHandle = setTimeout(() => {
      this.elicitationDraftFlushHandle = null;
      this.flushElicitationDraftWrites();
    }, 0);
  }

  flushElicitationDraftWrites = () => {
    if (typeof window === "undefined" || this.pendingElicitationDraftWrites.size === 0) {
      return;
    }
    for (const [key, value] of this.pendingElicitationDraftWrites) {
      window.sessionStorage.setItem(`omniharness:elicitation:${key}`, value);
    }
    this.pendingElicitationDraftWrites.clear();
  };

  setElicitationDraft = (key: string, value: string) => {
    this.pendingElicitationDraftWrites.set(key, value);
    this.scheduleElicitationDraftFlush();
    this.setKey("elicitationDraftsByKey", (current) => ({
      ...current,
      [key]: value,
    }));
  };

  readElicitationDraft = (key: string) => {
    const current = this.getSnapshot().elicitationDraftsByKey[key];
    if (current !== undefined) return current;
    return typeof window === "undefined"
      ? ""
      : window.sessionStorage.getItem(`omniharness:elicitation:${key}`) ?? "";
  };

  clearElicitationDrafts = (prefix: string) => this.setKey("elicitationDraftsByKey", (current) => {
    const next = { ...current };
    for (const key of Object.keys(next)) {
      if (key.startsWith(prefix)) {
        delete next[key];
      }
    }
    // Drop queued writes for this prefix first, or a deferred flush would
    // rewrite a draft that was just cleared.
    for (const key of [...this.pendingElicitationDraftWrites.keys()]) {
      if (key.startsWith(prefix)) {
        this.pendingElicitationDraftWrites.delete(key);
      }
    }
    if (typeof window !== "undefined") {
      const storagePrefix = `omniharness:elicitation:${prefix}`;
      for (let index = window.sessionStorage.length - 1; index >= 0; index -= 1) {
        const key = window.sessionStorage.key(index);
        if (key?.startsWith(storagePrefix)) window.sessionStorage.removeItem(key);
      }
    }
    return next;
  });

  setTerminalProcessesOpen = (workerId: string, open: boolean) => this.setKey("terminalProcessesOpenByWorkerId", (current) => ({
    ...current,
    [workerId]: open,
  }));
}();

export const terminalUiManager = new class extends StateManager<{
  toolDetailsOpenById: Record<string, boolean>;
  toolGroupOpenById: Record<string, boolean>;
  toolOutputExpandedById: Record<string, boolean>;
  thoughtOpenById: Record<string, boolean>;
  workSummaryOpenById: Record<string, boolean>;
  generatedImageIndexByGalleryId: Record<string, number>;
}> {
  constructor() {
    super({
      toolDetailsOpenById: {},
      toolGroupOpenById: {},
      toolOutputExpandedById: {},
      thoughtOpenById: {},
      workSummaryOpenById: {},
      generatedImageIndexByGalleryId: {},
    });
  }

  setToolDetailsOpen = (id: string, open: boolean) => this.setKey("toolDetailsOpenById", (current) => ({
    ...current,
    [id]: open,
  }));

  setToolGroupOpen = (id: string, open: boolean) => this.setKey("toolGroupOpenById", (current) => ({
    ...current,
    [id]: open,
  }));

  setToolOutputExpanded = (id: string, expanded: boolean) => this.setKey("toolOutputExpandedById", (current) => ({
    ...current,
    [id]: expanded,
  }));

  setThoughtOpen = (id: string, open: StateUpdate<boolean>) => this.setKey("thoughtOpenById", (current) => ({
    ...current,
    [id]: typeof open === "function" ? (open as (value: boolean) => boolean)(current[id] ?? false) : open,
  }));

  setWorkSummaryOpen = (id: string, open: boolean) => this.setKey("workSummaryOpenById", (current) => ({
    ...current,
    [id]: open,
  }));

  setGeneratedImageIndex = (galleryId: string, index: number, imageCount: number) => this.setKey(
    "generatedImageIndexByGalleryId",
    (current) => ({
      ...current,
      [galleryId]: Math.max(0, Math.min(index, Math.max(0, imageCount - 1))),
    }),
  );
}();
