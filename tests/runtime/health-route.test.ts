import { describe, expect, it } from "vitest";
import { createOmniRuntimeHttpRegistry } from "@/runtime/http/routes";
import { ensureRunnerIdentity } from "@/server/runner/identity";

describe("runner health route", () => {
  it("is minimal, state-free, unauthenticated, and cross-origin readable", async () => {
    const registry = createOmniRuntimeHttpRegistry();
    const response = await registry.handle(new Request(
      "http://runner.example/api/healthz",
      {
        headers: {
          origin: "https://interface.example",
          authorization: "Bearer invalid",
        },
      },
    ), { surface: "web" });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expect(response.json()).resolves.toEqual({ ok: true });
  });

  it("tells a browser whether this is the runner it asked for, without naming the runner", async () => {
    const { runnerInstanceId } = await ensureRunnerIdentity();
    const ask = async (runner: string) => {
      const response = await createOmniRuntimeHttpRegistry().handle(new Request(
        `http://localhost:3050/api/healthz?runner=${runner}`,
        { headers: { origin: "https://interface.example" } },
      ), { surface: "web" });
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      return response.text();
    };

    expect(JSON.parse(await ask(runnerInstanceId))).toEqual({ ok: true, isRunner: true });
    const other = await ask("another-runner");
    expect(JSON.parse(other)).toEqual({ ok: true, isRunner: false });
    expect(other).not.toContain(runnerInstanceId);
  });

  it("derives health OPTIONS from registry metadata", async () => {
    const registry = createOmniRuntimeHttpRegistry();
    const response = await registry.handle(new Request(
      "http://runner.example/api/healthz",
      { method: "OPTIONS" },
    ), { surface: "web" });

    expect(response.status).toBe(204);
    expect(response.headers.get("allow")).toBe("GET, OPTIONS");
  });
});
