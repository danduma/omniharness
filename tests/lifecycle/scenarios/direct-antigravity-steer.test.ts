/** Greenhorn cdb14a42db1a — session/cancel killed Neon's background workers. */
import { describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { createFakeSteeringAcp } from "@/../tests/helpers/fake-steering-acp";
import { conversationMessagesRouteModule, conversationsRouteModule, eventsRouteModule } from "@/../tests/helpers/runtime-routes";
import { createAgentRuntimeServer } from "@/server/agent-runtime/http";
import { db } from "@/server/db";
import { executionEvents, queuedConversationMessages, runs, workers } from "@/server/db/schema";
import { readWorkerOutputEntries } from "@/server/workers/output-store";
import { startLifecycleHarness } from "../harness/server";
import { LifecycleClient } from "../harness/client";
import { Chaos, NO_CHAOS } from "../harness/chaos";

const { port } = vi.hoisted(() => {
  const port = 49_000 + Math.floor(Math.random() * 5_000);
  process.env.OMNIHARNESS_BRIDGE_URL = `http://127.0.0.1:${port}`;
  return { port };
});

vi.mock("@/server/git/auto-commit", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/git/auto-commit")>(),
  captureGitBaseline: () => null,
  autoCommitMilestone: () => ({ status: "skipped", reason: "disabled" }),
}));

describe("lifecycle — Antigravity steering", () => {
  it("keeps the original tool and turn alive across successive native prompts", async () => {
    const fake = createFakeSteeringAcp({ antigravity: true, turnDurationMs: 1_500 });
    const server = await startLifecycleHarness({ routes: [
      { pattern: "/api/events", module: eventsRouteModule },
      { pattern: "/api/conversations", module: conversationsRouteModule },
      { pattern: "/api/conversations/:id/messages", module: conversationMessagesRouteModule },
    ] });
    const client = new LifecycleClient({ baseUrl: server.baseUrl, chaos: new Chaos(97, NO_CHAOS) });
    const runtime = createAgentRuntimeServer({
      config: { agents: { antigravity: { command: fake.command, args: [] } } },
      env: { ...process.env, OMNIHARNESS_STEER_TIMEOUT_MS: "500" } as Record<string, string>,
    });
    let workerId: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        runtime.once("error", reject);
        runtime.listen(port, "127.0.0.1", resolve);
      });
      await client.bootstrapSnapshot();
      await client.subscribe({});
      const created = await client.fetch("/api/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          mode: "direct", command: "Keep five tasks running.",
          preferredWorkerType: "antigravity", allowedWorkerTypes: ["antigravity"],
        }),
      });
      const body = await created.json() as { runId: string };
      expect(created.status, JSON.stringify(body)).toBe(200);
      const { runId } = body;
      workerId = `${runId}-worker-1`;
      const worker = () => db.select().from(workers).where(eq(workers.runId, runId)).get();
      await vi.waitFor(() => expect(fake.methods().some((m) => m.method === "session/prompt")).toBe(true), { timeout: 5000 });
      const generation = (await worker())!.turnGeneration;
      const steers = ["Count them.", "Report their exit codes."];
      for (const content of steers) {
        const response = await client.fetch(`/api/conversations/${runId}/messages`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content, busyAction: "steer" }),
        });
        expect(await response.json()).toMatchObject({ interruption: { status: "injected" } });
        expect(await worker()).toMatchObject({ turnGeneration: generation, status: "working" });
      }

      await vi.waitFor(async () => {
        const run = await db.select().from(runs).where(eq(runs.id, runId)).get();
        expect(run?.status).toBe("done");
      }, { timeout: 6000 });
      const methods = fake.methods();
      expect(methods.map((m) => m.method)).not.toContain("session/cancel");
      expect(methods.map((m) => m.method)).not.toContain("_session/steering");
      const prompts = methods.filter((m) => m.method === "session/prompt");
      expect(prompts).toHaveLength(3);
      expect(prompts.slice(1).map((m) => m.params)).toEqual(steers.map((text) => ({
        sessionId: prompts[0].params!.sessionId, prompt: [{ type: "text", text }],
      })));
      const entries = await readWorkerOutputEntries(runId, workerId);
      expect(entries.filter((e) => e.toolCallId === "tool-1").map((e) => e.status)).toEqual(["in_progress", "completed"]);
      expect(entries.filter((e) => e.type === "user_input" || e.type === "message").map((e) => e.text)).toEqual([
        expect.stringContaining("Keep five tasks running."), expect.stringContaining("Working on:"), ...steers,
        "Steer received: Report their exit codes.",
      ]);
      const queue = await db.select().from(queuedConversationMessages).where(eq(queuedConversationMessages.runId, runId));
      expect(queue.map((row) => row.status)).toEqual(["delivered", "delivered"]);
      const events = await db.select().from(executionEvents).where(eq(executionEvents.runId, runId));
      expect(events.filter((e) => e.eventType === "queued_message_interrupt_injected")).toHaveLength(2);
      expect(events.map((e) => e.eventType)).not.toContain("queued_message_turn_cancelled");
    } finally {
      await client.close();
      await server.stop();
      if (workerId) await fetch(`http://127.0.0.1:${port}/agents/${workerId}`, { method: "DELETE" });
      runtime.closeAllConnections();
      await new Promise<void>((resolve) => runtime.close(() => resolve()));
      rmSync(fake.dir, { recursive: true, force: true });
    }
  }, 20_000);
});
