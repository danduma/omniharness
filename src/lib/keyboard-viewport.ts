/**
 * Mobile browsers (iOS Safari always, Chrome on Android by default) open the
 * soft keyboard over the page without shrinking the layout viewport, so
 * `100dvh` keeps including the area behind the keyboard. A full-height app
 * shell then has its bottom part, including a growing composer, stuck under
 * the keyboard where no scroll container can reach it.
 *
 * While the keyboard is open we pin the app shell to the visual viewport: the
 * shell becomes exactly as tall as the visible area and follows any pan the
 * browser applies, so every scroll container inside it ends at the top of the
 * keyboard.
 */

export interface KeyboardViewportInput {
  visualHeight: number;
  visualOffsetTop: number;
  visualScale: number;
  layoutHeight: number;
}

export interface KeyboardViewportFrame {
  height: number;
  offsetTop: number;
}

/** Smaller height losses are browser chrome (URL bar) rather than a keyboard. */
const MIN_KEYBOARD_HEIGHT_PX = 120;

export function computeKeyboardViewportFrame(input: KeyboardViewportInput): KeyboardViewportFrame | null {
  const { visualHeight, visualOffsetTop, visualScale, layoutHeight } = input;
  if (!Number.isFinite(visualHeight) || !Number.isFinite(layoutHeight) || visualHeight <= 0) return null;
  // Pinch zoom also shrinks the visual viewport; leave the layout alone then.
  if (Math.abs(visualScale - 1) > 0.01) return null;
  if (layoutHeight - visualHeight < MIN_KEYBOARD_HEIGHT_PX) return null;
  return {
    height: Math.round(visualHeight),
    offsetTop: Math.max(0, Math.round(visualOffsetTop)),
  };
}

export const KEYBOARD_OPEN_ATTRIBUTE = "data-omni-keyboard-open";
export const VIEWPORT_HEIGHT_VARIABLE = "--omni-viewport-height";
export const VIEWPORT_OFFSET_TOP_VARIABLE = "--omni-viewport-offset-top";

export function applyKeyboardViewportFrame(root: HTMLElement, frame: KeyboardViewportFrame | null) {
  if (!frame) {
    root.removeAttribute(KEYBOARD_OPEN_ATTRIBUTE);
    root.style.removeProperty(VIEWPORT_HEIGHT_VARIABLE);
    root.style.removeProperty(VIEWPORT_OFFSET_TOP_VARIABLE);
    return;
  }
  root.setAttribute(KEYBOARD_OPEN_ATTRIBUTE, "");
  root.style.setProperty(VIEWPORT_HEIGHT_VARIABLE, `${frame.height}px`);
  root.style.setProperty(VIEWPORT_OFFSET_TOP_VARIABLE, `${frame.offsetTop}px`);
}

let installed = false;

export function installKeyboardViewportSync(win: Window = window) {
  if (installed) return;
  const viewport = win.visualViewport;
  if (!viewport) return;
  installed = true;

  const sync = () => {
    applyKeyboardViewportFrame(win.document.documentElement, computeKeyboardViewportFrame({
      visualHeight: viewport.height,
      visualOffsetTop: viewport.offsetTop,
      visualScale: viewport.scale,
      layoutHeight: win.innerHeight,
    }));
  };

  viewport.addEventListener("resize", sync);
  viewport.addEventListener("scroll", sync);
  win.addEventListener("resize", sync);
  win.addEventListener("orientationchange", sync);
  sync();
}
