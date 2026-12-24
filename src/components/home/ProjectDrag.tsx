import type React from "react";
import { useEffect } from "react";
import { Folder, GripVertical } from "lucide-react";
import { projectDragManager } from "@/interface/home/ProjectDragManager";
import type { ProjectDropPlacement } from "@/interface/home/utils";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSelector } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";

// Each piece selects only what it draws. The list itself must not subscribe to
// the drag: re-rendering every session row per move is what made it lag.

export function ProjectDragRow({ path, reorderable, children }: {
  path: string;
  reorderable: boolean;
  children: React.ReactNode;
}) {
  const dragging = useManagerSelector(projectDragManager, (state) => reorderable && state.dragged?.path === path);
  return (
    <div
      data-project-drag-row="true"
      data-project-path={path}
      className={cn(
        "group relative mb-1 flex items-center justify-between gap-0.5 rounded px-2 hover:bg-muted/30",
        dragging && "opacity-40",
      )}
    >
      {children}
    </div>
  );
}

export function ProjectDropLine({ path }: { path: string }) {
  const placement = useManagerSelector(projectDragManager, (state) => state.drop?.path === path ? state.drop.placement : null);
  if (!placement) return null;
  return (
    <span
      aria-hidden="true"
      data-project-drop-line={placement}
      className={cn(
        // Above the lifted project, which would otherwise cover it.
        "pointer-events-none absolute inset-x-1 z-30 h-0.5 rounded-full bg-sky-500 dark:bg-sky-400",
        // Centred in the gap between projects, so it reads as "here" and not
        // as an underline belonging to one of them.
        placement === "before" ? "-top-[7px]" : "-bottom-[7px]",
      )}
    >
      <span className="absolute -left-1 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full bg-sky-500 dark:bg-sky-400" />
    </span>
  );
}

export function ProjectDragHandle({ path, name, onReorder }: {
  path: string;
  name: string;
  onReorder: (draggedPath: string, targetPath: string, placement: ProjectDropPlacement) => void;
}) {
  useI18nSnapshot();
  // A handle that goes away mid-drag never sees the pointer lift.
  useEffect(() => () => projectDragManager.cancel({ path }), [path]);
  const label = t("conversation.sidebar.dragProject", { project: name });

  return (
    <span
      data-project-drag-handle="true"
      className="flex h-6 w-4 shrink-0 cursor-grab touch-none items-center justify-center text-muted-foreground/55 transition-colors select-none [-webkit-touch-callout:none] hover:text-muted-foreground active:cursor-grabbing max-lg:-my-1 max-lg:-ml-2 max-lg:h-9 max-lg:w-8"
      aria-label={label}
      title={label}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        // Keeps the drawer's swipe-to-close from claiming the same touch.
        event.stopPropagation();
        if (event.button !== 0 || !event.isPrimary) return;
        const handle = event.currentTarget;
        const row = handle.closest<HTMLElement>("[data-project-drag-row]");
        const viewport = handle.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
        const surface = handle.closest<HTMLElement>("[data-conversation-sidebar-surface]");
        if (!row || !viewport || !surface) return;
        handle.setPointerCapture(event.pointerId);
        projectDragManager.start(event, { path, name }, { row, viewport, surface });
      }}
      onPointerMove={(event) => projectDragManager.move(event)}
      onPointerUp={(event) => {
        const drop = projectDragManager.finish(event);
        if (drop) onReorder(drop.draggedPath, drop.targetPath, drop.placement);
      }}
      onPointerCancel={(event) => projectDragManager.cancel({ pointerId: event.pointerId })}
      onLostPointerCapture={(event) => projectDragManager.cancel({ pointerId: event.pointerId })}
    >
      <GripVertical className="h-3.5 w-3.5 max-lg:h-4 max-lg:w-4" aria-hidden="true" />
    </span>
  );
}

/** The lifted project under the pointer. Rendered once per sidebar surface. */
export function ProjectDragPreview() {
  const dragged = useManagerSelector(projectDragManager, (state) => state.dragged);
  if (!dragged) return null;
  return (
    <div
      aria-hidden="true"
      data-project-drag-preview="true"
      className="pointer-events-none absolute left-0 top-0 z-20 flex items-center gap-2 rounded-md border border-border bg-background/85 px-2 text-sm font-medium text-foreground shadow-md will-change-transform"
      style={{
        width: dragged.width,
        height: dragged.height,
        transform: `translate3d(${dragged.left}px, ${dragged.top}px, 0)`,
      }}
    >
      <GripVertical className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
      <Folder className="h-4 w-4 shrink-0 text-primary/70" />
      <span className="truncate">{dragged.name}</span>
    </div>
  );
}
