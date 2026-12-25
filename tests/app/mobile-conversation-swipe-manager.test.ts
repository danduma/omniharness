import { describe, expect, it } from "vitest";
import {
  hasScrollableHorizontalAncestor,
  MobileConversationSwipeManager,
} from "@/interface/home/MobileConversationSwipeManager";

const DRAWER_WIDTH = 300;

function touchPoint(
  clientX: number,
  clientY: number,
  timeStamp = 0,
  pointerId = 1,
  target?: EventTarget | null,
  currentTarget?: EventTarget | null,
) {
  return {
    button: 0,
    clientX,
    clientY,
    isPrimary: true,
    pointerId,
    pointerType: "touch",
    timeStamp,
    target,
    currentTarget,
  };
}

function touchSample(clientX: number, clientY: number, identifier = 1) {
  return { identifier, clientX, clientY };
}

function createManager() {
  const manager = new MobileConversationSwipeManager();
  manager.setDrawerWidth(DRAWER_WIDTH);
  return manager;
}

describe("MobileConversationSwipeManager", () => {
  it("starts dragging once a horizontal swipe clears the slop, then tracks the finger", () => {
    const manager = createManager();

    expect(manager.start(touchPoint(24, 160), true, "open")).toBe(true);
    expect(manager.move(touchPoint(28, 161, 10))).toBe(false);
    expect(manager.getSnapshot()).toEqual({ phase: "idle" });

    expect(manager.move(touchPoint(40, 162, 20))).toBe(true);
    expect(manager.getSnapshot()).toEqual({ phase: "dragging", offsetPx: 0, progress: 0 });

    expect(manager.move(touchPoint(115, 164, 200))).toBe(false);
    expect(manager.getSnapshot()).toEqual({ phase: "dragging", offsetPx: 75, progress: 0.25 });

    manager.move(touchPoint(900, 164, 400));
    expect(manager.getSnapshot()).toMatchObject({ offsetPx: DRAWER_WIDTH, progress: 1 });
  });

  it("springs back closed when an open drag is released before a quarter of the way", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(100, 162, 400));
    expect(manager.finish(touchPoint(100, 162, 600))).toBe("close");
    expect(manager.getSnapshot()).toEqual({ phase: "closing" });

    manager.handleDrawerOpenChangeComplete(false);
    expect(manager.getSnapshot()).toEqual({ phase: "idle" });
  });

  it("opens fully when an open drag is released past a quarter of the way", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(130, 162, 600));
    expect(manager.finish(touchPoint(130, 162, 800))).toBe("open");
    expect(manager.getSnapshot()).toEqual({ phase: "idle" });
  });

  it("lets a quick flick decide the outcome regardless of distance", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(70, 160, 40));
    expect(manager.finish(touchPoint(100, 160, 60))).toBe("open");

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(240, 160, 600));
    manager.move(touchPoint(200, 160, 620));
    expect(manager.finish(touchPoint(170, 160, 640))).toBe("close");
  });

  it("ignores a flick that stalled before the finger lifted", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(100, 160, 40));
    expect(manager.finish(touchPoint(100, 160, 500))).toBe("close");
  });

  it("drags the open drawer closed from inside it", () => {
    const manager = createManager();

    manager.start(touchPoint(280, 160), true, "close");
    expect(manager.move(touchPoint(260, 160, 20))).toBe(true);
    expect(manager.getSnapshot()).toEqual({ phase: "dragging", offsetPx: DRAWER_WIDTH, progress: 1 });

    manager.move(touchPoint(200, 162, 600));
    expect(manager.getSnapshot()).toEqual({ phase: "dragging", offsetPx: 240, progress: 0.8 });
    expect(manager.finish(touchPoint(200, 162, 800))).toBe("open");

    manager.start(touchPoint(280, 160), true, "close");
    manager.move(touchPoint(260, 160, 20));
    manager.move(touchPoint(170, 162, 600));
    expect(manager.finish(touchPoint(170, 162, 800))).toBe("close");

    manager.start(touchPoint(280, 160), true, "close");
    manager.move(touchPoint(260, 160, 20));
    manager.move(touchPoint(60, 162, 600));
    expect(manager.finish(touchPoint(60, 162, 800))).toBe("close");
  });

  it("does not drag the drawer the wrong way", () => {
    const manager = createManager();

    manager.start(touchPoint(104, 160), true, "open");
    expect(manager.move(touchPoint(24, 164, 20))).toBe(false);
    expect(manager.finish(touchPoint(24, 164, 40))).toBeNull();

    manager.start(touchPoint(32, 160), true, "close");
    expect(manager.move(touchPoint(112, 168, 20))).toBe(false);
    expect(manager.finish(touchPoint(112, 168, 40))).toBeNull();
  });

  it("abandons drags that are primarily vertical", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 80), true, "open");
    expect(manager.move(touchPoint(30, 120, 20))).toBe(false);
    expect(manager.move(touchPoint(140, 130, 40))).toBe(false);
    expect(manager.finish(touchPoint(140, 130, 60))).toBeNull();
    expect(manager.getSnapshot()).toEqual({ phase: "idle" });
  });

  it("ignores desktop pointers and non-compact layouts", () => {
    const manager = createManager();

    expect(manager.start({ ...touchPoint(24, 160), pointerType: "mouse" }, true)).toBe(false);
    expect(manager.move(touchPoint(104, 164, 20))).toBe(false);

    expect(manager.start(touchPoint(24, 160), false)).toBe(false);
    expect(manager.move(touchPoint(104, 164, 20))).toBe(false);
  });

  it("only tracks the primary pointer that began the gesture", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160, 0, 1), true, "open");
    expect(manager.move(touchPoint(104, 164, 20, 2))).toBe(false);
    expect(manager.move(touchPoint(104, 164, 20, 1))).toBe(true);
    expect(manager.finish(touchPoint(104, 164, 400, 2))).toBeNull();
  });

  it("settles a cancelled drag by position alone", () => {
    const manager = createManager();

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(100, 160, 40));
    expect(manager.cancel({ pointerId: 1 })).toBe("close");
    expect(manager.getSnapshot()).toEqual({ phase: "closing" });

    manager.start(touchPoint(24, 160), true, "open");
    manager.cancel({ pointerId: 1 });
    expect(manager.getSnapshot()).toEqual({ phase: "idle" });
  });

  it("notifies subscribers as the drag progresses", () => {
    const manager = createManager();
    let notifications = 0;
    const unsubscribe = manager.subscribe(() => {
      notifications += 1;
    });

    manager.start(touchPoint(24, 160), true, "open");
    manager.move(touchPoint(40, 160, 20));
    manager.move(touchPoint(60, 160, 40));
    expect(notifications).toBe(2);

    unsubscribe();
    manager.move(touchPoint(80, 160, 60));
    expect(notifications).toBe(2);
  });

  it("guards horizontal right-swipes against nested scroll containers while preserving vertical scroll, left scroll, and pinch-zoom", () => {
    const manager = createManager();

    // Rightward movement locks the touch guard to prevent native scroll cancellation.
    manager.start(touchPoint(40, 160), true, "open");
    expect(manager.startTouch(touchSample(40, 160), true, "open")).toBe(true);
    expect(manager.shouldPreventTouchMove([touchSample(41, 160)])).toBe(false);
    expect(manager.shouldPreventTouchMove([touchSample(45, 160)])).toBe(true);
    expect(manager.shouldPreventTouchMove([touchSample(80, 164)])).toBe(true);
    manager.endTouch([{ identifier: 1 }]);
    expect(manager.shouldPreventTouchMove([touchSample(100, 164)])).toBe(false);

    // Leftward movement allows native horizontal scrolling inside wide code/diff boxes.
    manager.start(touchPoint(260, 160), true, "open");
    manager.startTouch(touchSample(260, 160), true, "open");
    expect(manager.shouldPreventTouchMove([touchSample(252, 160)])).toBe(false);
    // Once locked native, reversing direction mid-scroll does not hijack it.
    expect(manager.shouldPreventTouchMove([touchSample(310, 160)])).toBe(false);
    manager.endTouch([{ identifier: 1 }]);

    // Vertical movement allows native vertical scrolling.
    manager.start(touchPoint(80, 160), true, "open");
    manager.startTouch(touchSample(80, 160), true, "open");
    expect(manager.shouldPreventTouchMove([touchSample(81, 170)])).toBe(false);
    expect(manager.shouldPreventTouchMove([touchSample(140, 172)])).toBe(false);
    manager.endTouch([{ identifier: 1 }]);

    // Multi-touch (pinch-zoom) never prevents default.
    manager.start(touchPoint(80, 160), true, "open");
    manager.startTouch(touchSample(80, 160), true, "open");
    expect(manager.shouldPreventTouchMove([touchSample(90, 160, 1), touchSample(200, 160, 2)])).toBe(false);
    manager.endTouch();
  });

  it("yields to horizontally scrolled ancestors only when scroll room remains in the swipe direction", () => {
    const overflowByElement = new WeakMap<object, string>();
    const ownerDocument = {
      defaultView: {
        getComputedStyle(element: object) {
          return { overflowX: overflowByElement.get(element) ?? "visible" };
        },
      },
    };
    const boundary = {
      scrollLeft: 0,
      scrollWidth: 390,
      clientWidth: 390,
      parentElement: null,
      ownerDocument,
    };
    let scrollLeft = 0;
    const scroller = {
      get scrollLeft() { return scrollLeft; },
      scrollWidth: 900,
      clientWidth: 300,
      parentElement: boundary,
      ownerDocument,
    };
    overflowByElement.set(scroller, "auto");
    const code = {
      scrollLeft: 0,
      scrollWidth: 900,
      clientWidth: 900,
      parentElement: scroller,
      ownerDocument,
    };
    const textNode = { parentElement: code };

    const manager = createManager();

    // At scrollLeft === 0, an "open" right-swipe cannot scroll the box left, so it opens the drawer.
    expect(hasScrollableHorizontalAncestor(textNode as unknown as EventTarget, boundary as unknown as EventTarget, "open")).toBe(false);
    expect(manager.start(touchPoint(40, 160, 0, 1, textNode as unknown as EventTarget, boundary as unknown as EventTarget), true, "open")).toBe(true);
    expect(manager.startTouch(touchSample(40, 160), true, "open", textNode as unknown as EventTarget, boundary as unknown as EventTarget)).toBe(true);

    // When scrolled right (scrollLeft > 0), right-swipe yields so the user can scroll back left.
    scrollLeft = 120;
    expect(hasScrollableHorizontalAncestor(textNode as unknown as EventTarget, boundary as unknown as EventTarget, "open")).toBe(true);
    expect(manager.start(touchPoint(40, 160, 0, 1, textNode as unknown as EventTarget, boundary as unknown as EventTarget), true, "open")).toBe(false);
    expect(manager.startTouch(touchSample(40, 160), true, "open", textNode as unknown as EventTarget, boundary as unknown as EventTarget)).toBe(false);

    // In "close" mode (swiping left), yields while room remains to scroll right, then allows at the right edge.
    expect(hasScrollableHorizontalAncestor(code as unknown as EventTarget, boundary as unknown as EventTarget, "close")).toBe(true);
    scrollLeft = 600;
    expect(hasScrollableHorizontalAncestor(code as unknown as EventTarget, boundary as unknown as EventTarget, "close")).toBe(false);
  });
});
