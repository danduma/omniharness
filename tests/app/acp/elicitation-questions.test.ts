import { describe, expect, it } from "vitest";
import {
  elicitationQuestionContent,
  elicitationReplyContent,
  groupElicitationForm,
  isElicitationQuestionAnswered,
  parseElicitationReplyContext,
  presentElicitationOption,
  wordElicitationQuestions,
  type ElicitationQuestionDraft,
} from "@/lib/acp/elicitation-questions";
import { parseElicitationFields } from "@/lib/acp/elicitation-schema";

const single = { type: "string", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] };
const multi = { type: "array", items: { anyOf: [{ const: "1", title: "Bow" }, { const: "2", title: "Card" }] } };
const text = { type: "string", title: "Other" };

function group(properties: Record<string, unknown>) {
  return groupElicitationForm(parseElicitationFields({ type: "object", properties }));
}

function draft(overrides: Partial<ElicitationQuestionDraft>): ElicitationQuestionDraft {
  return { picks: [], customSelected: false, customText: "", note: "", text: "", delegated: false, ...overrides };
}

describe("elicitation questions", () => {
  it.each([
    ["Claude", { question_0: single, question_0_custom: text, question_1: multi, question_1_custom: text }],
    ["Antigravity", { q1: single, q1_other: text, q2: multi, q2_other: text }],
    ["older Claude", { question_0: single, question_1: multi, customAnswer: text }],
  ])("reads the %s form as two questions with a custom answer each", (_name, properties) => {
    const form = group(properties);
    expect(form.isQuestionnaire).toBe(true);
    expect(form.questions).toHaveLength(2);
    expect(form.questions.every((question) => question.custom !== null)).toBe(true);
    expect(form.otherFields).toEqual([]);
  });

  it("does not mistake an ordinary form for a questionnaire", () => {
    const form = group({ region: single, reason_other: text, host: { type: "string" } });
    expect(form.isQuestionnaire).toBe(false);
    expect(form.otherFields.map((field) => field.name)).toEqual(["reason_other", "host"]);
  });

  it("sends a pick, its note, typed text and extra picks to the right fields", () => {
    const [color, extras] = group({ q1: single, q1_other: text, q2: multi, q2_other: text }).questions;
    if (!color || !extras) throw new Error("expected questions");
    expect(elicitationQuestionContent(color, draft({ picks: ["1"], note: " darker " }))).toEqual({ q1: "1", q1_other: "darker" });
    // Typed text replaces the pick, and a leftover note does not leak into it.
    expect(elicitationQuestionContent(color, draft({ picks: ["1"], note: "darker", customSelected: true, customText: "Green" }))).toEqual({ q1_other: "Green" });
    // Text typed before switching back to an option is not sent.
    expect(elicitationQuestionContent(color, draft({ picks: ["2"], customText: "Green" }))).toEqual({ q1: "2" });
    expect(elicitationQuestionContent(extras, draft({ picks: ["1"], customSelected: true, customText: "Ribbon" }))).toEqual({ q2: ["1"], q2_other: "Ribbon" });
  });

  it("folds typed text into the answer when the form has one shared box", () => {
    const [color, extras] = group({ question_0: single, question_1: multi, customAnswer: text }).questions;
    if (!color || !extras) throw new Error("expected questions");
    expect(elicitationQuestionContent(color, draft({ customSelected: true, customText: "Green" }))).toEqual({ question_0: "Green" });
    expect(elicitationQuestionContent(extras, draft({ picks: ["1"], customSelected: true, customText: "Ribbon" }))).toEqual({ question_1: ["1", "Ribbon"] });
  });

  it("counts a delegated question as answered but sends nothing for it", () => {
    const [color] = group({ q1: single, q1_other: text }).questions;
    if (!color) throw new Error("expected a question");
    expect(isElicitationQuestionAnswered(color, draft({}))).toBe(false);
    expect(isElicitationQuestionAnswered(color, draft({ customSelected: true, customText: "  " }))).toBe(false);
    const delegated = draft({ delegated: true, picks: ["1"] });
    expect(isElicitationQuestionAnswered(color, delegated)).toBe(true);
    expect(elicitationQuestionContent(color, delegated)).toEqual({});
  });

  it("splits option text for display", () => {
    expect(presentElicitationOption({ value: "1", label: "(Recommended) Red — warm — bold" }))
      .toEqual({ title: "Red", description: "warm — bold", recommended: true });
    expect(presentElicitationOption({ value: "x", label: "Hide it (Recommended)", description: "Quick" }))
      .toEqual({ title: "Hide it", description: "Quick", recommended: true });
    expect(presentElicitationOption({ value: "x", label: "Full stack: web-only" }))
      .toEqual({ title: "Full stack: web-only", description: null, recommended: false });
  });
});

