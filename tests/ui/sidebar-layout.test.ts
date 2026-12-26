import fs from "fs";
import path from "path";
import { test, expect } from "vitest";
import {
  getConversationOutputVersion,
  hasSelectedRunMessageOutput,
  hasMeaningfulConversationOverflow,
  shouldConversationFollowLatest,
  shouldConversationKeepFollowingLatest,
  shouldConversationReanchorToLatest,
  shouldConversationShowOutputBelow,
} from "@/interface/home/useRunSelectionEffects";

const readSource = (relativePath: string) => fs.readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
const pageSource = [
  "src/interface/home/HomeApp.tsx",
  "src/interface/home/SideWindowManager.ts",
  "src/interface/home/HomeUiStateManager.ts",
  "src/interface/home/constants.ts",
  "src/interface/home/types.ts",
  "src/interface/home/useAppErrors.ts",
  "src/interface/home/useHomeLifecycle.ts",
  "src/interface/home/useRunSelectionEffects.ts",
  "src/interface/home/useHomeMutations.ts",
  "src/interface/home/useConversationActions.ts",
  "src/interface/home/useHomeViewModel.ts",
  "src/interface/home/ComposerContainer.tsx",
  "src/interface/home/utils.ts",
  "src/components/home/ConversationComposer.tsx",
  "src/components/home/ConversationMain.tsx",
  "src/components/home/ConversationSidebar.tsx",
  "src/components/home/HomeHeader.tsx",
  "src/components/home/ThemeModeToggle.tsx",
  "src/components/home/SideWindow.tsx",
  "src/components/home/FileViewerPanel.tsx",
  "src/components/home/SettingsDialog.tsx",
  "src/components/home/UserInputMessage.tsx",
  "src/components/home/WorkersSidebar.tsx",
  "src/components/component-state-managers.ts",
].map(readSource).join("\n");
const agentSurfaceSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/AgentSurface.tsx"),
  "utf8"
);
const workerCardSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/WorkerCard.tsx"),
  "utf8"
);
const terminalSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/Terminal.tsx"),
  "utf8"
);
const globalsCssSource = readSource("src/interface/styles/globals.css");
const cliBrandIconsSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/cli-brand-icons.tsx"),
  "utf8"
);
const workersSidebarSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/home/WorkersSidebar.tsx"),
  "utf8"
);
const sideWindowSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/home/SideWindow.tsx"),
  "utf8"
);
const folderPickerSource = fs.readFileSync(
  path.resolve(process.cwd(), "src/components/FolderPickerDialog.tsx"),
  "utf8"
);
const conversationSidebarSource = readSource("src/components/home/ConversationSidebar.tsx");
const homeHeaderSource = readSource("src/components/home/HomeHeader.tsx");

test("session search exposes a translated clear button when text is present", () => {
  expect(conversationSidebarSource).toMatch(/import \{[^}]*\bX\b[^}]*\} from "lucide-react";/);
  expect(conversationSidebarSource).toContain("{searchQuery ? (");
  expect(conversationSidebarSource).toContain('aria-label={t("common.clear")}');
  expect(conversationSidebarSource).toContain('onClick={() => setSearchQuery("")}');
  expect(conversationSidebarSource).toContain("pr-9");
});

test("runner controls live under the OmniHarness brand in the conversation sidebar", () => {
  expect(conversationSidebarSource).toContain('import { RunnerControls } from "@/interface/runners/RunnerControls";');
  expect(conversationSidebarSource).toContain('placement="sidebar"');
  expect(homeHeaderSource).not.toContain('import { RunnerControls } from "@/interface/runners/RunnerControls";');
  expect(homeHeaderSource).not.toContain("<RunnerControls />");
});

test("the server password field is available in both web and native edit dialogs", () => {
  const runnerControlsSource = readSource("src/interface/runners/RunnerControls.tsx");

  expect(runnerControlsSource).toContain('id="runner-password"');
  expect(runnerControlsSource).not.toContain('{nativeAuthorization ? (\n              <Field>');
  expect(runnerControlsSource).toContain('password: draft.password');
});

test("Connect uses the submitted password for native and current-server edits", () => {
  const runnerControlsSource = readSource("src/interface/runners/RunnerControls.tsx");

  expect(runnerControlsSource).not.toContain("previous?.savedPassword !== draft.password");
  expect(runnerControlsSource).toContain("if (profile.isSameOrigin) {");
  expect(runnerControlsSource).toContain("await connection.authenticateWithPassword({");
});

test("a blocked plain-HTTP server names its reason instead of the generic failure", () => {
  const runnerControlsSource = readSource("src/interface/runners/RunnerControls.tsx");

  expect(runnerControlsSource).toContain(
    'isMixedContentBlocked(pageOrigin, profile.baseUrl)',
  );
  expect(runnerControlsSource).toContain(
    'isInsecureServerFromSecurePage(pageOrigin, profile.baseUrl)',
  );
  expect(runnerControlsSource).toContain('blocked ? "runner.error.insecureServer"');
  // Every rejection used to be reported as a malformed address, which threw
  // away the reason the store refused it.
  expect(runnerControlsSource).not.toContain(
    '} catch {\n      context.uiManager.setError("runner.error.invalidUrl");',
  );
});

