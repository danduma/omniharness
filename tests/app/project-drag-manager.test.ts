import { describe, expect, it } from "vitest";
import { projectAutoScrollVelocity, resolveProjectDropTarget } from "@/interface/home/ProjectDragManager";

describe("project drag", () => {
  // "b" is expanded, so most of it is session rows rather than its header.
  const slots = [
    { path: "a", top: 0, bottom: 30 },
    { path: "b", top: 40, bottom: 440 },
    { path: "c", top: 450, bottom: 480 },
  ];

  it("accepts a drop anywhere in the list and resolves it to the nearest gap", () => {
    expect(resolveProjectDropTarget(slots, "c", 150)).toEqual({ path: "b", placement: "before" });
    expect(resolveProjectDropTarget(slots, "a", 330)).toEqual({ path: "c", placement: "before" });
    expect(resolveProjectDropTarget(slots, "c", -200)).toEqual({ path: "a", placement: "before" });
    expect(resolveProjectDropTarget(slots, "a", 900)).toEqual({ path: "c", placement: "after" });
  });

  it("offers no target where the project already is", () => {
    expect(resolveProjectDropTarget(slots, "b", 60)).toBeNull();
    expect(resolveProjectDropTarget(slots, "b", 430)).toBeNull();
    expect(resolveProjectDropTarget([], "b", 0)).toBeNull();
  });

  it("scrolls only near the edges, faster the closer it gets", () => {
    expect(projectAutoScrollVelocity(300, 0, 600)).toBe(0);
    expect(projectAutoScrollVelocity(20, 0, 600)).toBeLessThan(0);
    expect(projectAutoScrollVelocity(590, 0, 600)).toBeGreaterThan(projectAutoScrollVelocity(560, 0, 600));
    expect(projectAutoScrollVelocity(5000, 0, 600)).toBe(projectAutoScrollVelocity(600, 0, 600));
  });
});
