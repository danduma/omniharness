import { expect, test } from "vitest";
import { workerPriority, WorkerPriorityManager } from "@/components/settings/WorkerPriorityManager";
import type { WorkerAvailability, WorkerType } from "@/interface/home/types";

function worker(type: WorkerType, status: "ok" | "error" = "ok"): WorkerAvailability {
  return {
    type, label: type,
    availability: { status, binary: status === "ok", apiKey: null, endpoint: null, message: "" },
    installation: { dir: null, path: null, command: type },
  };
}

const settings = { WORKER_ALLOWED_TYPES: JSON.stringify(["codex", "claude", "antigravity", "opencode"]) };
const catalog = [worker("opencode"), worker("claude", "error"), worker("antigravity"), worker("codex")];

test("moving an enabled worker skips unavailable rows without dropping their saved positions", () => {
  const priority = workerPriority(settings, catalog);
  expect(priority.ready).toEqual(["codex", "antigravity", "opencode"]);
  expect(priority.rows.map((row) => row.type)).toEqual([...priority.ready, "claude"]);
  expect(priority.move("codex", "opencode")).toEqual(["antigravity", "claude", "opencode", "codex"]);
  expect(priority.move("opencode", "codex")).toEqual(["opencode", "claude", "codex", "antigravity"]);
  expect(priority.move("codex", "claude")).toBeNull();
  expect(priority.toggle("claude")).toBeNull();
});

test("the last enabled and available worker stays enabled when another worker is offline", () => {
  const priority = workerPriority({ WORKER_ALLOWED_TYPES: '["codex","claude"]' }, catalog);
  expect(priority.toggle("codex")).toBeNull();
  expect(priority.toggle("opencode")).toEqual(["codex", "claude", "opencode"]);
  expect(priority.move("codex", "opencode")).toBeNull();
});

test("a second pointer cannot commit a drag and a catalog refresh invalidates a stale drop", () => {
  const manager = new WorkerPriorityManager();
  manager.start(5, "codex");
  manager.hover(5, "claude");
  manager.hover(6, "opencode");
  expect(manager.finish(6)).toBeNull();
  const drop = manager.finish(5)!;
  expect(workerPriority(settings, catalog).move(drop.type, drop.target)).toBeNull();
  expect(manager.finish(5)).toBeNull();
});

test("agent details start closed, switch exclusively and collapse on a second click", () => {
  const manager = new WorkerPriorityManager();
  expect(manager.getSnapshot().expanded).toBeNull();
  manager.toggleDetails("codex");
  expect(manager.getSnapshot().expanded).toBe("codex");
  manager.toggleDetails("claude");
  expect(manager.getSnapshot().expanded).toBe("claude");
  manager.toggleDetails("claude");
  expect(manager.getSnapshot().expanded).toBeNull();
});
