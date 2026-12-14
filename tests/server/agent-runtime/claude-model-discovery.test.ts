import { describe, expect, it } from "vitest";
import { parseClaudeKnownModels } from "@/server/agent-runtime/manager";

describe("parseClaudeKnownModels", () => {
  it("keeps the adapter's canonical ids, names and order", () => {
    expect(parseClaudeKnownModels({
      knownModels: [
        { id: "claude-opus-5-5", name: "Opus 5.5" },
        { id: "claude-haiku-4-5-20251001", name: "Haiku 4.5" },
        { id: "claude-sonnet-5" },
      ],
      knownCandidates: [],
    })).toEqual([
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
      { value: "claude-sonnet-5", label: "claude-sonnet-5" },
    ]);
  });

  it("drops aliases, duplicates and malformed rows", () => {
    expect(parseClaudeKnownModels({
      knownModels: [
        { id: "opus", name: "Opus 5.5" },
        { id: "default" },
        null,
        { id: 7 },
        { id: "claude-fable-5-2", name: "Fable 5.2" },
        { id: "claude-fable-5-2", name: "Fable 5.2 again" },
      ],
    })).toEqual([{ value: "claude-fable-5-2", label: "Fable 5.2" }]);
  });

  it("rejects an answer without a model list so the caller falls back", () => {
    expect(() => parseClaudeKnownModels({})).toThrow(/knownModels/);
    expect(() => parseClaudeKnownModels(null)).toThrow(/knownModels/);
  });
});
