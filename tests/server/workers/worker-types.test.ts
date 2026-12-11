import { describe, expect, it } from "vitest";
import { DEFAULT_WORKER_TYPES, normalizeWorkerType, parseAllowedWorkerTypes } from "@/shared/worker-types";

describe("normalizeWorkerType", () => {
  it("maps common claude aliases to the bridge-supported claude type", () => {
    expect(normalizeWorkerType("claude-code")).toBe("claude");
    expect(normalizeWorkerType("claude_code")).toBe("claude");
    expect(normalizeWorkerType("ClaudeCode")).toBe("claude");
  });

  it("maps common codex aliases to the bridge-supported codex type", () => {
    expect(normalizeWorkerType("codex-acp")).toBe("codex");
    expect(normalizeWorkerType("codex-cli")).toBe("codex");
  });

  it("passes already-supported types through", () => {
    expect(normalizeWorkerType("gemini")).toBe("gemini");
    expect(normalizeWorkerType("opencode")).toBe("opencode");
    expect(normalizeWorkerType("antigravity")).toBe("antigravity");
  });

  it("uses Antigravity for new defaults and filters retired Gemini configurations", () => {
    expect(DEFAULT_WORKER_TYPES).toContain("antigravity");
    expect(DEFAULT_WORKER_TYPES).not.toContain("gemini");
    for (const setting of [null, "", "invalid", "[]", "{}"])
      expect(parseAllowedWorkerTypes(setting)).toEqual(DEFAULT_WORKER_TYPES);
    expect(parseAllowedWorkerTypes('["gemini"]')).toEqual(DEFAULT_WORKER_TYPES);
  });
});