test("desktop conversation rail constrains overflowing run content", () => {
  expect(pageSource).toContain("<ProjectDragRow path={group.path} reorderable={canDragProject}>");
  expect(pageSource).toContain('data-conversation-run-id={run.id}');
  expect(pageSource).toContain('stateManager.updateLocal(action)');
  expect(pageSource).toContain('data-selected-cli-harness={selectedCliAgent}');
  expect(pageSource).toContain('data-selected-worker-model={selectedModel}');
  expect(pageSource).toContain('data-selected-worker-effort={selectedEffort}');
  expect(pageSource).toContain('leftSidebarOpen: true');
  expect(pageSource).toContain('leftSidebarWidth: DEFAULT_CONVERSATION_SIDEBAR_WIDTH');
  expect(pageSource).toContain('setLeftSidebarOpen: homeUiStateManager.createSetter("leftSidebarOpen")');
  expect(pageSource).toContain('setLeftSidebarWidth: homeUiStateManager.createSetter("leftSidebarWidth")');
  expect(pageSource).toContain('export const DEFAULT_CONVERSATION_SIDEBAR_WIDTH = 280;');
  expect(pageSource).toContain('setLeftSidebarWidth(getDefaultConversationSidebarWidth(window.innerWidth));');
  expect(pageSource).toContain('setLeftSidebarWidth(clampConversationSidebarWidth(nextWidth, window.innerWidth));');
  expect(pageSource).toContain('window.localStorage.getItem("omni-conversations-sidebar-width")');
  expect(pageSource).toContain('safeSetBrowserStorageItem(window.localStorage, "omni-conversations-sidebar-width", String(leftSidebarWidth))');
  expect(pageSource).toContain('style={{ width: leftSidebarOpen ? leftSidebarWidth : 0 }}');
  expect(pageSource).toContain('aria-hidden={!leftSidebarOpen}');
  expect(pageSource).toContain('inert={!leftSidebarOpen ? true : undefined}');
  expect(pageSource).toContain("sidebar.resize.conversations");
  expect(pageSource).toContain('onPointerDown={layout.handleLeftSidebarResizeStart}');
  expect(pageSource).toContain('leftSidebarOpen ? "translate-x-0" : "-translate-x-3"');
  expect(pageSource).toContain('onCollapse={() => setLeftSidebarOpen(false)}');
  expect(pageSource).toContain('onCollapse={() => setMobileNavOpen(false)}');
  expect(conversationSidebarSource).toContain('runnerControlsMode === "mobile" ? "ml-auto inline-flex" : "hidden lg:inline-flex"');
  expect(pageSource).toContain('t("conversation.sidebar.collapseAria")');
  expect(pageSource).toContain('title="Open conversations sidebar"');
  expect(pageSource).toContain('<PanelLeftClose');
  expect(pageSource).toContain('<PanelLeft className="h-4 w-4" />');
  expect(pageSource).toContain('transition-[width,opacity] duration-150 ease-out');
  expect(pageSource).toContain('relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-[#f1f1f0] dark:bg-muted/30');
  expect(pageSource).toContain('space-y-1 px-3 pb-3 pt-2 lg:px-3 lg:pb-3 lg:pt-2');
  expect(pageSource).toContain('space-y-3 pb-4 pt-1');
  expect(pageSource).not.toContain('space-y-4 py-4');
  expect(pageSource).toContain('className="flex min-w-0 flex-1 items-center gap-2"');
  expect(pageSource).toContain('h-9 min-w-0 flex-1 justify-start px-2 text-sm text-[#333333]');
  expect(pageSource).toContain('min-h-0 flex-1 overflow-hidden');
  expect(pageSource).toContain('mt-auto flex shrink-0 items-center gap-1 border-t border-border/60 bg-background/95 px-2 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/80');
  expect(conversationSidebarSource).toContain('<SubscriptionStrip manager={runnerContext.subscriptions} />');
  expect(conversationSidebarSource).toContain('max-lg:[&:has(+[data-many])_span]:sr-only');
  expect(pageSource).toContain('"group flex min-w-0 cursor-pointer overflow-hidden rounded-xl py-1.5 pl-2.5 pr-2 text-sm transition-colors"');
  expect(pageSource).toContain('"bg-[#e2e1df] text-[#1f1f1f] dark:bg-white/[0.08] dark:text-zinc-100"');
  expect(pageSource).toContain('"text-[#424242] hover:bg-[#e8e7e5] hover:text-[#1f1f1f] dark:text-zinc-300 dark:hover:bg-white/[0.045] dark:hover:text-zinc-100"');
  expect(pageSource).not.toContain('ml-3 group flex min-w-0 cursor-pointer gap-2 overflow-hidden rounded-lg border px-3 py-1.5 text-sm transition-colors');
  expect(pageSource).not.toContain('border-primary/20 bg-primary/10 font-medium text-primary');
  expect(pageSource).not.toContain('flex w-4 shrink-0 items-start justify-center pt-0.5');
  expect(pageSource).toContain('min-w-0 flex items-center justify-between gap-2');
  expect(agentSurfaceSource).toContain('border border-border/70 bg-card text-card-foreground shadow-sm dark:border-white/10');
  expect(agentSurfaceSource).toContain('className="border-b border-border/70 bg-card px-4 py-3 dark:border-white/10');
  expect(workerCardSource).toContain("Permissions waiting");
  expect(workerCardSource).toContain("Context usage not reported");
  expect(workerCardSource).toContain("Context usage ");
  expect(cliBrandIconsSource).toContain("CLAUDE_ICON_PATH");
  expect(cliBrandIconsSource).toContain("GEMINI_ICON_PATH");
  expect(cliBrandIconsSource).not.toContain("simple-icons");
  expect(cliBrandIconsSource).toContain("Codex");
  expect(cliBrandIconsSource).toContain("<SimpleIconsGlyph path={OPENCODE_ICON_PATH}");
  expect(cliBrandIconsSource).toContain("<SimpleIconsGlyph path={ANTIGRAVITY_ICON_PATH}");
  expect(pageSource).toContain("Claude Code");
  expect(workerCardSource).toContain('promptPreview?: string | null;');
  expect(workerCardSource).toContain('userMessages?: TerminalUserMessage[];');
  expect(workersSidebarSource).toContain('promptPreview={worker.initialPrompt}');
  expect(workersSidebarSource).toContain("buildWorkerTerminalUserMessages");
  expect(workerCardSource).toContain("<Terminal");
  expect(workerCardSource).toContain('import { useWorkerStream } from "@/interface/home/WorkerEntriesManager";');
  expect(workerCardSource).toContain("const open = isFocused || (openByWorkerId[workerId] ?? defaultOpen);");
  expect(workerCardSource).toContain("const workerStream = useWorkerStream(open ? workerId : null);");
  expect(workerCardSource).toContain("const unifiedTerminalEntries = useMemo");
  expect(workerCardSource).toContain("const processEntries = useMemo");
  expect(workerCardSource).toContain("entries={unifiedTerminalEntries}");
  expect(workerCardSource).toContain("hasMoreHistory={hasMoreHistory}");
  expect(workerCardSource).toContain("hasOmittedWorkerStreamHistory(unifiedTerminalEntries)");
  expect(workerCardSource).toContain('entry.id === "output-archive-marker"');
  // WorkerCard now routes scroll-up through a local handler that
  // prefers the unified worker stream's loadOlder, falling back to
  // the legacy onLoadWorkerHistory prop for bridge-history hydration.
  expect(workerCardSource).toContain("onRequestMoreHistory={handleRequestMoreHistory}");
  expect(workerCardSource).toContain("onLoadWorkerHistory?.()");
  expect(workerCardSource).toContain("deriveVisibleWorkerTerminalProcesses");
  expect(workerCardSource).toContain("function shouldShowWorkerError(agent: WorkerCardAgent)");
  expect(workerCardSource).toContain('if (isWorkerActiveStatus(agent.state)) {');
  expect(workerCardSource).toContain("const showWorkerError = shouldShowWorkerError(agent);");
  expect(workerCardSource).toContain("{showWorkerError ? (");
  expect(workerCardSource).not.toContain("Terminal Processes");
  expect(workerCardSource).toContain("const activeProcesses = processes.filter((process) => process.active);");
  expect(workerCardSource).toContain('const summary = `Running ${activeProcesses.length} terminal${activeProcesses.length === 1 ? "" : "s"}`;');
  expect(workerCardSource).toContain("bg-muted/45 text-foreground");
  expect(workerCardSource).toContain("onStopWorker?: () => void;");
  expect(workerCardSource).toContain("terminalProcessesOpenByWorkerId");
  expect(workerCardSource).toContain("<SquareTerminal");
  expect(workerCardSource).toContain("terminalProcess.processId");
  expect(workerCardSource).toContain("terminalProcess.outputTail");
  expect(workerCardSource).toContain('const promptPreviewText = promptPreview?.trim() ?? "";');
  expect(workerCardSource).toContain('line-clamp-2 text-[11px] leading-[1.35] text-muted-foreground dark:text-zinc-500');
  expect(workerCardSource).not.toContain('const preview = buildWorkerPreview(agent);');
  expect(workerCardSource).not.toContain('className="truncate text-[13px] leading-5 text-zinc-400"');
  expect(pageSource).not.toContain("Recent output");
  expect(pageSource).not.toContain("Terminal Processes");
  expect(pageSource).toContain('hasSingleVisibleWorker ? "flex h-full min-h-full flex-col" : visibleWorkers.length > 0 ? "space-y-4" : "flex h-full min-h-full flex-col"');
  expect(pageSource).toContain('className="flex h-full min-h-[16rem] flex-1 flex-col items-center justify-center rounded-md border border-dashed bg-transparent text-xs text-muted-foreground"');
  expect(pageSource).not.toContain('className="flex h-32 flex-col items-center justify-center rounded-md border border-dashed bg-transparent text-xs text-muted-foreground"');
});

test("mobile conversation sidebar width overrides the sheet default width", () => {
  expect(homeHeaderSource).toContain('!w-[min(var(--omni-mobile-sidebar-width),calc(100vw-1rem))]');
});

test("mobile conversation sidebar keeps the brand and close control on one top row", () => {
  expect(homeHeaderSource).toContain('<SheetTitle className="sr-only">{PRODUCT_NAME}</SheetTitle>');
  expect(homeHeaderSource).not.toContain('<SheetHeader className="border-b border-border/60">');
  expect(conversationSidebarSource).toContain('className="flex min-w-0 flex-1 items-center gap-2"');
});

test("folder picker exposes stable path identity for local browser journeys", () => {
  expect(folderPickerSource).toContain('data-testid="folder-picker-current-path"');
  expect(folderPickerSource).toContain('data-parent-path={data?.parent || ""}');
  expect(folderPickerSource).toContain('data-folder-path={dir.path}');
});

test("conversation transcript exposes one stable browser-test target", () => {
  expect(pageSource).toContain('data-testid="conversation-transcript"');
});

