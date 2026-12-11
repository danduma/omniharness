import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFrozenRecentOrder } from "@/interface/home/useFrozenRecentOrder";
import type { SidebarGroup } from "@/interface/home/types";

const refSlots: Array<{ current: unknown }> = [];
let refIndex = 0;

vi.mock("react", () => ({
  useRef: (initialValue: unknown) => {
    const index = refIndex;
    refIndex += 1;
    if (!refSlots[index]) {
      refSlots[index] = { current: initialValue };
    }
    return refSlots[index];
  },
}));

const useRenderFrozenRecentOrder = (
  groups: SidebarGroup[],
  active: boolean,
  allGroups: SidebarGroup[] = groups,
): SidebarGroup[] => {
  refIndex = 0;
  return useFrozenRecentOrder(groups, active, allGroups);
};

function group(path: string, runIds: string[], statusById: Record<string, string> = {}): SidebarGroup {
  return {
    path,
    name: path.split("/").pop() ?? path,
    runs: runIds.map((id) => ({
      id,
      path: `${path}/${id}`,
      title: `Run ${id}`,
      status: statusById[id] ?? "done",
      createdAt: "2026-06-15T10:00:00.000Z",
    })),
  };
}

describe("useFrozenRecentOrder", () => {
  beforeEach(() => {
    refSlots.length = 0;
    refIndex = 0;
  });

  it("keeps Recent tab membership and order fixed while refreshing live rows still present", () => {
    const firstRender = useRenderFrozenRecentOrder(
      [group("/project/a", ["old-unread", "working"], { "old-unread": "done", working: "running" })],
      true,
      [group("/project/a", ["new-unread", "old-unread", "working"])],
    );

    expect(firstRender[0].runs.map((run) => run.id)).toEqual(["old-unread", "working"]);

    const secondRender = useRenderFrozenRecentOrder(
      [group("/project/a", ["new-unread", "working"], { "new-unread": "done", working: "done" })],
      true,
    );

    expect(secondRender[0].runs.map((run) => run.id)).toEqual(["old-unread", "working"]);
    expect(secondRender[0].runs.find((run) => run.id === "working")?.status).toBe("done");
  });

  it("captures a fresh Recent tab snapshot after leaving and returning", () => {
    useRenderFrozenRecentOrder([group("/project/a", ["old-unread"])], true);
    useRenderFrozenRecentOrder([group("/project/a", ["old-unread"])], false);

    const reopened = useRenderFrozenRecentOrder([group("/project/a", ["new-unread"])], true);

    expect(reopened[0].runs.map((run) => run.id)).toEqual(["new-unread"]);
  });

  it("does not add existing groups becoming active or remove snapshotted groups while Recent stays open", () => {
    useRenderFrozenRecentOrder([group("/project/a", ["old-unread"])], true, [
      group("/project/a", ["old-unread"]),
      group("/project/b", ["new-unread"]),
    ]);

    const updated = useRenderFrozenRecentOrder([group("/project/b", ["new-unread"])], true);

    expect(updated.map((project) => project.path)).toEqual(["/project/a"]);
    expect(updated[0].runs.map((run) => run.id)).toEqual(["old-unread"]);
  });

  it("shows a newly forked conversation immediately without reordering existing rows", () => {
    useRenderFrozenRecentOrder([group("/project/a", ["source", "other"])], true);

    const updated = useRenderFrozenRecentOrder([
      group("/project/a", ["other", "fork", "source"], { fork: "running" }),
    ], true);

    expect(updated[0].runs.map((run) => run.id)).toEqual(["fork", "source", "other"]);
    expect(updated[0].runs[0].status).toBe("running");

    const next = useRenderFrozenRecentOrder([
      group("/project/a", ["other", "source", "fork"], { fork: "done" }),
    ], true);
    expect(next[0].runs.map((run) => run.id)).toEqual(["fork", "source", "other"]);
    expect(next[0].runs[0].status).toBe("done");
  });

  it("shows new conversations in new projects while Recent stays open", () => {
    useRenderFrozenRecentOrder([group("/project/a", ["source"])], true);

    const updated = useRenderFrozenRecentOrder([
      group("/project/b", ["fork"]),
      group("/project/a", ["source"]),
    ], true);

    expect(updated.map((project) => project.path)).toEqual(["/project/b", "/project/a"]);
    expect(updated[0].runs.map((run) => run.id)).toEqual(["fork"]);
  });

  it("refreshes snapshotted run status from the full live project list after a run leaves Recent", () => {
    useRenderFrozenRecentOrder(
      [group("/project/a", ["finished"], { finished: "running" })],
      true,
      [group("/project/a", ["finished"], { finished: "running" })],
    );

    const updated = useRenderFrozenRecentOrder(
      [],
      true,
      [group("/project/a", ["finished"], { finished: "done" })],
    );

    expect(updated[0].runs.map((run) => run.id)).toEqual(["finished"]);
    expect(updated[0].runs[0].status).toBe("done");
  });
});
