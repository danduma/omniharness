import { describe, expect, it } from "vitest";
import { getWorkerAvailabilityMessage, getWorkerSetupCommand, hasPendingCliSetup } from "@/components/settings/worker-availability-copy";
import { COMPOSER_WORKER_OPTIONS, DEFAULT_ALLOWED_WORKER_TYPES } from "@/interface/home/constants";
import { parseWorkerType } from "@/interface/home/utils";
import type { WorkerAvailability } from "@/shared/home-types";

function antigravity(status: "authenticated" | "unknown" | "not_authenticated" = "unknown"): WorkerAvailability {
  return {
    type: "antigravity", label: "Antigravity",
    installation: { command: "agy", path: "/Users/tester/.local/bin/agy", dir: "/Users/tester/.local/bin" },
    availability: { status: "ok", binary: true, apiKey: null, endpoint: null },
    authentication: { status, method: "keyring", setupCommand: "agy login", message: "" },
  };
}

describe("Antigravity setup guidance", () => {
  it("does not demand setup merely because the saved keyring login cannot be checked", () => {
    const worker = antigravity();
    expect(hasPendingCliSetup([worker])).toBe(false);
    expect(getWorkerAvailabilityMessage(worker)).toContain("Sign in only if the CLI asks");
    expect(hasPendingCliSetup([antigravity("authenticated")])).toBe(false);
    expect(hasPendingCliSetup([antigravity("not_authenticated")])).toBe(true);
    // A rebuilt frontend may briefly talk to the previous runner version.
    const oldRunner = antigravity();
    oldRunner.authentication!.method = "unknown";
    expect(hasPendingCliSetup([oldRunner])).toBe(false);
    expect(getWorkerAvailabilityMessage(oldRunner)).toContain("Sign in only if the CLI asks");
  });

  it("shows saved keyring authentication and prioritizes a missing binary over a sign-in command", () => {
    expect(getWorkerAvailabilityMessage(antigravity("authenticated"))).toContain("Saved Antigravity Google sign-in");
    const worker = antigravity();
    worker.availability = { ...worker.availability, status: "error", binary: false };
    expect(hasPendingCliSetup([worker])).toBe(true);
    expect(getWorkerSetupCommand(worker)).toBe("curl -fsSL https://antigravity.google/cli/install.sh | bash");
    expect(getWorkerAvailabilityMessage(worker)).toContain("not installed");
    expect(getWorkerAvailabilityMessage(worker)).not.toContain("agy login");
  });

  it("retires Gemini from new choices without losing the legacy type used by existing conversations", () => {
    expect(COMPOSER_WORKER_OPTIONS.map((option) => option.value)).toContain("antigravity");
    expect(COMPOSER_WORKER_OPTIONS.map((option) => option.value)).not.toContain("gemini");
    expect(JSON.parse(DEFAULT_ALLOWED_WORKER_TYPES)).not.toContain("gemini");
    expect(parseWorkerType("gemini")).toBe("gemini");
    expect(hasPendingCliSetup([{ ...antigravity(), type: "gemini", availability: { status: "error", binary: false, apiKey: null, endpoint: null } }])).toBe(false);
  });
});

it("says when Codex or Claude would run on a paid API key", () => {
  const worker = { ...antigravity("authenticated"), type: "codex", label: "Codex" } as WorkerAvailability;
  worker.authentication!.method = "api_key";
  expect(getWorkerAvailabilityMessage(worker)).toContain("billed per use");
  worker.authentication!.method = "session_file";
  expect(getWorkerAvailabilityMessage(worker)).toBeNull();
});