test("the workspace side panel is project-scoped and resizable", () => {
  expect(pageSource).toContain('rightSidebarWidth: DEFAULT_WORKERS_SIDEBAR_WIDTH');
  expect(pageSource).toContain('export const DEFAULT_WORKERS_SIDEBAR_WIDTH = 580;');
  expect(pageSource).toContain('return clampWorkersSidebarWidth(remainingAfterConversationSidebar / 2, viewportWidth);');
  expect(pageSource).toContain('setRightSidebarWidth(getDefaultWorkersSidebarWidth(window.innerWidth));');
  expect(pageSource).toContain('setRightSidebarWidth(clampWorkersSidebarWidth(nextWidth, window.innerWidth));');
  expect(pageSource).toContain('window.localStorage.getItem("omni-workers-sidebar-width")');
  expect(pageSource).toContain('safeSetBrowserStorageItem(window.localStorage, "omni-workers-sidebar-width", String(rightSidebarWidth))');
  expect(pageSource).toContain("{workspaceSideWindowAvailable && !rightSidebarOpen ? (");
  expect(pageSource).toContain('title={t("projectFiles.tab")}');
  expect(pageSource).toContain('title={closeButtonLabel}');
  expect(pageSource).toContain('const closeButtonLabel = expanded ? t("common.close") : closeButtonVariant === "back" ? t("common.back") : t("side.window.collapseAria")');
  expect(pageSource).toContain('const CloseButtonIcon = expanded ? X : closeButtonVariant === "back" ? ArrowLeft : PanelRightClose;');
  expect(pageSource).toContain('<PanelRightClose');
  expect(pageSource).toContain('<SideWindow');
  expect(pageSource).toContain('workersSidebarManager');
  expect(pageSource).toContain('activeTab: "active"');
  expect(pageSource).toContain('t("workers.sidebar.activeTab", { count: workerGroups.active.length })');
  expect(pageSource).toContain('t("workers.sidebar.finishedTab", { count: workerGroups.finished.length })');
  expect(pageSource).toContain('activeTab === "active" ? t("workers.sidebar.emptyActive") : t("workers.sidebar.emptyFinished")');
  expect(pageSource).toContain('const liveAgentsById = new Map(');
  expect(pageSource).toContain('onCloseWindow={onCloseFileWorkspace}');
  expect(pageSource).toContain('closeButtonVariant="back"');
  expect(pageSource).toContain('onCloseWindow={closeFileWorkspace}');
  expect(pageSource).toContain('setRightSidebarOpen(false);');
  expect(pageSource).toContain('setMobileWorkersOpen(false);');
  expect(pageSource).toContain('transition-[width,opacity] duration-150 ease-out');
  expect(pageSource).toContain('style={fileWorkspaceExpanded ? undefined : { width: rightSidebarOpen ? rightSidebarWidth : 0 }}');
  expect(pageSource).toContain('aria-hidden={!rightSidebarOpen}');
  expect(pageSource).toContain('inert={!rightSidebarOpen ? true : undefined}');
  expect(pageSource).toContain('rightSidebarOpen ? "translate-x-0" : "translate-x-3"');
  expect(pageSource).toContain("sidebar.resize.workspace");
  expect(pageSource).toContain('onPointerDown={layout.handleRightSidebarResizeStart}');
  expect(pageSource).not.toContain('h-14 w-1 rounded-full bg-border/80 transition-colors hover:bg-foreground/30');
  expect(pageSource).toContain('export const PRODUCT_NAME = "OmniHarness";');
  expect(pageSource).toContain('<SheetTitle className="sr-only">{PRODUCT_NAME}</SheetTitle>');
  expect(conversationSidebarSource).toContain("{PRODUCT_NAME}");
  expect(pageSource).not.toContain("<SheetTitle>Navigation</SheetTitle>");
  expect(pageSource).toContain('<Sheet open={mobileWorkersOpen} onOpenChange={(open) => open ? setMobileWorkersOpen(true) : onCloseFileWorkspace()} disablePointerDismissal>');
  expect(pageSource).toContain('className="!inset-0 h-[100dvh] !w-screen !max-w-none gap-0 !border-0 bg-background pt-[env(safe-area-inset-top,0px)] pr-[env(safe-area-inset-right,0px)] pb-[env(safe-area-inset-bottom,0px)] pl-[env(safe-area-inset-left,0px)] sm:!max-w-none lg:hidden"');
  expect(pageSource).toContain('<SheetTitle className="sr-only">{t("projectFiles.workspace")}</SheetTitle>');
  expect(pageSource).not.toContain('<SheetTitle>Workspace side window</SheetTitle>');
  expect(pageSource).toContain('className="flex min-w-0 flex-1 items-center gap-2"');
  expect(pageSource).not.toContain('queryClient.removeQueries({ queryKey: ["conversation-agent", workerId], exact: true })');
  expect(workerCardSource).toContain('function renderContextMeter(fullnessPercent: number | null | undefined)');
  expect(workerCardSource).toContain('{runtimeDurationLabel ? (');
  expect(workerCardSource).toContain("<Clock");
  expect(workerCardSource).toContain('className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground dark:text-zinc-400"');
  expect(workerCardSource).toContain('render={<span className="block w-fit max-w-full" />}');
  expect(workerCardSource).not.toContain('title={normalized === null ? "Context usage');
  expect(workerCardSource).toContain('className="h-3.5 w-3.5"');
  expect(workerCardSource).toContain('const showStopWorker = Boolean(onStopWorker) && isWorkerActiveStatus(agent.state);');
  expect(workerCardSource).toContain('className="flex shrink-0 items-center gap-1.5"');
  expect(workerCardSource).toContain('<span className="capitalize">{stateLabel}</span>');
  expect(workerCardSource).toContain("Hash");
  expect(workerCardSource).toContain("const workerNumberLabel = useMemo");
  expect(workerCardSource).toContain("{showWorkerNumberAfterTitle ? (");
  expect(workerCardSource).toContain("<Hash className=\"h-3 w-3\" />");
  expect(workerCardSource).toContain('className="inline-flex h-5 w-5 items-center justify-center rounded-full');
  expect(workerCardSource).toContain('const showHeaderStopWorker = showStopWorker && !hasActiveTerminalProcesses;');
  expect(workerCardSource).toContain('onStopTerminalProcess?: (terminalProcess: WorkerTerminalProcess) => void;');
  expect(workerCardSource).toContain("onStopTerminalProcess(terminalProcess);");
  expect(workerCardSource).toContain("Stop terminal process");
  expect(workerCardSource).not.toContain("Stop ${summary.toLowerCase()}");
  expect(pageSource).toContain('action: "stop_worker_terminal"');
  expect(pageSource).toContain('terminalProcessId: terminalProcess.id');
  expect(workerCardSource).toContain('className={cn("h-3.5 w-3.5 transition-transform", open && "rotate-180")}');
  expect(workerCardSource).toContain("Permissions waiting");
  expect(workerCardSource).toContain("Context usage not reported");
  expect(workerCardSource).toContain("conic-gradient");
  expect(pageSource).not.toContain("Context window");
  expect(pageSource).not.toContain("Pending permissions");
  expect(pageSource).not.toContain('filter(([, value]) => Boolean(value))');
  expect(pageSource).not.toContain("Recent output");
  expect(pageSource).not.toContain("Session ID");
  expect(pageSource).not.toContain("Attention needed");
  expect(pageSource).not.toContain('border border-emerald-400/30 bg-emerald-400/10');
  expect(pageSource).not.toContain("Global Workers");
  expect(pageSource).not.toContain('<WorkersSidebar agents={state.agents ?? []} onClose={() => setRightSidebarOpen(false)} />');
});

