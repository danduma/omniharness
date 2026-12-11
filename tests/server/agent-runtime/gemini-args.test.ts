import { describe, expect, it } from "vitest";
import { AgentRuntimeManager } from "@/server/agent-runtime/manager";
import { getEventCursor, getNamedEventsSince } from "@/server/events/named-events";
import { SUPPORTED_WORKER_TYPES, parseAllowedWorkerTypes } from "@/shared/worker-types";
import { isSpawnableWorkerType } from "@/server/workers/availability";

// Historical Gemini conversations keep their ids and transcript. The removed
// runtime must never silently resume them or create a background pool worker.
describe("retired Gemini CLI", () => {
  it("is absent from supported workers and persisted allowlists", () => {
    expect(SUPPORTED_WORKER_TYPES).not.toContain("gemini");
    expect(parseAllowedWorkerTypes('["gemini", "antigravity"]')).toEqual(["antigravity"]);
    expect(isSpawnableWorkerType("gemini", { commandResolver: () => "/bin/gemini" })).toMatchObject({ ok: false });
  });

  it.each(["gemini", "gemini-cli", "geminicli"])("refuses %s before starting a process or prewarming a worker", async (type) => {
    const manager = new AgentRuntimeManager({ env: { OMNIHARNESS_MEMORY_TRACE: "0" } });
    const cursor = getEventCursor();
    try {
      await expect(manager.startAgent({ type, name: "retired-gemini", cwd: process.cwd(), command: process.execPath, args: [] }))
        .rejects.toThrow(/Gemini CLI.*Antigravity/);
      await expect(manager.prewarmWorker({ type, cwd: process.cwd() })).rejects.toThrow(/Gemini CLI.*Antigravity/);
      expect(manager.listAgents()).toEqual([]);
      const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
      expect(events.filter((event) => event.kind === "runtime.worker_type_refused")).toHaveLength(2);
      expect(events.filter((event) => event.kind === "error.surfaced" && event.code === "worker.configuration.rejected")).toHaveLength(2);
    } finally { manager.shutdownPools(); }
  });
});
