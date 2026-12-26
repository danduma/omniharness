import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { InlineElicitation } from "@/components/agent-interactions/InlineElicitation";

type Schema = Parameters<typeof InlineElicitation>[0]["elicitation"]["requestedSchema"];

function render(workerId: string, message: string, properties: Record<string, unknown>) {
  return renderToStaticMarkup(<InlineElicitation
    workerId={workerId}
    elicitation={{
      requestId: 1,
      requestedAt: "2026-12-26T04:00:00.000Z",
      sessionId: "session",
      toolCallId: "tool",
      message,
      requestedSchema: { type: "object", properties } as Schema,
    }}
    onRespond={() => undefined}
  />);
}

const OTHER = { type: "string", title: "Other" };

// Recorded from `agy acp`: options are numbered and each question has a `_other` box.
const ANTIGRAVITY_FORM = {
  q1: { type: "string", title: "Which color?", oneOf: [{ const: "1", title: "(Recommended) Red — warm" }, { const: "2", title: "Blue — cool" }] },
  q1_other: { ...OTHER, description: "Optional free-form answer to: Which color?" },
  q2: { type: "array", title: "Which extras?", items: { anyOf: [{ const: "1", title: "Bow" }, { const: "2", title: "Card" }] } },
  q2_other: { ...OTHER, description: "Optional free-form answer to: Which extras?" },
};

describe("inline agent questions", () => {
  it("renders a lone multi-select with the message as its prompt", () => {
    const html = render("single", "Do you have unfair access to any of these niches?", {
      question_0: {
        type: "array",
        title: "Niche access",
        items: { anyOf: [{ const: "Agencies", title: "Agencies" }, { const: "No special access", title: "No special access" }] },
      },
      customAnswer: OTHER,
    });
    expect(html.match(/Do you have unfair access/g)).toHaveLength(1);
    // Two options plus "Something else", which hides its box until chosen.
    expect(html.match(/type="checkbox"/g)).toHaveLength(3);
    expect(html).not.toContain("<textarea");
    expect(html).toContain(">Send<");
    expect(html).not.toContain("answered");
  });

  it("opens one Antigravity question at a time and never lists Other as a question", () => {
    const html = render("agy", "The agent has 2 questions.", ANTIGRAVITY_FORM);
    expect(html).toContain("Agent needs 2 decisions");
    expect(html).toContain("0 of 2 answered");
    expect(html).not.toContain("The agent has 2 questions.");
    expect(html).not.toContain("Optional free-form answer to");
    expect(html).not.toContain(">Other<");
    expect(html.match(/<fieldset/g)).toHaveLength(1);
    expect(html).toContain("Which extras?");
    expect(html).not.toContain("Bow");
    // Recommended is a label, never a preselection.
    expect(html).toContain(">Red<");
    expect(html).toContain(">Recommended<");
    expect(html).not.toContain("checked");
  });

  it("shows Claude's full question and option descriptions", () => {
    const html = render("claude", "Please answer the following questions.", {
      question_0: {
        type: "string",
        title: "Scope",
        description: "How much should go?",
        oneOf: [{ const: "All of it", title: "All of it", description: "Removes 41 files" }],
      },
      question_0_custom: OTHER,
      question_1: { type: "string", title: "Archives", description: "Keep the archives?", oneOf: [{ const: "Yes", title: "Yes" }] },
      question_1_custom: OTHER,
    });
    expect(html).toContain("How much should go?");
    expect(html).toContain("Removes 41 files");
    expect(html).toContain("Keep the archives?");
    expect(html).not.toContain("Please answer the following questions.");
  });

  it("shows a Codex question once, with one place for a custom answer", () => {
    const question = "Should I add a tested update rule for your Pixel?";
    const html = render("codex", question, {
      question_0: {
        type: "string",
        title: question,
        oneOf: ["Yes, authorize it", "Leave the guard unchanged", "None of the above"].map((label) => ({ const: label, title: label })),
      },
      question_0_note: { type: "string", title: "Additional answer or note" },
    });
    expect(html.match(new RegExp(question.replace("?", "\\?"), "g"))).toHaveLength(1);
    expect(html.match(/type="radio"/g)).toHaveLength(3);
    expect(html).toContain("Something else");
    expect(html).not.toContain("None of the above");
    expect(html).not.toContain("Additional answer or note");
    expect(html).not.toContain("<textarea");
  });

  it("keeps an MCP data form as a plain form", () => {
    const html = render("mcp", "Connect the database", {
      host: { type: "string", title: "Host" },
      region: { type: "string", title: "Region", enum: ["eu", "us"] },
    });
    expect(html).toContain("Connect the database");
    expect(html.indexOf("Host")).toBeGreaterThan(-1);
    expect(html.indexOf("Region")).toBeGreaterThan(html.indexOf("Host"));
    expect(html).not.toContain("answered");
  });
});