test("workspace side window owns the Files tab and open documents", () => {
  expect(pageSource).toContain("sideWindowManager");
  expect(pageSource).toContain("handleOpenProjectFile");
  expect(pageSource).toContain("shouldOpenMobileSideWindow()");
  expect(pageSource).toContain("<SideWindow");
  expect(pageSource).toContain('projectRoot={currentProjectScope}');
  expect(pageSource).toContain("onOpenProjectFile={actions.handleOpenProjectFile}");
  expect(pageSource).toContain("Boolean(selectedRunId || draftProjectPath) && Boolean(currentProjectScope)");
  expect(pageSource).toContain('title={t("projectFiles.tab")}');
  expect(pageSource).toContain("sidebar.resize.workspace");
  expect(pageSource).toContain('onCloseWindow={closeFileWorkspace}');
  expect(pageSource).toContain('onCloseWindow={onCloseFileWorkspace}');
  expect(pageSource).toContain("sideWindowManager.resetFileTabs()");
  expect(sideWindowSource).not.toContain("WorkersSidebar");
  expect(pageSource).not.toContain("onOpenWorkerActivity");
  expect(sideWindowSource).toContain("FileViewerPanel");
  expect(sideWindowSource).toContain("sideWindowManager.closeTab(tab.id)");
  expect(sideWindowSource).toContain("sideWindowManager.selectTab(tab.id)");
  expect(sideWindowSource).toContain("tab.kind === \"file\"");
  expect(sideWindowSource).toContain("<ProjectFileBrowser");
  expect(sideWindowSource).toContain('expanded || activeTab?.kind === "files"');
  expect(conversationSidebarSource.indexOf('t("projectFiles.menu.open")')).toBeLessThan(
    conversationSidebarSource.indexOf('t("conversation.sidebar.removeProject")'),
  );
  expect(sideWindowSource).toContain("const activeTab = expanded ? expandedFile : tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];");
  expect(sideWindowSource).toContain("{visibleTabs.map((tab) => (");
  expect(pageSource).toContain("DropdownMenuCheckboxItem");
  expect(pageSource).toContain("fileViewerPanelManager.toggleWordWrap()");
  expect(pageSource).toContain("void activeQuery.refetch()");
  expect(pageSource).toContain('className="omni-conversation-text-scale min-h-0 flex-1 overflow-auto bg-muted/15 [scrollbar-width:thin]"');
  expect(pageSource).not.toContain('"overflow-x-auto leading-relaxed"');
  expect(pageSource).toContain('"omni-code-text syntax-highlight py-3 font-mono"');
  expect(pageSource).toContain('t("fileViewer.menu.wordWrap")');
  expect(pageSource).toContain('t("fileViewer.menu.refresh")');
  expect(sideWindowSource.indexOf('aria-label={t("projectFiles.closeTab", { path: tab.relativePath })}')).toBeLessThan(
    sideWindowSource.indexOf('<span className="truncate">{tab.kind === "file" ? tab.title : filesTabLabel}</span>'),
  );
});

test("file viewer draws images instead of asking the text reader for their bytes", () => {
  expect(pageSource).toContain("const isImage = isImagePath(relativePath) && !draft;");
  expect(pageSource).toContain('enabled: Boolean(root && relativePath) && !folder && (!isImage || isTextImage) && !isVideo');
  expect(pageSource).toContain("runtimeApis.files.image(target, { signal })");
  expect(pageSource).toContain("URL.createObjectURL(imageBlob)");
  expect(pageSource).toContain("URL.revokeObjectURL(imageUrl)");
  expect(pageSource).toContain('t("fileViewer.image.alt", { path: relativePath })');
  expect(pageSource).toContain("fileViewerPanelManager.markImageLoaded(");
  expect(pageSource).toContain("fileViewerPanelManager.markImageFailed(imageKey)");
  expect(pageSource).toContain('t("fileViewer.menu.actualSize")');
  expect(pageSource).toContain('t("fileViewer.metadata.dimensions"');
  expect(pageSource).toContain("omni-image-canvas");
});

test("file viewer errors name the runtime failure instead of stringifying it", () => {
  expect(pageSource).toContain("runtimeErrorMessage(activeQuery.error)");
  expect(pageSource).not.toContain("String(fileQuery.error)");
});

test("workers sidebar gives a single visible worker the full available window and scrolls multi-worker lists", () => {
  expect(workersSidebarSource).toContain("const hasSingleVisibleWorker = visibleWorkers.length === 1;");
  expect(workersSidebarSource).toContain('className="min-h-0 flex-1 p-3"');
  expect(workersSidebarSource).toContain('hasSingleVisibleWorker ? "flex h-full min-h-full flex-col"');
  expect(workersSidebarSource).toContain('const terminalHeightClass = hasSingleVisibleWorker || isFocusedWorker ? "h-full min-h-[24rem]" : "h-44";');
  expect(workersSidebarSource).toContain("fillAvailable={hasSingleVisibleWorker || isFocusedWorker}");
  expect(workersSidebarSource).toContain('defaultOpen={isFocusedWorker || activeTab === "active" || hasSingleVisibleWorker}');
  expect(workerCardSource).toContain("fillAvailable?: boolean;");
  expect(workerCardSource).toContain("const shouldFillAvailable = fillAvailable && open;");
  expect(workerCardSource).toContain('shouldFillAvailable && "flex h-full min-h-0 flex-col"');
  expect(workerCardSource).toContain('shouldFillAvailable && "flex min-h-0 flex-1 flex-col shadow-none"');
  expect(workerCardSource).not.toContain('rounded-none border-x-0 border-b-0');
  expect(workerCardSource).toContain('shouldFillAvailable && "min-h-0 flex-1"');
  expect(workerCardSource).not.toContain('fillAvailable && "flex h-full min-h-0 flex-col"');
});

test("workers sidebar can focus one terminal across the workers tab", () => {
  expect(pageSource).toContain('focusedWorkerId: null');
  expect(pageSource).toContain('setFocusedWorker = (focusedWorkerId: string | null)');
  expect(pageSource).toContain('toggleFocusedWorker = (workerId: string)');
  expect(workersSidebarSource).toContain("const focusedWorkerVisible = Boolean(focusedWorkerId && visibleWorkers.some((worker) => worker.id === focusedWorkerId));");
  expect(workersSidebarSource).toContain("const isFocusMode = visibleWorkers.length > 1 && focusedWorkerVisible;");
  expect(workersSidebarSource).toContain("const focusedWorker = isFocusMode ? visibleWorkers.find((worker) => worker.id === focusedWorkerId) ?? null : null;");
  expect(workersSidebarSource).toContain('className="min-h-0 flex-1 p-3"');
  expect(workersSidebarSource).toContain('className="h-full min-h-0"');
  expect(workersSidebarSource).not.toContain("const compactWorkers = isFocusMode ? visibleWorkers.filter((worker) => worker.id !== focusedWorkerId) : [];");
  expect(workersSidebarSource).not.toContain('className="max-h-64 shrink-0 pr-1"');
  expect(workersSidebarSource).toContain('import { workersSidebarManager } from "@/components/component-state-managers";');
  expect(workersSidebarSource).not.toContain("workerCardManager.setOpen(worker.id, true)");
  expect(workersSidebarSource).toContain("onToggleFocus={() => workersSidebarManager.toggleFocusedWorker(worker.id)}");
  expect(workerCardSource).toContain("const open = isFocused || (openByWorkerId[workerId] ?? defaultOpen);");
  expect(workersSidebarSource).toContain('const isCompactWorker = Boolean(options.compact);');
  expect(workersSidebarSource).toContain('compact={isCompactWorker}');
  expect(workersSidebarSource).toContain('isFocused={isFocusedWorker}');
  expect(workersSidebarSource).toContain('canFocus={visibleWorkers.length > 1}');
  expect(workerCardSource).toContain('compact?: boolean;');
  expect(workerCardSource).toContain('isFocused?: boolean;');
  expect(workerCardSource).toContain('canFocus?: boolean;');
  expect(workerCardSource).toContain('onToggleFocus?: () => void;');
  expect(workerCardSource).toContain('aria-label={isFocused ? `Show all workers` : `Focus terminal for ${displayId}`}');
  expect(workerCardSource).toContain('title={isFocused ? "Show all workers" : "Focus terminal"}');
  expect(workerCardSource).toContain('compact && "cursor-pointer hover:border-foreground/20 hover:bg-muted/20');
  expect(workerCardSource).toContain('if (compact) {');
  expect(workerCardSource).toContain('onClick={onToggleFocus}');
  expect(workerCardSource).toContain('const compactSubtitle = [');
  expect(workerCardSource).toContain('className="flex min-h-12 items-center justify-between gap-3"');
  expect(workerCardSource).toContain("<Maximize2");
  expect(workerCardSource).toContain("<Minimize2");
});

test("worker detail renders from streamed agent state instead of per-worker polling", () => {
  expect(pageSource).not.toContain("const conversationAgentQueries = useQueries({");
  expect(pageSource).not.toContain('queryKey: ["conversation-agent", worker.id]');
  expect(pageSource).not.toContain('return requestJson<AgentSnapshot>(`/api/agents/${worker.id}`, undefined, {');
  expect(pageSource).not.toContain('refetchInterval: ["starting", "working", "stuck"].includes(normalizeWorkerStatus(worker.status)) ? 2000 : false');
  expect(pageSource).toContain('const liveAgentsById = new Map(');
  expect(pageSource).toContain('const candidateAgent = liveAgentsById.get(worker.id);');
  expect(pageSource).toContain('if ((selectedRunIsTerminal || selectedRunNeedsRecovery) && isWorkerActiveStatus(candidateAgent.state)) {');
});

