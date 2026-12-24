import { lazy, memo, Suspense, useCallback, useSyncExternalStore, type CSSProperties, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { ArrowLeftRight, Bug, ChevronDown, FolderGit2, FolderOpen, GitBranch, GitCommitHorizontal, Menu, MoreHorizontal, PanelLeft, Pencil, Pin, PinOff, RotateCw, SquareTerminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ButtonGroup } from "@/components/ui/button-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { requestBugDropOpen } from "@/components/BugDropBootstrap";
import { sideWindowManager } from "@/interface/home/SideWindowManager";
import { PRODUCT_NAME } from "@/interface/home/constants";
import { mobileConversationSwipeManager, type MobileDrawerDragSnapshot } from "@/interface/home/MobileConversationSwipeManager";
import type { ProjectDropPlacement } from "@/interface/home/utils";
import type { ConversationSidebarTab, MessageRecord, RunRecord, SidebarGroup, SidebarRun } from "@/interface/home/types";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useIsCompactLayout } from "@/hooks/use-mobile";
import type { PinnedItemsSnapshot } from "@/interface/runners/PinnedItemsManager";
import { useOptionalRunnerRegistryContext } from "@/interface/runners/RunnerRegistryProvider";
import type { RunnerRegistrySnapshot } from "@/interface/runners/RunnerRegistry";
import { StateManager } from "@/lib/state-manager";
import { useManagerSelector } from "@/lib/use-manager-snapshot";
import { getVisualViewportDialogStyle, useVisualViewportSnapshot } from "@/hooks/use-visual-viewport";
import { ConversationSidebar, type ProjectPresetCommandMenuItem } from "./ConversationSidebar";
import { RunWorkspaceBadge, resolveRunWorkspace } from "./RunWorkspaceBadge";
import { ThemeModeToggle } from "./ThemeModeToggle";

const handleMobileDrawerRef = (node: HTMLDivElement | null) => {
  mobileConversationSwipeManager.setDrawerWidth(node?.offsetWidth ?? null);
};

const handleMobileDrawerOpenChangeComplete = (open: boolean) => {
  mobileConversationSwipeManager.handleDrawerOpenChangeComplete(open);
};

function getMobileDrawerStyles(drag: MobileDrawerDragSnapshot, open: boolean): { drawer?: CSSProperties; overlay?: CSSProperties } {
  if (drag.phase === "dragging" && open) {
    return {
      drawer: {
        transform: `translateX(min(0px, calc(${drag.offsetPx}px - 100%)))`,
        transition: "none",
        opacity: 1,
      },
      overlay: { opacity: drag.progress, transition: "none" },
    };
  }
  if (drag.phase === "closing" && !open) {
    return {
      drawer: { transform: "translateX(-100%)", opacity: 1 },
      overlay: { opacity: 0 },
    };
  }
  return {};
}

const subscribeMobileDrawerDrag = mobileConversationSwipeManager.subscribe;
const getMobileDrawerDragSnapshot = mobileConversationSwipeManager.getSnapshot;

// Owns the drag subscription so finger-tracking frames re-render only the
// sheet shell; `children` keeps its identity, so the sidebar list bails out.
function MobileNavSheetContent({ open, children }: { open: boolean; children: ReactNode }) {
  const drag = useSyncExternalStore(subscribeMobileDrawerDrag, getMobileDrawerDragSnapshot, getMobileDrawerDragSnapshot);
  if (!open && drag.phase !== "closing") {
    return null;
  }
  const styles = getMobileDrawerStyles(drag, open);
  return (
    <SheetContent
      ref={handleMobileDrawerRef}
      side="left"
      className="!w-[min(var(--omni-mobile-sidebar-width),calc(100vw-1rem))] p-0 lg:hidden"
      style={styles.drawer}
      overlayStyle={styles.overlay}
      showCloseButton={false}
    >
      {children}
    </SheetContent>
  );
}

const SideWindow = lazy(
  () => import("./SideWindow").then((m) => ({ default: m.SideWindow })),
);

