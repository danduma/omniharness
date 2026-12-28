export interface ComposerTextareaLike {
  style: { height: string };
  readonly scrollHeight: number;
  readonly clientHeight: number;
  scrollTop: number;
}

export interface ScrollPositionLike {
  scrollTop: number;
}

/**
 * Resize to the full content height and let the textarea's responsive CSS
 * max-height decide how much of that content is visible. Preserving scrollTop
 * keeps the browser's native caret-following decision across the measurement.
 *
 * Measuring collapses the textarea to `auto` for a moment, which makes every
 * scrolling ancestor shorter; the browser clamps their scroll positions to the
 * shorter range during that layout. Without restoring them, each keystroke
 * would jump a page the user had scrolled down back toward the top.
 */
export function resizeComposerTextarea(
  textarea: ComposerTextareaLike,
  scrollAncestors: readonly ScrollPositionLike[] = [],
) {
  const previousScrollTop = textarea.scrollTop;
  const previousAncestorScrollTops = scrollAncestors.map((ancestor) => ancestor.scrollTop);

  textarea.style.height = "auto";
  const contentHeight = textarea.scrollHeight;
  textarea.style.height = `${contentHeight}px`;

  scrollAncestors.forEach((ancestor, index) => {
    const previous = previousAncestorScrollTops[index] ?? 0;
    if (ancestor.scrollTop !== previous) ancestor.scrollTop = previous;
  });

  if (contentHeight > textarea.clientHeight) {
    const maxScrollTop = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
    textarea.scrollTop = Math.min(previousScrollTop, maxScrollTop);
  }
}

/** Ancestors (plus the page scroller) that are currently scrolled. */
export function collectScrolledAncestors(element: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = [];
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (node.scrollTop > 0) ancestors.push(node);
  }
  const pageScroller = element.ownerDocument.scrollingElement as HTMLElement | null;
  if (pageScroller && pageScroller.scrollTop > 0 && !ancestors.includes(pageScroller)) {
    ancestors.push(pageScroller);
  }
  return ancestors;
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  if (!view) return null;
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflowY = view.getComputedStyle(node).overflowY;
    if ((overflowY === "auto" || overflowY === "scroll") && node.scrollHeight > node.clientHeight) {
      return node;
    }
  }
  return null;
}

/**
 * The browser reveals the caret during the input event, before React renders
 * and the textarea grows. The growth can push the caret (and the send controls)
 * below the visible part of the scroll container, so scroll just enough to
 * bring them back. A composer too tall to fit only follows typing at its end;
 * scrolling to the end would hide a caret further up.
 */
export function keepComposerEndInView(textarea: HTMLTextAreaElement) {
  if (textarea.ownerDocument.activeElement !== textarea) return;
  const container = findScrollContainer(textarea);
  if (!container) return;

  const containerRect = container.getBoundingClientRect();
  const form = textarea.form;
  const formRect = form?.getBoundingClientRect();
  const formFits = formRect !== undefined && formRect.height <= containerRect.height;
  if (!formFits && textarea.selectionEnd !== textarea.value.length) return;
  const target = formFits ? formRect : textarea.getBoundingClientRect();
  const overflow = target.bottom - containerRect.bottom;
  if (overflow > 0) container.scrollTop += Math.ceil(overflow);
}

/**
 * Typing is not the only thing that hides the composer: the soft keyboard
 * opening shortens the scroll container, and attachments make the form taller.
 */
export function keepComposerEndInViewOnResize(textarea: HTMLTextAreaElement): () => void {
  const container = textarea.closest('[data-slot="scroll-area-viewport"]');
  if (!container || typeof ResizeObserver === "undefined") return () => {};
  const observer = new ResizeObserver(() => keepComposerEndInView(textarea));
  observer.observe(container);
  if (textarea.form) observer.observe(textarea.form);
  return () => observer.disconnect();
}

interface VirtualKeyboardLike {
  show(): void;
}

export interface SpellcheckKeyboardTextareaLike {
  focus(options?: FocusOptions): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

export interface SpellcheckKeyboardEnvironment {
  virtualKeyboard?: VirtualKeyboardLike | null;
  isActiveElement: () => boolean;
}

/**
 * Chrome on Android hides the soft keyboard while its spellcheck suggestion
 * menu is open and does not bring it back after a suggestion is picked, so the
 * user has to tap the textarea again to keep typing. The replacement arrives as
 * an `input` event with `inputType === "insertReplacementText"`; when that
 * happens, re-show the keyboard through the VirtualKeyboard API.
 *
 * `show()` only works while the focused element has
 * `virtualkeyboardpolicy="manual"`, so the policy is flipped for the call and
 * restored right after. The policy only decides whether focus/tap shows the
 * keyboard automatically; restoring it does not hide a visible keyboard.
 */
export function restoreKeyboardAfterSpellcheckReplacement(
  textarea: SpellcheckKeyboardTextareaLike,
  inputType: string | undefined,
  environment: SpellcheckKeyboardEnvironment,
): boolean {
  if (inputType !== "insertReplacementText") return false;
  const virtualKeyboard = environment.virtualKeyboard;
  if (!virtualKeyboard || typeof virtualKeyboard.show !== "function") return false;

  if (!environment.isActiveElement()) {
    textarea.focus({ preventScroll: true });
  }

  const previousPolicy = textarea.getAttribute("virtualkeyboardpolicy");
  textarea.setAttribute("virtualkeyboardpolicy", "manual");
  try {
    virtualKeyboard.show();
  } catch {
    // show() refuses without sticky user activation; the user can still tap to
    // bring the keyboard back, which is the pre-existing behaviour.
    return false;
  } finally {
    if (previousPolicy === null) {
      textarea.removeAttribute("virtualkeyboardpolicy");
    } else {
      textarea.setAttribute("virtualkeyboardpolicy", previousPolicy);
    }
  }
  return true;
}