test("conversation output only follows live worker updates when already near the bottom", () => {
  expect(pageSource).toContain("const CONVERSATION_BOTTOM_THRESHOLD_PX = 8");
  expect(pageSource).toContain("const CONVERSATION_MEANINGFUL_OVERFLOW_PX = 112");
  expect(pageSource).toContain("const selectedRunHasOutput = hasSelectedRunMessageOutput(selectedRunId, state.messages);");
  expect(pageSource).toContain("const shouldRestoreInstantly = runChanged");
  expect(pageSource).toContain('const scrollBehavior: ScrollBehavior = shouldRestoreInstantly ? "auto" : "smooth";');
  expect(pageSource).toContain("shouldConversationReanchorToLatest({");
  // The sticky-follow flag must actually be threaded through, or growth
  // beneath the viewport silently drops the reader out of follow mode again.
  expect(pageSource).toContain("shouldFollowLatestRef.current,\n      );");
  expect(pageSource).not.toContain("shouldConversationRetryInitialLatestPosition");
  expect(pageSource).toContain("const outputVersion = getConversationOutputVersion(selectedRunId, state.messages, state.agents);");
  expect(pageSource).toContain("if (!runChanged && !outputChanged) {");
  expect(pageSource).toContain("}, [scrollRef, outputVersion, selectedRunHasOutput, selectedRunId]);");

  expect(shouldConversationFollowLatest({
    scrollTop: 696,
    clientHeight: 300,
    scrollHeight: 1000,
  })).toBe(true);

  expect(shouldConversationKeepFollowingLatest({
    scrollTop: 696,
    clientHeight: 300,
    scrollHeight: 1000,
  }, 700)).toBe(false);

  expect(shouldConversationKeepFollowingLatest({
    scrollTop: 696,
    clientHeight: 300,
    scrollHeight: 1000,
  }, 695)).toBe(true);

  expect(shouldConversationFollowLatest({
    scrollTop: 680,
    clientHeight: 300,
    scrollHeight: 1000,
  })).toBe(false);

  expect(shouldConversationFollowLatest({
    scrollTop: 650,
    clientHeight: 300,
    scrollHeight: 1000,
  })).toBe(false);

  expect(shouldConversationShowOutputBelow({
    scrollTop: 696,
    clientHeight: 300,
    scrollHeight: 1000,
  })).toBe(false);

  expect(shouldConversationShowOutputBelow({
    scrollTop: 691,
    clientHeight: 300,
    scrollHeight: 1000,
  })).toBe(true);

  expect(hasMeaningfulConversationOverflow({
    clientHeight: 900,
    scrollHeight: 990,
  })).toBe(false);

  // Content grew below a reader who is still following: re-pin. This is the
  // regression from 2026-08-05 — the old one-shot check refused to fire once
  // the run had been positioned, so a conversation that measured short on open
  // stayed stranded mid-transcript.
  expect(shouldConversationReanchorToLatest({
    selectedRunId: "run-1",
    selectedRunHasOutput: true,
    shouldFollowLatest: true,
    metrics: {
      scrollTop: 100,
      clientHeight: 300,
      scrollHeight: 1000,
    },
  })).toBe(true);

  // Already pinned to the bottom: nothing to do, and this is what stops the
  // re-anchor from looping against its own scroll.
  expect(shouldConversationReanchorToLatest({
    selectedRunId: "run-1",
    selectedRunHasOutput: true,
    shouldFollowLatest: true,
    metrics: {
      scrollTop: 696,
      clientHeight: 300,
      scrollHeight: 1000,
    },
  })).toBe(false);

  // The reader scrolled up: never yank them back.
  expect(shouldConversationReanchorToLatest({
    selectedRunId: "run-1",
    selectedRunHasOutput: true,
    shouldFollowLatest: false,
    metrics: {
      scrollTop: 100,
      clientHeight: 300,
      scrollHeight: 1000,
    },
  })).toBe(false);

  // Following survives content growing beneath the viewport — only an upward
  // scroll cancels it. Without the sticky flag, streaming output silently
  // dropped the reader out of follow mode.
  expect(shouldConversationKeepFollowingLatest({
    scrollTop: 696,
    clientHeight: 300,
    scrollHeight: 2000,
  }, 696, true)).toBe(true);

  expect(shouldConversationKeepFollowingLatest({
    scrollTop: 500,
    clientHeight: 300,
    scrollHeight: 2000,
  }, 696, true)).toBe(false);

  // No meaningful overflow: nothing to anchor to.
  expect(shouldConversationReanchorToLatest({
    selectedRunId: "run-1",
    selectedRunHasOutput: true,
    shouldFollowLatest: true,
    metrics: {
      scrollTop: 0,
      clientHeight: 900,
      scrollHeight: 990,
    },
  })).toBe(false);

  expect(shouldConversationShowOutputBelow({
    scrollTop: 0,
    clientHeight: 900,
    scrollHeight: 990,
  })).toBe(false);

  expect(
    shouldConversationShowOutputBelow({
      scrollTop: 680,
      clientHeight: 300,
      scrollHeight: 1000,
    }) && shouldConversationFollowLatest({
      scrollTop: 680,
      clientHeight: 300,
      scrollHeight: 1000,
    })
  ).toBe(false);

  expect(hasSelectedRunMessageOutput("run-1", [
    { id: "message-1", runId: "run-1", role: "user", content: "hello", createdAt: "2026-05-09T00:00:00.000Z" },
  ])).toBe(true);

  expect(hasSelectedRunMessageOutput("run-1", [
    { id: "message-2", runId: "run-2", role: "user", content: "other", createdAt: "2026-05-09T00:00:00.000Z" },
  ])).toBe(false);
});

test("conversation output version ignores state refreshes without new rendered output", () => {
  const baseMessages = [{
    id: "message-1",
    runId: "run-1",
    role: "user",
    content: "hello",
    createdAt: "2026-05-09T00:00:00.000Z",
  }];
  const baseAgents = [{
    name: "worker-1",
    state: "working",
    currentText: "working",
    lastText: "started",
    outputEntries: [{
      id: "entry-1",
      type: "message" as const,
      text: "line",
      timestamp: "2026-05-09T00:00:01.000Z",
    }],
  }];

  expect(getConversationOutputVersion("run-1", baseMessages, baseAgents)).toBe(
    getConversationOutputVersion("run-1", [...baseMessages], baseAgents.map((agent) => ({ ...agent })))
  );
  expect(getConversationOutputVersion("run-1", baseMessages, baseAgents)).toBe(
    getConversationOutputVersion("run-1", baseMessages, [{
      ...baseAgents[0],
      outputEntries: [{
        ...baseAgents[0].outputEntries[0],
        timestamp: "2026-05-09T00:00:02.000Z",
      }],
    }])
  );
  expect(getConversationOutputVersion("run-1", baseMessages, baseAgents)).not.toBe(
    getConversationOutputVersion("run-1", [{ ...baseMessages[0], content: "hello again" }], baseAgents)
  );
  expect(getConversationOutputVersion("run-1", baseMessages, baseAgents)).not.toBe(
    getConversationOutputVersion("run-1", baseMessages, [{ ...baseAgents[0], currentText: "working more" }])
  );
});

test("conversation has a floating latest-output indicator above the composer", () => {
  const conversationMainSource = fs.readFileSync(path.resolve(process.cwd(), "src/components/home/ConversationMain.tsx"), "utf8");
  const managerSource = fs.readFileSync(path.resolve(process.cwd(), "src/components/component-state-managers.ts"), "utf8");
  const runSelectionEffectsSource = fs.readFileSync(path.resolve(process.cwd(), "src/interface/home/useRunSelectionEffects.ts"), "utf8");

  expect(managerSource).toContain("hasOutputBelow: boolean;");
  expect(managerSource).toContain("setHasOutputBelow");
  expect(runSelectionEffectsSource).toContain("conversationMainManager.setHasOutputBelow(shouldConversationShowOutputBelow(viewport))");
  expect(conversationMainSource).toContain("const hasOutputBelow = transcriptHasOutputBelow && Boolean(selectedRunId);");
  expect(conversationMainSource).toContain('aria-label="Scroll to latest output"');
  expect(conversationMainSource).toContain("<ArrowDown");
  expect(conversationMainSource).toContain("bg-primary text-primary-foreground");
});

