import { StateManager } from "@/lib/state-manager";
import type { ProjectDropPlacement } from "./utils";

const DRAG_START_SLOP_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_MAX_PX_PER_MS = 0.9;
const MAX_FRAME_MS = 32;

export type ProjectDropSlot = { path: string; top: number; bottom: number };
export type ProjectDropTarget = { path: string; placement: ProjectDropPlacement };

/**
 * Every height in the list belongs to its nearest gap between projects, so a
 * drop can land on session rows, the space between projects, or past either
 * end. The two gaps beside the dragged project would leave it where it is, so
 * they resolve to null.
 */
export function resolveProjectDropTarget(
  slots: readonly ProjectDropSlot[],
  draggedPath: string,
  y: number,
): ProjectDropTarget | null {
  if (slots.length === 0) return null;
  let nearestGap = 0;
  let nearestDistance = Number.POSITIVE_INFINITY;
  for (let gap = 0; gap <= slots.length; gap += 1) {
    const above = slots[gap - 1];
    const below = slots[gap];
    const gapY = above && below ? (above.bottom + below.top) / 2 : above ? above.bottom : below.top;
    const distance = Math.abs(y - gapY);
    if (distance < nearestDistance) {
      nearestGap = gap;
      nearestDistance = distance;
    }
  }

  const draggedIndex = slots.findIndex((slot) => slot.path === draggedPath);
  if (draggedIndex !== -1 && (nearestGap === draggedIndex || nearestGap === draggedIndex + 1)) {
    return null;
  }
  return nearestGap < slots.length
    ? { path: slots[nearestGap].path, placement: "before" }
    : { path: slots[slots.length - 1].path, placement: "after" };
}

/** Signed px/ms: speeds up the closer the pointer gets to (or past) an edge. */
export function projectAutoScrollVelocity(y: number, top: number, bottom: number) {
  const intoTop = top + AUTO_SCROLL_EDGE_PX - y;
  const intoBottom = y - (bottom - AUTO_SCROLL_EDGE_PX);
  const depth = Math.max(intoTop, intoBottom);
  if (depth <= 0) return 0;
  const speed = Math.min(1, depth / AUTO_SCROLL_EDGE_PX) * AUTO_SCROLL_MAX_PX_PER_MS;
  return intoTop > intoBottom ? -speed : speed;
}

type ProjectDragState = {
  /** The lifted row, positioned relative to the sidebar surface. */
  dragged: { path: string; name: string; left: number; top: number; width: number; height: number } | null;
  drop: ProjectDropTarget | null;
};

type ProjectDragSession = {
  pointerId: number;
  path: string;
  name: string;
  row: HTMLElement;
  viewport: HTMLElement;
  surface: HTMLElement;
  startX: number;
  startY: number;
  y: number;
  grabOffsetY: number;
  active: boolean;
  /** Where the list was before it collapsed, restored if nothing moves. */
  startScrollTop: number;
  frame: number | null;
  lastFrameAt: number;
};

function scrollRowTo(viewport: HTMLElement, row: HTMLElement, top: number) {
  viewport.scrollTop += row.getBoundingClientRect().top - top;
}

/**
 * Hides every session list (styled off `data-project-dragging`) so moves are
 * short. The list closes up around the lifted row: wherever scrolling alone
 * cannot keep the row under the pointer, padding makes up the difference.
 * Otherwise a small nudge would land on whichever project slid under it.
 */
function collapseSessions({ viewport, row }: ProjectDragSession) {
  const content = viewport.firstElementChild as HTMLElement;
  const top = row.getBoundingClientRect().top;
  viewport.style.overflowAnchor = "none";
  viewport.dataset.projectDragging = "true";
  scrollRowTo(viewport, row, top);
  const missing = row.getBoundingClientRect().top - top;
  if (Math.abs(missing) < 1) return;
  const side = missing < 0 ? "paddingTop" : "paddingBottom";
  content.style[side] = `${Number.parseFloat(getComputedStyle(content)[side]) + Math.abs(missing)}px`;
  scrollRowTo(viewport, row, top);
}

function restoreSessions({ viewport }: ProjectDragSession) {
  const content = viewport.firstElementChild as HTMLElement;
  delete viewport.dataset.projectDragging;
  viewport.style.overflowAnchor = "";
  content.style.paddingTop = "";
  content.style.paddingBottom = "";
}

const IDLE: ProjectDragState = { dragged: null, drop: null };

/**
 * Owns project reordering for mouse and touch. It runs on pointer events
 * because native drag and drop on touch screens needs a long press and paces
 * its own events, which made the drop line trail the finger.
 */