const InteractiveTerminal = lazy(
  () => import("@/components/InteractiveTerminal").then((m) => ({ default: m.InteractiveTerminal })),
);

const NO_PINS = new StateManager<PinnedItemsSnapshot>({ projects: [], sessions: [], serverCount: 0 });
const NO_RUNNER_REGISTRY = new StateManager<RunnerRegistrySnapshot>({ activeRunnerId: null, connections: [], identityCollisions: [] });
const selectActiveRunnerId = (snapshot: RunnerRegistrySnapshot) => snapshot.activeRunnerId;

/**
 * Pin state for the session on screen, read from the same client-side pin
 * store the sidebar uses, so toggling it here and there stays in step.
 */
function useSelectedSessionPin(runId: string | null) {
  const runnerContext = useOptionalRunnerRegistryContext();
  const pins = runnerContext?.pins ?? null;
  const activeRunnerId = useManagerSelector(runnerContext?.registry ?? NO_RUNNER_REGISTRY, selectActiveRunnerId);
  const selectPinned = useCallback(
    (snapshot: PinnedItemsSnapshot) => Boolean(runId && activeRunnerId && snapshot.sessions.some(
      (entry) => entry.profileId === activeRunnerId && entry.runId === runId,
    )),
    [activeRunnerId, runId],
  );
  const pinned = useManagerSelector(pins ?? NO_PINS, selectPinned);
  const toggle = useCallback(() => {
    if (!pins || !activeRunnerId || !runId) return;
    void pins.setSessionPinned(activeRunnerId, runId, !pinned);
  }, [activeRunnerId, pinned, pins, runId]);
  return pins && activeRunnerId && runId ? { pinned, toggle } : null;
}

interface HomeHeaderProps {
  mobileNavOpen: boolean;
  setMobileNavOpen: (open: boolean) => void;
  leftSidebarOpen: boolean;
  setLeftSidebarOpen: (open: boolean) => void;
  filteredProjects: SidebarGroup[];
  activeProjects: SidebarGroup[];
  conversationSidebarTab: ConversationSidebarTab;
  setConversationSidebarTab: (tab: ConversationSidebarTab) => void;
  isHydratingConversations: boolean;
  searchQuery: string;
  setSearchQuery: (value: string) => void;
  selectedRunId: string | null;
  messages: MessageRecord[];
  readMarkers: Record<string, string>;
  collapsedProjectPaths: Set<string>;
  visibleProjectSessionCounts: Record<string, number>;
  onProjectOpenChange: (projectPath: string, open: boolean) => void;
  onReorderProjects: (draggedPath: string, targetPath: string, placement: ProjectDropPlacement) => void;
  onCollapseAllProjects: (projectPaths: string[]) => void;
  onShowMoreProjectSessions: (projectPath: string) => void;
  setShowSettings: Dispatch<SetStateAction<boolean>>;
  openOnboarding: () => void;
  openFolderPicker: () => void;
  startNewPlan: () => void;
  beginConversationInProject: (projectPath: string) => void;
  presetCommands: ProjectPresetCommandMenuItem[];
  runPresetCommand: (projectPath: string, presetCommandId: string) => void;
  isPresetCommandPending: boolean;
  onOpenProjectFiles: (projectPath: string) => void;
  handleRemoveProject: (pathToRemove: string) => void;
  selectRun: (runId: string) => void;
  renamingRunId: string | null;
  renameValue: string;
  renameSource: "sidebar" | "topbar" | null;
  renameError: string | null;
  setRenameValue: (value: string) => void;
  movingRunId: string | null;
  moveRunProjectPath: string;
  moveRunToProjectOptions: string[];
  setMoveRunProjectPath: (value: string) => void;
  startMovingRun: (run: SidebarRun) => void;
  confirmMoveRunToProject: () => void;
  cancelMovingRun: () => void;
  isMoveRunToProjectPending: boolean;
  startRenamingRun: (run: SidebarRun) => void;
  commitRenamingRun: (runId: string) => void;
  cancelRenamingRun: () => void;
  archiveRun: (run: SidebarRun) => void;
  deleteRun: (run: SidebarRun) => void;
  authEnabled: boolean;
  openPairDeviceDialog: () => void;
  logout: () => void;
  activeConversationCwd: string | null;
  selectedRun: RunRecord | null;
  workspaceSideWindowAvailable: boolean;
  projectRoot: string | null;
  workspaceRunnerId: string;
  themeMode: "day" | "night";
  setThemeMode: Dispatch<SetStateAction<"day" | "night">>;
  rightSidebarOpen: boolean;
  setRightSidebarOpen: (open: boolean) => void;
  terminalPanelOpen: boolean;
  setTerminalPanelOpen: (open: boolean) => void;
  mobileWorkersOpen: boolean;
  setMobileWorkersOpen: (open: boolean) => void;
  onCloseFileWorkspace: () => void;
  mobileTerminalOpen: boolean;
  setMobileTerminalOpen: (open: boolean) => void;
  onPrimaryCommit: () => void;
  onCommitNow: () => void;
  onCommitAndPushNow: () => void;
  autoCommitMilestonesEnabled: boolean;
  pushOnCommitEnabled: boolean;
  onAutoCommitMilestonesChange: (checked: boolean) => void;
  onPushOnCommitChange: (checked: boolean) => void;
  isAutoCommitChatPending: boolean;
  onForkSession: () => void;
  onForkSessionIntoWorktree: () => void;
  onForkSessionToDifferentCli: () => void;
  canForkSession: boolean;
  onReload: () => void;
  onOpenExternalSessions?: () => void;
}

