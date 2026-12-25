import fs from "fs";
import path from "path";
import { expect, test } from "vitest";

const readSource = (relativePath: string) => fs.readFileSync(path.resolve(process.cwd(), relativePath), "utf8");

test("the compact conversation surface opens the existing mobile conversation list on a right swipe", () => {
  const conversationMainSource = readSource("src/components/home/ConversationMain.tsx");
  const conversationSidebarSource = readSource("src/components/home/ConversationSidebar.tsx");
  const homeAppSource = readSource("src/interface/home/HomeApp.tsx");
  const terminalSource = readSource("src/components/Terminal.tsx");
  const agentCommunicationCardSource = readSource("src/components/terminal/AgentCommunicationCard.tsx");
  const goalPlanCardSource = readSource("src/components/home/GoalPlanCard.tsx");

  expect(conversationMainSource).toContain("setMobileConversationListOpen: (open: boolean) => void;");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.start");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.move");
  expect(conversationMainSource).toContain("onPointerMove={handleConversationPointerMove}");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.finish");
  expect(conversationMainSource).toContain("onPointerCancel={handleConversationPointerCancel}");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.startTouch");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.shouldPreventTouchMove");
  expect(conversationMainSource).toContain("mobileConversationSwipeManager.endTouch");
  expect(conversationMainSource).toContain('{ passive: false }');
  expect(conversationMainSource).toContain('viewportClassName="touch-pan-y touch-pinch-zoom lg:touch-auto"');
  expect(conversationMainSource).not.toContain("setPointerCapture");
  expect(homeAppSource).toContain("setMobileConversationListOpen={setMobileNavOpen}");

  // Wrapped command/protocol output boxes inside the conversation must not let
  // nested overflow-auto containers swallow horizontal right-swipes on touch.
  const activityPaneSource = terminalSource.slice(
    terminalSource.indexOf("function ActivityPane"),
    terminalSource.indexOf("type DiffDisplayRow"),
  );
  expect(activityPaneSource).toContain("touch-pan-y touch-pinch-zoom lg:touch-auto");
  expect(terminalSource).toContain(
    'className="mt-2 max-h-80 overflow-auto touch-pan-y touch-pinch-zoom lg:touch-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 font-mono text-xs"',
  );
  expect(terminalSource).toContain(
    'className="mt-2 max-h-80 overflow-auto touch-pan-y touch-pinch-zoom lg:touch-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border bg-muted/30 p-3 text-xs"',
  );
  expect(agentCommunicationCardSource).toContain("touch-pan-y touch-pinch-zoom lg:touch-auto");
  expect(goalPlanCardSource).toContain("touch-pan-y touch-pinch-zoom lg:touch-auto");

  expect(conversationSidebarSource).toContain("mobileConversationSwipeManager.start");
  expect(conversationSidebarSource).toContain('mobileConversationSwipeManager.start(event, runnerControlsMode === "mobile", "close")');
  expect(conversationSidebarSource).toContain("mobileConversationSwipeManager.move(event)");
  expect(conversationSidebarSource).toContain("onPointerMove={handleSidebarPointerMove}");
  expect(conversationSidebarSource).toContain('mobileConversationSwipeManager.finish(event) === "close"');
  expect(conversationSidebarSource).toContain("onPointerCancel={handleSidebarPointerCancel}");
  expect(conversationSidebarSource).toContain('viewportClassName="touch-pan-y touch-pinch-zoom lg:touch-auto"');
  expect(conversationSidebarSource).not.toContain("setPointerCapture");
});