test("terminal renderer owns reusable planning transcript behavior", () => {
  expect(terminalSource).toContain("activityFilter?: (activity: TerminalActivityItem) => boolean;");
  expect(terminalSource).toContain("thoughtsDefaultOpen?: boolean;");
  expect(terminalSource).toContain("toolGroupsDefaultOpen?: boolean;");
  expect(terminalSource).toContain("emptyState?: ReactNode;");
  expect(terminalSource).toContain("const filteredActivity = useMemo(");
  expect(terminalSource).toContain("activity.filter(activityFilter)");
  expect(terminalSource).toContain("const open = (openOverride ?? thoughtsDefaultOpen) || activity.inProgress;");
  expect(terminalSource).toContain("const open = openOverride ?? toolGroupsDefaultOpen;");
  expect(terminalSource).toContain("group-hover/agent-message:opacity-100");
  expect(terminalSource).toContain("conversationCopyNoticeManager.showCopiedMessage(messageId)");
  expect(terminalSource).toContain("{emptyState}");
});

test("worker card action buttons render outside the collapsible trigger button", () => {
  const headerTriggerIndex = workerCardSource.indexOf('<CollapsibleTrigger className="min-w-0 flex-1 text-left">');
  const headerTriggerCloseIndex = workerCardSource.indexOf("</CollapsibleTrigger>", headerTriggerIndex);
  const actionControlsIndex = workerCardSource.indexOf("{actionControls}", headerTriggerCloseIndex);

  expect(headerTriggerIndex).toBeGreaterThan(-1);
  expect(headerTriggerCloseIndex).toBeGreaterThan(headerTriggerIndex);
  expect(actionControlsIndex).toBeGreaterThan(headerTriggerCloseIndex);
  expect(workerCardSource).toContain("<PermissionWarning");
  expect(workerCardSource).toContain('aria-label={`Stop ${displayId}`}');
});

test("project and terminal collapses share the side panel transition", () => {
  expect(pageSource).toContain("COLLAPSIBLE_PANEL_TRANSITION_CLASS");
  expect(pageSource).toContain("COLLAPSIBLE_PANEL_OPEN_CLASS");
  expect(pageSource).toContain("COLLAPSIBLE_PANEL_CLOSED_CLASS");
  expect(workerCardSource).toContain("COLLAPSIBLE_PANEL_TRANSITION_CLASS");
  expect(workerCardSource).toContain("COLLAPSIBLE_PANEL_OPEN_CLASS");
  expect(workerCardSource).toContain("COLLAPSIBLE_PANEL_CLOSED_CLASS");
  expect(workerCardSource).toContain("onOpenChange={(nextOpen) => workerCardManager.setTerminalProcessesOpen(workerId, nextOpen)}");
  expect(workerCardSource).toContain("onOpenChange={(nextOpen) => workerCardManager.setOpen(workerId, nextOpen)}");
});

test("worker cards collapse into one header summary and keep expanded-only status at the bottom", () => {
  expect(workerCardSource).toContain("function WorkerExpandedFooter");
  expect(workerCardSource).toContain("const expandedHeaderSummary =");
  expect(workerCardSource).toContain("const collapsedHeaderSummary =");
  expect(workerCardSource).toContain("open ? expandedHeaderSummary : collapsedHeaderSummary");
  expect(workerCardSource).toContain("{open ? (");
  expect(workerCardSource).toContain("<WorkerExpandedFooter");
  expect(workerCardSource).toContain("function renderContextFill");
  expect(workerCardSource).toContain("activeModel={activeModel}");
  expect(workerCardSource).toContain("activeEffort={activeEffort}");
  expect(workerCardSource).toContain("{activeEffort ? <span className=\"shrink-0 text-[11px] text-muted-foreground dark:text-zinc-500\">{activeEffort} effort</span> : null}");
  expect(workerCardSource).not.toContain("w-14 overflow-hidden rounded-full");
  expect(workerCardSource).toContain("<TerminalTextSizeControl");
  expect(workerCardSource).toContain("showTextSizeControl={false}");
  expect(workerCardSource).not.toContain("showTerminalControls={open}");
  expect(workerCardSource).not.toContain("showContext={open}");

  const workerPanelIndex = workerCardSource.indexOf("open ? COLLAPSIBLE_PANEL_OPEN_CLASS : COLLAPSIBLE_PANEL_CLOSED_CLASS", workerCardSource.indexOf("<Collapsible open={open}"));
  const workerPanelCloseIndex = workerCardSource.indexOf("</div>", workerPanelIndex);
  const workerStatusBarIndex = workerCardSource.indexOf("<WorkerExpandedFooter", workerPanelCloseIndex);

  expect(workerPanelIndex).toBeGreaterThan(-1);
  expect(workerPanelCloseIndex).toBeGreaterThan(workerPanelIndex);
  expect(workerStatusBarIndex).toBeGreaterThan(workerPanelCloseIndex);
});

test("assistant message actions fall back to a tappable menu on touch devices", () => {
  expect(globalsCssSource).toContain("@custom-variant touch (@media (hover: none));");
  expect(terminalSource).toContain("function AssistantMessageTouchMenu");
  expect(terminalSource).toContain("<AssistantMessageTouchMenu");
  expect(terminalSource).toContain("absolute bottom-0 right-0 z-10 hidden items-center gap-1 text-muted-foreground/70 touch:flex");
  expect(terminalSource).toContain("z-10 flex items-center text-muted-foreground/70 touch:hidden");
  expect(terminalSource).toContain('aria-label={t("conversation.message.actionsAria")}');
  expect(terminalSource).toContain("<DropdownMenuSub key={action.label}>");
});

test("conversation sidebar remembers scroll across mobile drawer remounts", () => {
  expect(conversationSidebarSource).toContain("class ConversationSidebarScrollManager");
  expect(conversationSidebarSource).toContain("scrollBySurface");
  expect(conversationSidebarSource).toContain("const scrollAreaRef = useRef<HTMLDivElement>(null);");
  expect(conversationSidebarSource).toContain('data-slot="scroll-area-viewport"');
  expect(conversationSidebarSource).toContain("scrollSettledRef");
  expect(conversationSidebarSource).toContain("conversationSidebarScrollManager.setScrollTop");
  expect(conversationSidebarSource).toContain('ref={scrollAreaRef}');
});

test("mobile drawer centres the selected run instead of restoring a stale offset", () => {
  // The remembered offset must never pre-empt centring, so the selected row is
  // resolved before `getScroll` is consulted.
  const centringIndex = conversationSidebarSource.indexOf("centeredScrollTopForRow(viewport, selectedRow)");
  const restoreIndex = conversationSidebarSource.indexOf("conversationSidebarScrollManager.getScroll(runnerControlsMode)");
  expect(centringIndex).toBeGreaterThan(-1);
  expect(restoreIndex).toBeGreaterThan(centringIndex);
  // Centring writes the list viewport only; scrollIntoView would drag every
  // scrollable ancestor along with it.
  expect(conversationSidebarSource).not.toContain("scrollIntoView({ block: \"center\" })");
  expect(conversationSidebarSource).toContain("programmaticScrollTopRef");
});

test("switching servers starts the sidebar at that server's own projects, below the pinned section", () => {
  // The saved offset records its server; one from another server is replaced by
  // an anchor at the first local project once the new list has hydrated.
  expect(conversationSidebarSource).toContain("saved && saved.runnerId !== activeRunnerId");
  expect(conversationSidebarSource).toContain("pinnedSectionRef.current?.nextElementSibling");
  expect(conversationSidebarSource).toContain("ref={pinnedSectionRef}");
  expect(conversationSidebarSource).toContain("conversationSidebarScrollManager.setScrollTop(runnerControlsMode, activeRunnerId, viewport.scrollTop)");
});

