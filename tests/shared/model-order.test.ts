import { describe, expect, it } from "vitest";
import { sortModelCatalog, sortModelOptions } from "@/shared/model-order";

const values = (ids: string[]) => sortModelOptions(ids.map((value) => ({ value }))).map((option) => option.value);

describe("model display order", () => {
  it("sorts GPT models by version, newest first, then Astra before Sol before Terra before Luna", () => {
    expect(values([
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-luna",
      "gpt-6.3-sol",
      "gpt-6-sol",
      "gpt-6.3-astra",
      "gpt-6.10-sol",
      "gpt-5.6-luna",
      "gpt-5.6-terra",
    ])).toEqual([
      "gpt-6.10-sol",
      "gpt-6.3-astra",
      "gpt-6.3-sol",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-sol",
      "gpt-6.1-terra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
  });

  it("groups Claude models by family, newest first within each", () => {
    expect(values([
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-1",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-fable-5-2",
      "claude-sonnet-5-5",
      "claude-fable-5",
      "claude-sonnet-4-20250514",
    ])).toEqual([
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5-5",
      "claude-opus-5",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-sonnet-4-20250514",
      "claude-haiku-5-5",
    ]);
  });

  it("sorts provider-prefixed and gateway ids by the model they name", () => {
    expect(values([
      "anthropic/claude-sonnet-5",
      "openai/gpt-5.4-mini",
      "cliproxyapi:gpt-6.2-sol",
      "openai/gpt-5.4",
      "anthropic/claude-sonnet-5-5",
      "openai/gpt-6.3-astra",
    ])).toEqual([
      "openai/gpt-6.3-astra",
      "cliproxyapi:gpt-6.2-sol",
      "openai/gpt-5.4",
      "openai/gpt-5.4-mini",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-sonnet-5",
    ]);
  });

  it("keeps unrecognized models in reported order after GPT and Claude", () => {
    expect(values([
      "gemini-4-neon-xhigh",
      "refuseless/glm-5.3",
      "claude-opus-5",
      "gemini-4-neon-medium",
      "gpt-6-sol",
    ])).toEqual([
      "gpt-6-sol",
      "claude-opus-5",
      "gemini-4-neon-xhigh",
      "refuseless/glm-5.3",
      "gemini-4-neon-medium",
    ]);
  });

  it("sorts every list in a catalog and keeps option fields", () => {
    const catalog = sortModelCatalog({
      codex: [{ value: "gpt-6.2-sol", label: "GPT-6.2 Sol" }, { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
      claude: [{ value: "claude-opus-5-5", label: "Opus 5.5" }, { value: "claude-fable-5-2", label: "Fable 5.2" }],
      gemini: [],
    });
    expect(catalog.codex.map((option) => option.label)).toEqual(["GPT-6.3 Astra", "GPT-6.2 Sol"]);
    expect(catalog.claude.map((option) => option.label)).toEqual(["Fable 5.2", "Opus 5.5"]);
    expect(catalog.gemini).toEqual([]);
  });
});
