import { expect, it, vi } from "vitest";
import { buildWorkerModelCatalog } from "@/server/worker-models";

vi.mock("@/server/agent-runtime/tool-env", () => ({
  withManagedPath: () => ({}),
  resolveCodexCommand: () => "codex",
  resolveCommand: (command: string) => command,
}));

vi.mock("child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("child_process")>(),
  execFile(command: string, args: string[], options: { timeout: number }, done: (error: Error | null, result?: { stdout: string }) => void) {
    if (command !== "agy" || args[0] !== "models") return done(new Error("Unavailable"));
    if (options.timeout < 8_000) return done(new Error("Timed out before account models arrived"));
    done(null, { stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n" });
  },
}));

it("allows a slow Antigravity account lookup to populate the local catalog", async () => {
  const catalog = await buildWorkerModelCatalog();
  expect(catalog.antigravity.map(({ value }) => value)).toEqual(["gemini-4-neon-high"]);
});