test("direct conversations render the user transcript next to the worker surface", () => {
  expect(pageSource).toContain("const directConversationMessages = useMemo(() => {");
  expect(pageSource).toContain("expandedDirectMessageIds: new Set()");
  expect(pageSource).toContain("const toggleDirectMessageExpansion = (messageId: string)");
  expect(pageSource).toContain("const primaryConversationAgent = useMemo(");
  expect(pageSource).toContain("selectPrimaryConversationAgent(conversationAgents, isDirectConversation)");
  expect(pageSource).toContain("selectPrimaryConversationAgent");
  expect(pageSource).toContain('userMessages={directConversationMessages}');
  expect(pageSource).toContain('variant="native"');
  expect(pageSource).toContain('textSizeScope="conversation"');
  expect(pageSource).toContain('.filter((message) => message.role === "user")');
  expect(pageSource).not.toContain('message.role === "user" || (message.role === "worker" && message.content.trim())');
  expect(pageSource).toContain('className="flex justify-end"');
  expect(pageSource).toContain('flex-col items-end');
  expect(pageSource).toContain('const handleCopyDirectMessage = useCallback(async (content: string, messageId: string) => {');
  expect(pageSource).toContain('await navigator.clipboard.writeText(content);');
  expect(pageSource).toContain('select-text');
  expect(pageSource).toContain('aria-label={isExpanded ? "Show less message text" : "Show more message text"}');
  expect(pageSource).toContain('maxHeight: isExpanded ? undefined : "calc(1.5rem * 6)"');
  expect(pageSource).toContain('const isLongMessage = content.length > 420 || content.split(/\\r\\n|\\r|\\n/).length > 6;');
  expect(pageSource).toContain('{isExpanded || isLongMessage ? (');
  expect(pageSource).toContain('{isExpanded ? "less" : "...more"}');
  expect(pageSource).toContain("omni-user-message");
  expect(pageSource).toContain("omni-user-message-expand");
  expect(pageSource).toContain("conversation.message.copyAria");
  expect(pageSource).toContain('label: t("conversation.message.action.retryFromHere")');
  expect(pageSource).toContain('aria-label={action.label}');
  expect(pageSource).toContain('onClick: () => handleRetryMessage(message.id)');
  expect(pageSource).toContain("rounded-2xl");
  expect(pageSource).toContain('px-5 py-3.5');
  expect(pageSource).toContain('text-sm leading-6');
  expect(pageSource).not.toContain('text-[1.375rem]');
  expect(pageSource).toContain('cursor-pointer');
  expect(pageSource).toContain('overflow-hidden');
  expect(pageSource).toContain('<Terminal');
  expect(pageSource).toContain('variant="native"');
  expect(pageSource).toContain('agent={primaryConversationAgent}');
  expect(pageSource).not.toContain('Direct transcript');
  expect(pageSource).not.toContain('title={selectedRun?.title || "Direct control"}');
});

test("settings entry opens the reorganized settings dialog", () => {
  expect(pageSource).toContain('activeSettingsTab: "general"');
  expect(readSource("src/shared/home-types.ts")).toContain('export type SettingsTab = "general" | "presets" | "credentials" | "agents" | "voice" | "runtime"');
  expect(pageSource).toContain('import("@/components/home/SettingsDialog")');
  expect(pageSource).toContain("settingsDraftManager");
});

test("header includes a persistent day night mode toggle beside the workers sidebar button", () => {
  expect(pageSource).toContain('themeMode: "day"');
  expect(pageSource).toContain("const didMountThemeEffectRef = useRef(false)");
  expect(pageSource).toContain('window.localStorage.getItem("omni-theme-mode")');
  expect(pageSource).toContain("if (!didMountThemeEffectRef.current)");
  expect(pageSource).toContain('safeSetBrowserStorageItem(window.localStorage, "omni-theme-mode", themeMode)');
  expect(pageSource).toContain('document.documentElement.classList.toggle("dark", themeMode === "night")');
  expect(pageSource).toContain('const label = t(themeMode === "night" ? "theme.mode.switchDay" : "theme.mode.switchNight")');
  expect(pageSource).toContain("aria-label={label}");
  expect(pageSource).toContain('setThemeMode((current) => (current === "day" ? "night" : "day"))');
  expect(pageSource).toContain('themeMode === "night" ? <Sun');
  expect(pageSource).toContain(': <Moon');
  expect(pageSource).toContain('title={t("projectFiles.tab")}');
  expect(pageSource).not.toContain(">Day<");
  expect(pageSource).not.toContain(">Night<");
});

test("sidebar phone pairing entry point is hidden from the mobile settings menu", () => {
  expect(pageSource).toContain('<DropdownMenuItem className="hidden cursor-pointer whitespace-nowrap lg:flex" onClick={openPairDeviceDialog}>');
  expect(pageSource).toContain('<Smartphone className="mr-2 h-4 w-4" /> {t("mainMenu.connectPhone")}');
  expect(pageSource).not.toContain('max-lg:h-12 max-lg:gap-3 max-lg:px-3 max-lg:text-base max-lg:[&_svg]:h-5 max-lg:[&_svg]:w-5" onClick={openPairDeviceDialog}');
  expect(pageSource).not.toContain('className="mb-1 hidden h-9 w-full justify-start px-2 text-sm text-muted-foreground hover:text-foreground lg:flex"');
});

test("header syncs the active conversation path but only shows the cwd", () => {
  expect(pageSource).toContain('routeReady: false');
  expect(pageSource).toContain("const activeConversationCwd = selectedRun?.projectPath || activePlan?.path || draftProjectPath || null;");
  expect(pageSource).toContain('window.location.pathname');
  expect(pageSource).toContain('window.history.replaceState(window.history.state, "", nextPath)');
  expect(pageSource).toContain('`/session/${selectedRunId}`');
  expect(pageSource).not.toContain('window.localStorage.getItem(LAST_RUN_ROUTE_STORAGE_KEY)');
  expect(pageSource).not.toContain('window.localStorage.setItem(LAST_RUN_ROUTE_STORAGE_KEY, selectedRunId)');
  expect(pageSource).not.toContain('window.localStorage.removeItem(LAST_RUN_ROUTE_STORAGE_KEY)');
  expect(pageSource).toContain('aria-label="Root repository folder"');
  expect(pageSource).toContain('const titleLabel = selectedRun ? conversationTitle : "";');
  expect(pageSource).toContain(': "";');
  expect(pageSource).toContain("{titleLabel || rootFolderLabel ? (");
  expect(pageSource).not.toContain("No conversation selected");
  expect(pageSource).not.toContain("No working directory");
});

test("command input uses mode-aware helper placeholders instead of echoing the selected directory", () => {
  expect(pageSource).toContain("const composerPlaceholder = selectedRunId");
  expect(pageSource).toContain('t("conversation.composer.placeholder.direct")');
  expect(pageSource).toContain('t("conversation.composer.placeholder.default")');
  expect(pageSource).toContain("placeholder={suggestion ?? composerPlaceholder}");
  expect(pageSource).not.toContain('placeholder={draftProjectPath ? `${draftProjectPath}/...` : "e.g. vibes/test-plan.md or fix the login flow"}');
});

test("send button swaps to a spinner while a command submission is pending", () => {
  expect(pageSource).toContain("const isComposerSendBusy = isStartingCurrentProjectConversation || isSendingSelectedConversationMessage || isSendingSelectedQueuedMessage || isStopConversationPending;");
  expect(pageSource).toContain("const isComposerSubmitBlocked = isStartingCurrentProjectConversation || isStopConversationPending;");
  expect(pageSource).toContain("const isSendButtonBusy = (isSendWaitingForText || isComposerSendBusy) && !isStopButtonVisible;");
  expect(pageSource).toContain("const isStopButtonBusy = isStopButtonVisible && isStopConversationPending;");
  expect(pageSource).toContain('disabled={isSubmitButtonDisabled}');
  expect(pageSource).toContain('{isSendButtonBusy || isStopButtonBusy ? (');
  expect(pageSource).toContain('<LoaderCircle className="h-[17px] w-[17px] animate-spin" />');
  expect(pageSource).toContain(') : isStopButtonVisible ? (');
  expect(pageSource).toContain('<Square className="h-[13.6px] w-[13.6px] fill-current" />');
  expect(pageSource).toContain('<ArrowUp className="h-[17px] w-[17px]" />');
});