/**
 * Memoized. Every SSE frame gave the shell a new state identity and re-rendered
 * this whole subtree even when nothing it displays had changed. Its props come
 * from `sharedSidebarProps`, whose callbacks are now stable, so the shallow
 * comparison actually holds.
 */
const HomeHeader = memo(function HomeHeader({
  mobileNavOpen,
  setMobileNavOpen,
  leftSidebarOpen,
  setLeftSidebarOpen,
  filteredProjects,
  activeProjects,
  conversationSidebarTab,
  setConversationSidebarTab,
  isHydratingConversations,
  searchQuery,
  setSearchQuery,
  selectedRunId,
  messages,
  readMarkers,
  collapsedProjectPaths,
  visibleProjectSessionCounts,
  onProjectOpenChange,
  onReorderProjects,
  onCollapseAllProjects,
  onShowMoreProjectSessions,
  setShowSettings,
  openOnboarding,
  openFolderPicker,
  startNewPlan,
  beginConversationInProject,
  presetCommands,
  runPresetCommand,
  isPresetCommandPending,
  onOpenProjectFiles,
  handleRemoveProject,
  selectRun,
  renamingRunId,
  renameValue,
  renameSource,
  renameError,
  setRenameValue,
  movingRunId,
  moveRunProjectPath,
  moveRunToProjectOptions,
  setMoveRunProjectPath,
  startMovingRun,
  confirmMoveRunToProject,
  cancelMovingRun,
  isMoveRunToProjectPending,
  startRenamingRun,
  commitRenamingRun,
  cancelRenamingRun,
  archiveRun,
  deleteRun,
  authEnabled,
  openPairDeviceDialog,
  logout,
  activeConversationCwd,
  selectedRun,
  workspaceSideWindowAvailable,
  projectRoot,
  workspaceRunnerId,
  themeMode,
  setThemeMode,
  rightSidebarOpen,
  setRightSidebarOpen,
  terminalPanelOpen,
  setTerminalPanelOpen,
  mobileWorkersOpen,
  setMobileWorkersOpen,
  onCloseFileWorkspace,
  mobileTerminalOpen,
  setMobileTerminalOpen,
  onPrimaryCommit,
  onCommitNow,
  onCommitAndPushNow,
  autoCommitMilestonesEnabled,
  pushOnCommitEnabled,
  onAutoCommitMilestonesChange,
  onPushOnCommitChange,
  isAutoCommitChatPending,
  onForkSession,
  onForkSessionIntoWorktree,
  onForkSessionToDifferentCli,
  canForkSession,
  onReload,
  onOpenExternalSessions,
}: HomeHeaderProps) {
  useI18nSnapshot();
  const isCompactLayout = useIsCompactLayout();
  const visualViewport = useVisualViewportSnapshot();
  const conversationTitle = selectedRun?.title?.trim() || "New conversation";
  const titleLabel = selectedRun ? conversationTitle : "";
  const isEditingTitle = Boolean(selectedRun && renamingRunId === selectedRun.id && renameSource === "topbar");
  // Below `lg` the inline input is too cramped to read what you type, so the
  // rename happens in a dialog instead.
  const isEditingTitleInline = isEditingTitle && !isCompactLayout;
  const isEditingTitleInDialog = isEditingTitle && isCompactLayout;
  const rootFolderLabel = activeConversationCwd
    ? activeConversationCwd.split(/[\\/]/).filter(Boolean).pop() || activeConversationCwd
    : "";
  // The branch/worktree lives in the commit menus rather than the top bar.
  const runWorkspace = resolveRunWorkspace(selectedRun, activeConversationCwd);
  const commitButtonLabel = pushOnCommitEnabled ? t("commit.menu.commitAndPushNow") : t("commit.menu.commitNow");
  const renameDialogStyle = getVisualViewportDialogStyle(visualViewport);
  const sessionPin = useSelectedSessionPin(selectedRun?.id ?? null);

  const beginTopBarTitleEdit = () => {
    if (!selectedRun) {
      return;
    }

    startRenamingRun({
      id: selectedRun.id,
      title: conversationTitle,
      path: activeConversationCwd || selectedRun.projectPath || "",
      status: selectedRun.status,
      createdAt: selectedRun.createdAt,
    });
  };

  const copyToClipboard = useCallback(async (value: string) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      console.error("Copy failed:", error);
    }
  }, []);

  const handleCopyWorkingDirectory = useCallback(() => {
    void copyToClipboard(activeConversationCwd || selectedRun?.projectPath || "");
  }, [copyToClipboard, activeConversationCwd, selectedRun?.projectPath]);

  const handleCopySessionId = useCallback(() => {
    void copyToClipboard(selectedRunId || "");
  }, [copyToClipboard, selectedRunId]);

  const handleCopyAsMarkdown = useCallback(() => {
    if (!selectedRun) return;
    const header = `# ${conversationTitle}\n`;
    const body = messages
      .filter((m) => m.runId === selectedRun.id && m.content?.trim())
      .map((m) => {
        const role = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : m.role;
        return `## ${role}\n\n${m.content}`;
      })
      .join("\n\n");
    void copyToClipboard(`${header}\n${body}`);
  }, [copyToClipboard, selectedRun, conversationTitle, messages]);

  const focusTitleInput = useCallback((node: HTMLInputElement | null) => {
    if (!node || !isEditingTitle) {
      return;
    }

    node.focus();
    node.select();
  }, [isEditingTitle]);

  const handleTitleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!selectedRun) {
      return;
    }

    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      commitRenamingRun(selectedRun.id);
    } else if (event.key === "Escape") {
      event.preventDefault();
      cancelRenamingRun();
    }
  };

  return (
  <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border/50 px-3 sm:px-4">
    <div className="flex min-w-0 items-center gap-2 sm:gap-3">
      {!leftSidebarOpen ? (
        <Button
          variant="ghost"
          size="icon"
          className="hidden h-8 w-8 text-muted-foreground transition-all duration-150 ease-out hover:text-foreground lg:inline-flex motion-reduce:transition-none"
          aria-label="Open conversations sidebar"
          title="Open conversations sidebar"
          onClick={() => setLeftSidebarOpen(true)}
        >
          <PanelLeft className="h-4 w-4" />
        </Button>
      ) : null}
      <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen} onOpenChangeComplete={handleMobileDrawerOpenChangeComplete}>
        <Button variant="ghost" size="icon" className="h-8 w-8 lg:hidden" aria-label="Open navigation" onClick={() => setMobileNavOpen(true)}>
          <Menu className="h-4 w-4" />
        </Button>
        <MobileNavSheetContent open={mobileNavOpen}>
          <SheetTitle className="sr-only">{PRODUCT_NAME}</SheetTitle>
          <ConversationSidebar
            runnerControlsMode="mobile"
            filteredProjects={filteredProjects as SidebarGroup[]}
            activeProjects={activeProjects as SidebarGroup[]}
            conversationSidebarTab={conversationSidebarTab}
            setConversationSidebarTab={setConversationSidebarTab}
            isHydratingConversations={isHydratingConversations}
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            selectedRunId={selectedRunId}
            messages={messages}
            readMarkers={readMarkers}
            collapsedProjectPaths={collapsedProjectPaths}
            visibleProjectSessionCounts={visibleProjectSessionCounts}
            onProjectOpenChange={onProjectOpenChange}
            onReorderProjects={onReorderProjects}
            onCollapseAllProjects={onCollapseAllProjects}
            onShowMoreProjectSessions={onShowMoreProjectSessions}
            setShowSettings={setShowSettings}
            openOnboarding={openOnboarding}
            openFolderPicker={openFolderPicker}
            startNewPlan={startNewPlan}
            beginConversationInProject={beginConversationInProject}
            presetCommands={presetCommands}
            runPresetCommand={runPresetCommand}
            isPresetCommandPending={isPresetCommandPending}
            onOpenProjectFiles={onOpenProjectFiles}
            handleRemoveProject={handleRemoveProject}
            selectRun={selectRun}
            renamingRunId={renamingRunId}
            renameValue={renameValue}
            renameSource={renameSource}
            renameError={renameError}
            setRenameValue={setRenameValue}
            movingRunId={movingRunId}
            moveRunProjectPath={moveRunProjectPath}
            moveRunToProjectOptions={moveRunToProjectOptions}
            setMoveRunProjectPath={setMoveRunProjectPath}
            startMovingRun={startMovingRun}
            confirmMoveRunToProject={confirmMoveRunToProject}
            cancelMovingRun={cancelMovingRun}
            isMoveRunToProjectPending={isMoveRunToProjectPending}
            startRenamingRun={startRenamingRun}
            commitRenamingRun={commitRenamingRun}
            cancelRenamingRun={cancelRenamingRun}
            archiveRun={archiveRun}
            deleteRun={deleteRun}
            authEnabled={authEnabled}
            openPairDeviceDialog={openPairDeviceDialog}
            logout={logout}
            themeMode={themeMode}
            setThemeMode={setThemeMode}
            onCollapse={() => setMobileNavOpen(false)}
            onOpenExternalSessions={onOpenExternalSessions}
          />
        </MobileNavSheetContent>
      </Sheet>

      <div className="flex min-w-0 items-center gap-2">
        {titleLabel || rootFolderLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            {titleLabel && selectedRun ? (
              isEditingTitleInline ? (
                <Input
                  ref={focusTitleInput}
                  aria-label="Edit conversation title"
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={handleTitleInputKeyDown}
                  aria-invalid={renameError ? true : undefined}
                  title={renameError ? t("session.rename.failed", { message: renameError }) : undefined}
                  className="h-8 w-[26rem] max-w-[calc(100vw-10rem)] rounded-md border-border/70 bg-background px-2 text-sm font-semibold"
                />
              ) : (
                <div className="group/title flex min-w-0 items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="Conversation title"
                    title={`${titleLabel} — tap to rename`}
                    className="min-w-0 truncate rounded-sm px-1 py-1.5 text-left text-sm font-semibold text-foreground lg:hidden"
                    onClick={beginTopBarTitleEdit}
                  >
                    {titleLabel}
                  </button>
                  <span
                    aria-label="Conversation title"
                    className="hidden min-w-0 max-w-[26rem] truncate px-1 text-sm font-semibold text-foreground lg:block"
                    title={titleLabel}
                  >
                    {titleLabel}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label="Edit conversation title"
                    title="Edit conversation title"
                    className="pointer-events-none hidden h-7 w-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-hover/title:pointer-events-auto group-hover/title:opacity-100 lg:inline-flex"
                    onClick={beginTopBarTitleEdit}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                </div>
              )
            ) : null}
            {rootFolderLabel ? (
              <span
                aria-label="Root repository folder"
                className="hidden max-w-[10rem] shrink-0 truncate font-mono text-[10px] text-muted-foreground lg:inline"
                title={activeConversationCwd || rootFolderLabel}
              >
                {rootFolderLabel}
              </span>
            ) : null}
            {selectedRun ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={(
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 shrink-0 text-muted-foreground hover:text-foreground"
                      aria-label={t("session.menu.label")}
                      title={t("session.menu.label")}
                    >
                      <MoreHorizontal className="h-3.5 w-3.5" />
                    </Button>
                  )}
                />
                <DropdownMenuContent align="start" className="w-60">
                  {sessionPin ? (
                    <>
                      <DropdownMenuItem onClick={sessionPin.toggle}>
                        {sessionPin.pinned ? <PinOff className="h-4 w-4" /> : <Pin className="h-4 w-4" />}
                        <span>{t(sessionPin.pinned ? "conversation.sidebar.unpinSession" : "conversation.sidebar.pinSession")}</span>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                    </>
                  ) : null}
                  <DropdownMenuItem onClick={handleCopyWorkingDirectory} disabled={!activeConversationCwd && !selectedRun.projectPath}>
                    <span>{t("session.menu.copyWorkingDirectory")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleCopySessionId} disabled={!selectedRunId}>
                    <span>{t("session.menu.copySessionId")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleCopyAsMarkdown}>
                    <span>{t("session.menu.copyAsMarkdown")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={onForkSession} disabled={!canForkSession}>
                    <GitBranch className="h-4 w-4" />
                    <span>{t("session.menu.forkSession")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onForkSessionIntoWorktree} disabled={!canForkSession}>
                    <FolderGit2 className="h-4 w-4" />
                    <span>{t("session.menu.forkIntoWorktree")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onForkSessionToDifferentCli} disabled={!canForkSession}>
                    <ArrowLeftRight className="h-4 w-4" />
                    <span>{t("session.menu.forkDifferentCli")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={onReload}>
                    <RotateCw className="h-4 w-4" />
                    <span>{t("session.menu.reload")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator className="sm:hidden" />
                  {runWorkspace ? (
                    <DropdownMenuLabel className="font-normal sm:hidden">
                      <RunWorkspaceBadge run={selectedRun} fallbackPath={activeConversationCwd} />
                    </DropdownMenuLabel>
                  ) : null}
                  <DropdownMenuItem onClick={onCommitNow} disabled={isAutoCommitChatPending} className="sm:hidden">
                    <GitCommitHorizontal className="h-4 w-4" />
                    <span>{t("commit.menu.commitNow")}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={onCommitAndPushNow} disabled={isAutoCommitChatPending} className="sm:hidden">
                    <GitCommitHorizontal className="h-4 w-4" />
                    <span>{t("commit.menu.commitAndPushNow")}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </div>
        ) : null}
        {selectedRun?.status === "cancelling" ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
            Cancelling
          </span>
        ) : null}
        {selectedRun ? (
          <Dialog
            open={isEditingTitleInDialog}
            onOpenChange={(open) => {
              if (!open) {
                cancelRenamingRun();
              }
            }}
          >
            <DialogContent
              className="max-h-[calc(100dvh-2rem)] overflow-y-auto"
              style={renameDialogStyle}
            >
              <DialogHeader>
                <DialogTitle>{t("session.rename.title")}</DialogTitle>
              </DialogHeader>
              <label className="grid gap-1.5 text-sm">
                <span className="font-medium">{t("session.rename.field")}</span>
                <Input
                  ref={focusTitleInput}
                  aria-label={t("session.rename.field")}
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                  onKeyDown={handleTitleInputKeyDown}
                  aria-invalid={renameError ? true : undefined}
                />
              </label>
              {renameError ? (
                <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">
                  {t("session.rename.failed", { message: renameError })}
                </p>
              ) : null}
              <DialogFooter>
                <Button type="button" variant="outline" onClick={cancelRenamingRun}>
                  {t("common.cancel")}
                </Button>
                <Button type="button" onClick={() => commitRenamingRun(selectedRun.id)}>
                  {t("common.save")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        ) : null}
      </div>
    </div>

    <div className="flex items-center gap-2">
      {selectedRunId ? (
        <ButtonGroup aria-label={t("commit.menu.label")} className="hidden sm:flex">
          <Button
            variant="ghost"
            size="icon-sm"
            className="h-8 w-8 text-muted-foreground hover:text-foreground"
            aria-label={commitButtonLabel}
            title={commitButtonLabel}
            onClick={onPrimaryCommit}
            disabled={isAutoCommitChatPending}
          >
            <GitCommitHorizontal className="h-3.5 w-3.5" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={(
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="h-8 w-7 text-muted-foreground hover:text-foreground"
                  aria-label={t("commit.menu.label")}
                  title={t("commit.menu.label")}
                  disabled={isAutoCommitChatPending}
                >
                  <ChevronDown className="h-3.5 w-3.5" />
                </Button>
              )}
            />
            <DropdownMenuContent align="end" className="w-64">
              {runWorkspace ? (
                <>
                  <DropdownMenuLabel className="font-normal">
                    <RunWorkspaceBadge run={selectedRun} fallbackPath={activeConversationCwd} />
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                </>
              ) : null}
              <DropdownMenuItem
                onClick={(event) => {
                  event.preventDefault();
                  onAutoCommitMilestonesChange(!autoCommitMilestonesEnabled);
                }}
                className="gap-3"
              >
                <Switch
                  checked={autoCommitMilestonesEnabled}
                  onCheckedChange={onAutoCommitMilestonesChange}
                  onClick={(event) => {
                    event.stopPropagation();
                    onAutoCommitMilestonesChange(!autoCommitMilestonesEnabled);
                  }}
                  aria-label={t("commit.menu.autoCommitMilestones")}
                />
                <span>{t("commit.menu.autoCommitMilestones")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={(event) => {
                  event.preventDefault();
                  onPushOnCommitChange(!pushOnCommitEnabled);
                }}
                className="gap-3"
              >
                <Switch
                  checked={pushOnCommitEnabled}
                  onCheckedChange={onPushOnCommitChange}
                  onClick={(event) => {
                    event.stopPropagation();
                    onPushOnCommitChange(!pushOnCommitEnabled);
                  }}
                  aria-label={t("commit.menu.alwaysPushOnCommit")}
                />
                <span>{t("commit.menu.alwaysPushOnCommit")}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onCommitNow} disabled={isAutoCommitChatPending}>
                <GitCommitHorizontal className="h-4 w-4" />
                <span>{t("commit.menu.commitNow")}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onCommitAndPushNow} disabled={isAutoCommitChatPending}>
                <GitCommitHorizontal className="h-4 w-4" />
                <span>{t("commit.menu.commitAndPushNow")}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
      ) : null}
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-8 w-8 text-muted-foreground hover:text-foreground sm:hidden"
        aria-label={t("mainMenu.reportBug")}
        title={t("mainMenu.reportBug")}
        onClick={requestBugDropOpen}
      >
        <Bug className="h-4 w-4" />
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="hidden sm:inline-flex h-8 text-muted-foreground hover:text-foreground"
        aria-label={t("mainMenu.reportBug")}
        title={t("mainMenu.reportBug")}
        onClick={requestBugDropOpen}
      >
        <Bug className="h-3.5 w-3.5" />
        <span>{t("mainMenu.reportBug")}</span>
      </Button>
      <div className="hidden sm:block">
        <ThemeModeToggle themeMode={themeMode} setThemeMode={setThemeMode} />
      </div>
      <Button
        variant="ghost"
        size="icon"
        className={`hidden h-8 w-8 hover:text-foreground lg:inline-flex ${terminalPanelOpen ? "text-foreground" : "text-muted-foreground"}`}
        aria-label={t("terminal.open")}
        title={t("terminal.open")}
        aria-pressed={terminalPanelOpen}
        onClick={() => setTerminalPanelOpen(!terminalPanelOpen)}
      >
        <SquareTerminal className="h-4 w-4" />
      </Button>
      <Sheet open={mobileTerminalOpen} onOpenChange={setMobileTerminalOpen} disablePointerDismissal>
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 text-muted-foreground hover:text-foreground lg:hidden"
          aria-label={t("terminal.open")}
          onClick={() => setMobileTerminalOpen(true)}
        >
          <SquareTerminal className="h-4 w-4" />
        </Button>
        {mobileTerminalOpen ? (
          <SheetContent side="right" className="!inset-0 flex h-[100dvh] !w-screen !max-w-none flex-col gap-0 !border-0 bg-black pt-0 pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] sm:!max-w-none lg:hidden" showCloseButton={false}>
            <SheetTitle className="sr-only">{t("terminal.title")}</SheetTitle>
            <div className="flex items-center justify-between border-b border-border/40 bg-background px-3 pt-[calc(0.5rem+env(safe-area-inset-top,0px))] pb-2">
              <span className="text-sm font-medium">{t("terminal.title")}</span>
              <Button variant="ghost" size="sm" className="h-7" onClick={() => setMobileTerminalOpen(false)}>
                {t("terminal.close")}
              </Button>
            </div>
            <div className="min-h-0 flex-1 p-1">
              <InteractiveTerminal conversationId={selectedRunId} />
            </div>
          </SheetContent>
        ) : null}
      </Sheet>
      {workspaceSideWindowAvailable && !rightSidebarOpen ? (
        <Button
          variant="ghost"
          size="icon"
          className="hidden h-8 w-8 text-muted-foreground hover:text-foreground lg:inline-flex"
          aria-label={t("projectFiles.tab")}
          title={t("projectFiles.tab")}
          onClick={() => { sideWindowManager.selectTab("files"); setRightSidebarOpen(true); }}
        >
          <FolderOpen className="h-4 w-4" />
        </Button>
      ) : null}
      <Sheet open={mobileWorkersOpen} onOpenChange={(open) => open ? setMobileWorkersOpen(true) : onCloseFileWorkspace()} disablePointerDismissal>
        {workspaceSideWindowAvailable ? (
          <Button
            variant="ghost"
            size="icon"
            className="h-8 w-8 text-muted-foreground hover:text-foreground lg:hidden"
            aria-label={t("projectFiles.tab")}
            onClick={() => { sideWindowManager.selectTab("files"); setMobileWorkersOpen(true); }}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
        ) : null}
        {mobileWorkersOpen ? (
          <SheetContent side="right" className="!inset-0 h-[100dvh] !w-screen !max-w-none gap-0 !border-0 bg-background pt-[env(safe-area-inset-top,0px)] pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] sm:!max-w-none lg:hidden" showCloseButton={false}>
            <SheetTitle className="sr-only">{t("projectFiles.workspace")}</SheetTitle>
            {/* Loading this must not suspend the whole app: revealing it again resets the tab just opened. */}
            <Suspense fallback={null}>
              <SideWindow
                projectRoot={projectRoot}
                runnerId={workspaceRunnerId}
                onCloseWindow={onCloseFileWorkspace}
                closeButtonVariant="back"
              />
            </Suspense>
          </SheetContent>
        ) : null}
      </Sheet>
    </div>
  </header>
  );
});

export { HomeHeader };
