import { describe, expect, it } from "vitest";
import { dropResolvedAuthFailureEntries } from "@/lib/resolved-auth-failure-entries";

const failure = { type: "message", text: "Failed to authenticate: OAuth session expired and could not be refreshed" };

describe("dropResolvedAuthFailureEntries", () => {
  it("hides an auth failure once the agent carries on after it", () => {
    const entries = [
      { type: "user_input", text: "fix it" },
      failure,
      { type: "thought", text: "Looking at the screenshot" },
      { type: "tool_call", text: "Bash" },
    ];
    expect(dropResolvedAuthFailureEntries(entries)).toEqual([entries[0], entries[2], entries[3]]);
  });

  it("keeps the failure while it is still the latest agent output", () => {
    const entries = [{ type: "user_input", text: "fix it" }, failure, { type: "usage", text: "0/1000000" }];
    expect(dropResolvedAuthFailureEntries(entries)).toBe(entries);
  });

  it("keeps failures that carry more than the bare login error", () => {
    const entries = [
      { type: "message", text: "Failed to authenticate: OAuth session expired**Warning:** Goal cleared after an unrecoverable error." },
      { type: "message", text: "Back to work." },
    ];
    expect(dropResolvedAuthFailureEntries(entries)).toBe(entries);
  });

  it("does not treat a user retyping the error as agent progress", () => {
    const entries = [failure, { type: "user_input", text: "why did this fail?" }];
    expect(dropResolvedAuthFailureEntries(entries)).toBe(entries);
  });
});
