import { describe, expect, it } from "vitest";
import { PromptSuggestionManager, selectPromptSuggestion } from "@/interface/home/PromptSuggestionManager";
import { readPromptSuggestionText } from "@/shared/prompt-suggestion";

const text = (...parts: string[]) => ({ prompt: parts.map((part) => ({ type: "text", text: part })) });

describe("readPromptSuggestionText", () => {
  it.each([
    ["the likeliest one", [text("run the tests"), text("commit this")], "run the tests"],
    ["one line, without hidden characters", [text("run\n  the\u202e tests\u0007 ")], "run the tests"],
    ["the next one when the first is empty, too long or not plain text",
      [text("  "), text("x".repeat(301)), { prompt: [{ type: "resource_link", uri: "file:///a" }] }, text("commit this")], "commit this"],
    ["nothing once withdrawn", [], null],
    ["nothing from malformed data", [null, {}, { prompt: "x" }], null],
    ["nothing from a missing list", undefined, null],
  ])("reads %s", (_name, suggestions, expected) => {
    expect(readPromptSuggestionText(suggestions)).toBe(expected);
  });
});

describe("selectPromptSuggestion", () => {
  const promptSuggestion = { id: "1", text: "run the tests" };
  const base = { settings: {}, isDirectConversation: true, isBusy: false, agent: { promptSuggestion } };

  it("offers it only when it is the user's turn and suggestions are on", () => {
    expect(selectPromptSuggestion(base)).toBe(promptSuggestion);
    expect(selectPromptSuggestion({ ...base, isBusy: true })).toBeNull();
    expect(selectPromptSuggestion({ ...base, isDirectConversation: false })).toBeNull();
    expect(selectPromptSuggestion({ ...base, agent: null })).toBeNull();
    expect(selectPromptSuggestion({ ...base, agent: { promptSuggestion, pendingPermissions: [{}] } })).toBeNull();
    expect(selectPromptSuggestion({ ...base, settings: { PROMPT_SUGGESTIONS: "false" } })).toBeNull();
  });

  it("remembers each one that was turned down", () => {
    const manager = new PromptSuggestionManager();
    manager.dismiss("1");
    manager.dismiss("2");
    expect([...manager.getSnapshot().dismissedIds]).toEqual(["1", "2"]);
  });
});
