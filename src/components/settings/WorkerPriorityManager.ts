import type { WorkerAvailability, WorkerType } from "@/interface/home/types";
import { parseWorkerTypes } from "@/interface/home/utils";
import { StateManager } from "@/lib/state-manager";

interface Drag {
  pointerId: number;
  type: WorkerType;
  target: WorkerType;
}

export class WorkerPriorityManager extends StateManager<{ drag: Drag | null; expanded: WorkerType | null }> {
  constructor() {
    super({ drag: null, expanded: null });
  }

  toggleDetails(type: WorkerType) {
    this.setKey("expanded", (current) => current === type ? null : type);
  }

  start(pointerId: number, type: WorkerType) {
    this.setKey("drag", { pointerId, type, target: type });
  }

  hover(pointerId: number, target: WorkerType) {
    const { drag } = this.getSnapshot();
    if (drag?.pointerId === pointerId && drag.target !== target) {
      this.setKey("drag", { ...drag, target });
    }
  }

  finish(pointerId: number) {
    const { drag } = this.getSnapshot();
    if (drag?.pointerId !== pointerId) return null;
    this.setKey("drag", null);
    return drag;
  }
}

// The settings draft owns the order. Recompute the movable rows from the live catalog
// so a refresh during a drag cannot re-enable a missing worker or lose its setting.
export function workerPriority(settings: Record<string, string>, catalog: WorkerAvailability[]) {
  const configured = parseWorkerTypes(settings.WORKER_ALLOWED_TYPES);
  const ready = configured.filter((type) => catalog.some((item) => item.type === type && item.availability.status === "ok"));
  const rows = [
    ...ready.flatMap((type) => catalog.find((item) => item.type === type) ?? []),
    ...catalog.filter((item) => item.type !== "gemini" && !ready.includes(item.type)),
  ];

  function move(type: WorkerType, target: WorkerType) {
    const from = ready.indexOf(type);
    const to = ready.indexOf(target);
    if (from < 0 || to < 0 || from === to) return null;
    const reordered = [...ready];
    reordered.splice(from, 1);
    reordered.splice(to, 0, type);
    let next = 0;
    return configured.map((entry) => ready.includes(entry) ? reordered[next++] : entry);
  }

  function toggle(type: WorkerType) {
    if (!catalog.some((item) => item.type === type && item.availability.status === "ok")) return null;
    if (!ready.includes(type)) return [...configured, type];
    return ready.length > 1 ? configured.filter((entry) => entry !== type) : null;
  }

  return { rows, ready, move, toggle };
}