describe("replying to a question in the message box", () => {
  const schema = (properties: Record<string, unknown>) => ({ type: "object", properties });
  const agy = schema({ q1: single, q1_other: text, q2: multi, q2_other: text, q3: single, q3_other: text });
  const context = (openQuestion: string | null, content: Record<string, string | string[]>) => ({ requestId: 1, openQuestion, content });

  it("answers a lone question in the field its agent reads", () => {
    expect(elicitationReplyContent("Green", schema({ question_0: single, question_0_custom: text }))).toEqual({ question_0_custom: "Green" });
    expect(elicitationReplyContent("Green", schema({ q1: single, q1_other: text }))).toEqual({ q1_other: "Green" });
    expect(elicitationReplyContent("Green", schema({ question_0: single, customAnswer: text }))).toEqual({ customAnswer: "Green" });
  });

  it("answers the open question and keeps the picks made for the others", () => {
    expect(elicitationReplyContent("Green", agy, context("q3", { q1: "2", q2: ["1"], q3: "1" })))
      .toEqual({ q1: "2", q2: ["1"], q3_other: "Green" });
    expect(elicitationReplyContent("Ribbon", agy, context("q2", { q1: "2", q2: ["1"] })))
      .toEqual({ q1: "2", q2: ["1"], q2_other: "Ribbon" });
  });

  it("falls back to the first unanswered question, then to a note on the last", () => {
    expect(elicitationReplyContent("Green", agy)).toEqual({ q1_other: "Green" });
    expect(elicitationReplyContent("Green", agy, context(null, { q1: "2", q2: ["1"] }))).toEqual({ q1: "2", q2: ["1"], q3_other: "Green" });
    expect(elicitationReplyContent("and hurry", agy, context(null, { q1: "2", q2: ["1"], q3: "1", q3_other: "soon" })))
      .toEqual({ q1: "2", q2: ["1"], q3: "1", q3_other: "soon\nand hurry" });
  });

  it("drops fields the question never asked for", () => {
    expect(elicitationReplyContent("Green", agy, context("q1", { q9: "x" }))).toEqual({ q1_other: "Green" });
    expect(parseElicitationReplyContext({ requestId: 1, openQuestion: 4, content: { q1: "1", q2: [1], q3: {} } }))
      .toEqual({ requestId: 1, openQuestion: null, content: { q1: "1" } });
    expect(parseElicitationReplyContext({ content: {} })).toBeNull();
  });
});

// Built as codex-acp 2.18 builds it. `bare` is what an older server passes on:
// the SDK validator there drops `_meta` and option descriptions.
function codexForm(id: string, { header, bare = false }: { header?: string; bare?: boolean } = {}) {
  const codex = (value: object) => (bare ? {} : { _meta: { codex: value } });
  return {
    [id]: {
      type: "string",
      title: "Should I add a rule?",
      ...(header ? { description: header } : {}),
      ...codex({ isOther: true, isSecret: false }),
      oneOf: ["Yes", "Leave it", "None of the above"].map((label) => ({ const: label, title: label })),
    },
    [`${id}_note`]: { type: "string", title: "Additional answer or note", ...codex({ questionId: id, role: "user_note", isSecret: false }) },
  };
}

describe("Codex questions", () => {
  it.each([["question_0", false], ["question_0", true], ["adb_guard", false], ["adb_guard", true]])("groups %s with its note (bare: %s)", (id, bare) => {
    const form = group(codexForm(id, { bare }));
    expect(form.isQuestionnaire).toBe(true);
    expect(form.questions).toHaveLength(1);
    // "Something else" stands in for Codex's own catch-all option.
    expect(form.questions[0]?.field.options.map((option) => option.value)).toEqual(["Yes", "Leave it"]);
    expect(elicitationQuestionContent(form.questions[0]!, draft({ picks: ["Yes"], note: "Pixel only" })))
      .toEqual({ [id]: "Yes", [`${id}_note`]: "Pixel only" });
    expect(elicitationQuestionContent(form.questions[0]!, draft({ customSelected: true, customText: "Ask later" })))
      .toEqual({ [id]: "None of the above", [`${id}_note`]: "Ask later" });
  });

  it("answers from the message box in the shape Codex reads", () => {
    expect(elicitationReplyContent("Ask later", { type: "object", properties: codexForm("adb_guard") }))
      .toEqual({ adb_guard: "None of the above", adb_guard_note: "Ask later" });
  });

  it("recognises a Codex question that has no options", () => {
    const form = group({ branch: { type: "string", title: "Which branch?", _meta: { codex: { isOther: false, isSecret: false } } } });
    expect(form.isQuestionnaire).toBe(true);
  });

  it("says each question once", () => {
    const words = (properties: Record<string, unknown>, message: string) => wordElicitationQuestions(group(properties).questions, message);
    const question = "Should I add a rule?";
    expect(words(codexForm("question_0"), question)).toEqual({ intro: null, questions: [{ prompt: question, topic: null }] });
    expect(words({ ...codexForm("question_0"), ...codexForm("question_1") }, `${question} (+1 more)`).intro).toBeNull();
    // Codex: the title is the question. Claude: the title is the topic.
    expect(words(codexForm("adb", { header: "ADB guard" }), "Codex needs your input to continue."))
      .toEqual({ intro: null, questions: [{ prompt: question, topic: "ADB guard" }] });
    expect(words({ question_0: { ...single, title: "Scope" }, question_0_custom: text }, "How much should go?"))
      .toEqual({ intro: null, questions: [{ prompt: "How much should go?", topic: "Scope" }] });
  });
});