test("project groups show a loading indicator while conversations are still hydrating", () => {
  expect(pageSource).toContain("hasReceivedInitialEventStreamPayload: false");
  expect(pageSource).toContain("const isHydratingConversations = appUnlocked && !hasReceivedInitialEventStreamPayload;");
  expect(pageSource).toContain("isHydratingConversations={isHydratingConversations}");
  expect(pageSource).toContain('t("conversation.sidebar.loadingConversations")');
});

test("project group collapsed state survives page reloads", () => {
  expect(pageSource).toContain("collapsedProjectPaths: new Set()");
  expect(pageSource).toContain('window.localStorage.getItem("omni-collapsed-projects")');
  expect(pageSource).toContain('safeSetBrowserStorageItem(window.localStorage, "omni-collapsed-projects", JSON.stringify(Array.from(collapsedProjectPaths)))');
  expect(pageSource).toContain("collapsedProjectPaths={collapsedProjectPaths}");
  expect(pageSource).toContain("onProjectOpenChange: actions.handleProjectOpenChange,");
  expect(pageSource).toContain("collapseProjects: (projectPaths: string[]) => homeUiStateManager.collapseProjects(projectPaths)");
  expect(pageSource).toContain("onCollapseAllProjects: collapseProjects,");
  expect(pageSource).toContain('t("conversation.sidebar.collapseAllProjects")');
  expect(pageSource).toContain('t("conversation.sidebar.addProject")');
  expect(pageSource).toContain("ListChevronsDownUp");
  expect(pageSource).toContain("<TooltipContent side=\"bottom\" align=\"end\">");
  expect(pageSource).toContain("onClick={() => onCollapseAllProjects(visibleProjectItems.map((item) => item.group.path))}");
  expect(pageSource).toContain("const projectOpen = !collapsedProjectPaths.has(group.path);");
  expect(pageSource).toContain("open={projectOpen}");
  expect(pageSource).toContain("COLLAPSIBLE_PANEL_TRANSITION_CLASS");
  expect(pageSource).toContain('projectOpen && "rotate-180"');
});

test("project groups can be reordered from the projects tab without replacing the collapse trigger", () => {
  expect(pageSource).toContain("reorderExplicitProjectPaths");
  expect(pageSource).toContain("onReorderProjects: actions.handleReorderProjects,");
  expect(pageSource).toContain("onReorderProjects={onReorderProjects}");
  expect(pageSource).toContain('const canDragProject = canReorderProjects && !remote && group.path !== "other";');
  expect(pageSource).toContain("<ProjectDragHandle path={group.path} name={group.name} onReorder={onReorderProjects} />");
  // Native drag and drop lags and drops moves on touch screens.
  expect(conversationSidebarSource).not.toContain("onDragOver");
  const projectDragSource = readSource("src/components/home/ProjectDrag.tsx");
  expect(projectDragSource).toContain("handle.setPointerCapture(event.pointerId)");
  expect(projectDragSource).toContain("touch-none");
  expect(pageSource).toContain("conversationSidebarTab === \"projects\"");
  expect(projectDragSource).toContain('t("conversation.sidebar.dragProject", { project: name })');
});

test("project groups reveal sessions ten at a time and reset on project toggles", () => {
  expect(pageSource).toContain("export const PROJECT_SESSION_DISPLAY_BATCH_SIZE = 10;");
  expect(pageSource).toContain("visibleProjectSessionCounts: {}");
  expect(pageSource).toContain("revealMoreProjectSessions(projectPath: string)");
  expect(pageSource).toContain("resetProjectSessionDisplayLimit(projectPath: string)");
  expect(pageSource).toContain("setVisibleProjectSessionCounts: homeUiStateManager.createSetter(\"visibleProjectSessionCounts\")");
  expect(pageSource).toContain("const visibleSessionCount = visibleProjectSessionCounts[group.path] ?? PROJECT_SESSION_DISPLAY_BATCH_SIZE;");
  expect(pageSource).toContain("const visibleRuns = group.runs.slice(0, visibleSessionCount);");
  expect(pageSource).toContain("const hiddenSessionCount = Math.max(0, group.runs.length - visibleRuns.length);");
  expect(pageSource).toContain("visibleRuns.map((run) => {");
  expect(pageSource).toContain('t("conversation.sidebar.moreSessions")');
  expect(pageSource).toContain("onShowMoreProjectSessions(group.path)");
  expect(pageSource).toContain("homeUiStateManager.resetProjectSessionDisplayLimit(projectPath);");
  expect(pageSource).not.toContain("omni-visible-project-sessions");
});

test("failed runs surface recovery UI in the header and conversation feed", () => {
  expect(pageSource).toContain('selectedRun?.status === "failed"');
  expect(pageSource).toContain("Resume worker");
  expect(pageSource).toContain('const canRetryConversation = isDirectConversation;');
  expect(pageSource).toContain("Unstick latest");
  expect(pageSource).toContain("Run failed");
});

test("new conversations expose only direct control and existing direct runs lock the worker type", () => {
  expect(fs.existsSync(path.resolve(process.cwd(), "src/components/ConversationModePicker.tsx"))).toBe(false);
  expect(pageSource).not.toContain("ConversationModePicker");
  expect(pageSource).not.toContain("conversation.mode.direct.label");
  expect(pageSource).toContain('const shouldLockDirectWorker = Boolean(selectedRunId);');
  expect(pageSource).not.toContain("Direct worker:");
  expect(pageSource).toContain("lockedWorkerLabel={shouldLockDirectWorker ? lockedDirectWorkerLabel : null}");
  expect(pageSource).not.toContain('payload.launch.conversationMode');
});

test("starting a project-scoped conversation keeps the composer empty", () => {
  expect(pageSource).toContain('setDraftProjectPath(projectPath)');
  expect(pageSource).toContain('t("conversation.composer.placeholder.default")');
  expect(pageSource).not.toContain('setCommand(`${projectPath}/`)');
});

test("empty state centers the composer with the welcome stack instead of docking it to the bottom", () => {
  expect(pageSource).toContain("const renderComposer = (");
  expect(pageSource).toContain('{selectedRunId ? (');
  expect(pageSource).toContain('{t("conversation.welcome.beforeProject")}');
  expect(pageSource).toContain("const welcomeRepoName = resolveRepoName(currentProjectScope)");
  expect(pageSource).toContain('renderComposer("mt-2 w-full pt-0 sm:pt-0")');
  expect(pageSource).toContain('{selectedRunId ? renderComposer("w-full") : null}');
  expect(pageSource).toContain('className="omni-conversation-text-scale flex min-h-full w-full flex-col items-center justify-center pb-32 text-center [[data-omni-keyboard-open]_&]:py-4"');
  expect(pageSource).toContain('className="mx-auto mb-6 w-full max-w-3xl space-y-3 px-6 text-left"');
  expect(pageSource).toContain('className="mx-auto mb-8 w-full max-w-3xl -translate-y-8 px-6 text-[1.7rem] font-semibold leading-tight sm:mb-14 sm:translate-y-0 [[data-omni-keyboard-open]_&]:translate-y-0"');
  expect(pageSource).not.toContain('className="omni-conversation-text-scale mx-auto flex h-full w-full max-w-3xl flex-col items-center justify-center px-6 text-center"');
  expect(pageSource).not.toContain("Welcome to OmniHarness");
  expect(pageSource).not.toContain("{getConversationModeCopy(selectedConversationMode).description}");
});

test("live event updates reuse sidebar project derivations while typing stays responsive", () => {
  expect(pageSource).toContain("const groupedProjects = useMemo(() => buildConversationGroups({");
  expect(pageSource).toContain("}), [explicitProjects, plans, runs]);");
  expect(pageSource).toContain("() => filterConversationGroupsBySearch(groupedProjects, searchQuery),");
  expect(pageSource).toContain("[groupedProjects, searchQuery],");
  expect(pageSource).toContain("buildActiveConversationGroups({");
  expect(pageSource).toContain("}, [groupedProjects, state.messages, state.workers, state.agents, state.queuedMessages, readMarkers, searchQuery, selectedRunId]);");
});

test("a sidebar search with no results says so instead of claiming nothing was added", () => {
  const sidebarSource = readSource("src/components/home/ConversationSidebar.tsx");
  expect(sidebarSource).toContain('t(searchQuery ? "conversation.sidebar.empty.search" : "conversation.sidebar.empty.projects")');
  expect(sidebarSource).toContain('t(searchQuery ? "conversation.sidebar.empty.search" : "conversation.sidebar.empty.active")');
});
