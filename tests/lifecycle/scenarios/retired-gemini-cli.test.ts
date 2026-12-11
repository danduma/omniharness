import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { runs, workers } from "@/server/db/schema";
import { createRunId } from "@/server/runs/ids";
import { __resetNamedEventsForTests } from "@/server/events/named-events";
import { eventsRouteModule, conversationsRouteModule } from "@/../tests/helpers/runtime-routes";
import { startLifecycleHarness, type LifecycleServer } from "../harness/server";
import { LifecycleClient } from "../harness/client";
import { Chaos, NO_CHAOS } from "../harness/chaos";

let server: LifecycleServer;
let client: LifecycleClient;

beforeEach(async () => {
  __resetNamedEventsForTests();
  server = await startLifecycleHarness({ routes: [
    { pattern: "/api/events", module: eventsRouteModule },
    { pattern: "/api/conversations", module: conversationsRouteModule },
  ] });
  client = new LifecycleClient({ baseUrl: server.baseUrl, chaos: new Chaos(417, NO_CHAOS) });
});

afterEach(async () => { await client.close(); await server.stop(); });

describe("lifecycle harness — retired Gemini CLI", () => {
  it("refuses an old client request visibly without creating conversation or worker state", async () => {
    await client.bootstrapSnapshot();
    await client.subscribe({});
    const runId = createRunId();
    const response = await client.fetch("/api/conversations", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestedRunId: runId, preferredWorkerType: "gemini", command: "retired provider regression" }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Antigravity");
    const refused = await client.waitFor("runtime.worker_type_refused");
    expect(refused.payload).toMatchObject({ runId, workerType: "gemini", operation: "create", reason: "retired" });
    const surfaced = await client.waitFor("error.surfaced", {
      predicate: (frame) => (frame.payload as { code?: string })?.code === "worker.configuration.rejected",
    });
    expect(surfaced.payload).toMatchObject({ runId, surface: "toast" });
    expect(await db.select().from(runs).where(eq(runs.id, runId))).toEqual([]);
    expect(await db.select().from(workers).where(eq(workers.runId, runId))).toEqual([]);
  });
});