export class ProjectDragManager extends StateManager<ProjectDragState> {
  private session: ProjectDragSession | null = null;

  constructor() {
    super(IDLE);
  }

  start(
    pointer: { pointerId: number; clientX: number; clientY: number },
    project: { path: string; name: string },
    elements: { row: HTMLElement; viewport: HTMLElement; surface: HTMLElement },
  ) {
    this.cancel();
    this.session = {
      ...project,
      ...elements,
      pointerId: pointer.pointerId,
      startX: pointer.clientX,
      startY: pointer.clientY,
      y: pointer.clientY,
      grabOffsetY: 0,
      active: false,
      startScrollTop: elements.viewport.scrollTop,
      frame: null,
      lastFrameAt: 0,
    };
  }

  move(pointer: { pointerId: number; clientX: number; clientY: number }) {
    const session = this.session;
    if (!session || session.pointerId !== pointer.pointerId) return;
    session.y = pointer.clientY;
    if (!session.active) {
      if (Math.hypot(pointer.clientX - session.startX, pointer.clientY - session.startY) < DRAG_START_SLOP_PX) return;
      session.active = true;
      session.grabOffsetY = session.startY - session.row.getBoundingClientRect().top;
      collapseSessions(session);
      window.addEventListener("keydown", this.handleKeyDown, true);
    }
    this.track(session);
    if (session.frame === null && this.autoScrollVelocity(session) !== 0) {
      session.lastFrameAt = performance.now();
      session.frame = requestAnimationFrame(this.autoScroll);
    }
  }

  /** Ends the drag and returns where the project was dropped, if it moved. */
  finish(pointer: { pointerId: number; clientX: number; clientY: number }) {
    const session = this.session;
    if (!session || session.pointerId !== pointer.pointerId) return null;
    this.move(pointer);
    const { drop, dragged } = this.getSnapshot();
    this.cancel();
    if (drop && dragged) {
      // The new order commits before the next frame; keep the dropped project
      // where the pointer left it once the session lists are back.
      const { row, viewport, surface } = session;
      const top = surface.getBoundingClientRect().top + dragged.top;
      requestAnimationFrame(() => {
        if (row.isConnected) scrollRowTo(viewport, row, top);
      });
    }
    return drop ? { draggedPath: session.path, targetPath: drop.path, placement: drop.placement } : null;
  }

  cancel(owner?: { pointerId?: number; path?: string }) {
    const session = this.session;
    if (!session) return;
    if (owner?.pointerId !== undefined && owner.pointerId !== session.pointerId) return;
    if (owner?.path !== undefined && owner.path !== session.path) return;
    if (session.frame !== null) cancelAnimationFrame(session.frame);
    if (session.active) {
      window.removeEventListener("keydown", this.handleKeyDown, true);
      restoreSessions(session);
      session.viewport.scrollTop = session.startScrollTop;
    }
    this.session = null;
    this.update(IDLE);
  }

  private handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    this.cancel();
  };

  private autoScrollVelocity(session: ProjectDragSession) {
    const { top, bottom } = session.viewport.getBoundingClientRect();
    return projectAutoScrollVelocity(session.y, top, bottom);
  }

  private autoScroll = (now: number) => {
    const session = this.session;
    if (!session) return;
    session.frame = null;
    const velocity = this.autoScrollVelocity(session);
    if (velocity === 0) return;
    const elapsed = Math.min(MAX_FRAME_MS, Math.max(1, now - session.lastFrameAt));
    session.lastFrameAt = now;
    const before = session.viewport.scrollTop;
    // At least a whole pixel, since some engines round scrollTop.
    session.viewport.scrollTop = before + Math.sign(velocity) * Math.max(1, Math.abs(velocity) * elapsed);
    if (session.viewport.scrollTop === before) return;
    this.track(session);
    session.frame = requestAnimationFrame(this.autoScroll);
  };

  private track(session: ProjectDragSession) {
    const surface = session.surface.getBoundingClientRect();
    const viewport = session.viewport.getBoundingClientRect();
    const row = session.row.getBoundingClientRect();
    const slots = Array.from(session.viewport.querySelectorAll<HTMLElement>("[data-project-drop-path]"), (element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return { path: element.dataset.projectDropPath ?? "", top, bottom };
    });
    const drop = resolveProjectDropTarget(slots, session.path, session.y);
    const top = Math.max(viewport.top, Math.min(viewport.bottom - row.height, session.y - session.grabOffsetY));
    this.update({
      dragged: {
        path: session.path,
        name: session.name,
        left: row.left - surface.left,
        top: top - surface.top,
        width: row.width,
        height: row.height,
      },
      drop,
    });
  }
}

export const projectDragManager = new ProjectDragManager();
