import {
  applyOtherAnswer,
  parseElicitationFields,
  type ElicitationField,
  type ElicitationOption,
  type ElicitationValue,
} from "./elicitation-schema";

/**
 * One question as the user should see it. Agents spell the same thing
 * differently on the wire:
 *
 * - Claude:       `question_0` + `question_0_custom`
 * - Antigravity:  `q1` + `q1_other`
 * - Codex:        `<any id>` + `<any id>_note`, plus a "None of the above" option
 * - older Claude: `question_0` ... + a single form-wide `customAnswer`
 *
 * Everything downstream works on this shape, so the free-text field is always
 * part of its question and never a question of its own.
 */
export type ElicitationQuestion = {
  field: ElicitationField;
  custom: {
    /** Where typed text goes: its own schema field, or the question's value. */
    fieldName: string | null;
    /** The agent accepts typed text beside a single-select pick. */
    allowsNote: boolean;
    /** The option that must be picked for typed text to count as the answer. */
    otherOption: string | null;
  } | null;
};

export type ElicitationForm = {
  questions: ElicitationQuestion[];
  /** Plain form inputs (typically MCP) that are not part of any question. */
  otherFields: ElicitationField[];
  /** The agent is asking the user things, as opposed to showing a data form. */
  isQuestionnaire: boolean;
};

export type ElicitationQuestionDraft = {
  picks: string[];
  customSelected: boolean;
  customText: string;
  note: string;
  /** Value of a question that has no options. */
  text: string;
  /** The user explicitly left this one to the agent. */
  delegated: boolean;
};

const GLOBAL_CUSTOM_FIELD = "customAnswer";
const COMPANION_PATTERN = /^(.+)_(?:custom|other)$/;
// Codex's box, for a server that has already dropped the field's markers.
const CODEX_NOTE_PATTERN = /^(.+)_note\d*$/;
const CODEX_NOTE_LABEL = "Additional answer or note";
/** Codex's way of saying "see the note"; "Something else" covers it. */
const CODEX_OTHER_OPTION = "None of the above";
const QUESTION_NAME_PATTERN = /^q(?:uestion)?_?\d+$/;
const BOILERPLATE_MESSAGE_PATTERN = /^(?:the agent has (?:a question|\d+ questions)|please answer the following questions?|codex needs your input to continue)\.?$/i;
const RECOMMENDED_PREFIX = /^\(recommended\)\s*/i;
const RECOMMENDED_SUFFIX = /\s*\(recommended\)$/i;

export function isChoiceField(field: ElicitationField) {
  return field.kind === "single_select" || field.kind === "multi_select";
}

function companionOwner(field: ElicitationField) {
  if (field.kind !== "text") return undefined;
  return field.noteFor
    ?? field.name.match(COMPANION_PATTERN)?.[1]
    ?? (field.label === CODEX_NOTE_LABEL ? field.name.match(CODEX_NOTE_PATTERN)?.[1] : undefined);
}

export function groupElicitationForm(fields: readonly ElicitationField[]): ElicitationForm {
  const choiceNames = new Set(fields.filter(isChoiceField).map((field) => field.name));
  const companions = new Map<string, ElicitationField>();
  for (const field of fields) {
    const owner = companionOwner(field);
    if (owner && choiceNames.has(owner)) companions.set(owner, field);
  }
  const companionNames = new Set([...companions.values()].map((field) => field.name));
  const hasGlobalCustom = choiceNames.size > companions.size
    && fields.some((field) => field.name === GLOBAL_CUSTOM_FIELD && field.kind === "text");

  const questions: ElicitationQuestion[] = [];
  const otherFields: ElicitationField[] = [];
  for (const field of fields) {
    if (companionNames.has(field.name) || (hasGlobalCustom && field.name === GLOBAL_CUSTOM_FIELD)) continue;
    if (isChoiceField(field)) {
      const companion = companions.get(field.name);
      const isCodexNote = companion !== undefined && (companion.noteFor !== undefined || companion.label === CODEX_NOTE_LABEL);
      const otherOption = isCodexNote && field.options.some((option) => option.value === CODEX_OTHER_OPTION)
        ? CODEX_OTHER_OPTION
        : null;
      questions.push({
        field: otherOption
          ? { ...field, options: field.options.filter((option) => option.value !== otherOption) }
          : field,
        custom: companion
          ? { fieldName: companion.name, allowsNote: true, otherOption }
          : hasGlobalCustom
            // One shared box cannot answer several questions, so with more
            // than one the text is folded into the question it was typed in.
            ? { fieldName: choiceNames.size === 1 ? GLOBAL_CUSTOM_FIELD : null, allowsNote: false, otherOption: null }
            : null,
      });
    } else if (field.asksUser || QUESTION_NAME_PATTERN.test(field.name)) {
      questions.push({ field, custom: null });
    } else {
      otherFields.push(field);
    }
  }

  return {
    questions,
    otherFields,
    isQuestionnaire: questions.length > 0
      && otherFields.length === 0
      && questions.every((question) => question.custom !== null || question.field.asksUser || QUESTION_NAME_PATTERN.test(question.field.name)),
  };
}

/** "The agent has 4 questions." says nothing the form does not already show. */
export function meaningfulElicitationMessage(message: string | null | undefined): string | null {
  const text = message?.trim() ?? "";
  return text && !BOILERPLATE_MESSAGE_PATTERN.test(text) ? text : null;
}

/**
 * Word a questionnaire so that nothing is said twice. Agents put the question
 * in the field's title, its description or the request's message, sometimes in
 * two of them, with a short topic in whichever is left.
 */
export function wordElicitationQuestions(questions: readonly ElicitationQuestion[], rawMessage: string | null | undefined) {
  const message = meaningfulElicitationMessage(rawMessage);
  const texts = questions.map(({ field }) => [...new Set([field.titled ? field.label : null, field.description])]
    .filter((text): text is string => text !== null));
  // Codex sums up several questions as "<first question> (+2 more)".
  const isRepeated = message !== null && texts.flat().some((text) => (
    message === text || (message.startsWith(text) && /^ \(\+\d+ more\)$/.test(message.slice(text.length)))
  ));
  let intro = isRepeated ? null : message;
  const [only] = texts;
  if (intro && questions.length === 1 && only && only.length < 2) {
    // Claude sends a lone question as the message, and only its topic here.
    only.push(intro);
    intro = null;
  }
  return {
    intro,
    questions: texts.map((candidates) => {
      const [prompt = null, topic = null] = [...candidates].sort((a, b) => b.length - a.length);
      return { prompt, topic };
    }),
  };
}

/**
 * Split an option into what to scan and what to read. Display only: the value
 * sent back is always the option's original `value`.
 */
export function presentElicitationOption(option: ElicitationOption) {
  const separator = option.description ? null : option.label.match(/\s+[—–]\s+/);
  const rawTitle = separator?.index ? option.label.slice(0, separator.index) : option.label;
  const description = option.description
    ?? (separator?.index ? option.label.slice(separator.index + separator[0].length).trim() : "");
  const title = rawTitle.trim().replace(RECOMMENDED_PREFIX, "").replace(RECOMMENDED_SUFFIX, "").trim();
  const recommended = title !== rawTitle.trim();
  return title
    ? { title, description: description || null, recommended }
    : { title: option.label, description: option.description ?? null, recommended: false };
}

export function isElicitationQuestionAnswered(question: ElicitationQuestion, draft: ElicitationQuestionDraft) {
  return draft.delegated || Object.keys(elicitationQuestionContent(question, draft)).length > 0;
}

/** Typed text as the whole answer to a single-value question. */
function typedAnswerContent({ field, custom }: ElicitationQuestion, text: string): Record<string, ElicitationValue> {
  return {
    ...(custom?.otherOption ? { [field.name]: custom.otherOption } : {}),
    [custom?.fieldName ?? field.name]: text,
  };
}

/** Schema fields for one question. An unanswered question contributes nothing. */
export function elicitationQuestionContent(
  question: ElicitationQuestion,
  draft: ElicitationQuestionDraft,
): Record<string, ElicitationValue> {
  const { field, custom } = question;
  if (draft.delegated) return {};
  if (!isChoiceField(field)) {
    return draft.text.trim() ? { [field.name]: draft.text } : {};
  }

  const typed = custom && draft.customSelected ? draft.customText.trim() : "";
  if (field.kind === "multi_select") {
    const picks = typed && custom?.fieldName === null
      ? applyOtherAnswer(field, draft.picks, typed)
      : draft.picks;
    return {
      ...(Array.isArray(picks) && picks.length > 0 ? { [field.name]: picks } : {}),
      ...(typed && custom?.fieldName ? { [custom.fieldName]: typed } : {}),
    };
  }

  if (custom && draft.customSelected) {
    return typed ? typedAnswerContent(question, typed) : {};
  }
  const pick = draft.picks[0];
  if (pick === undefined) return {};
  const note = custom?.allowsNote ? draft.note.trim() : "";
  return {
    [field.name]: pick,
    ...(note && custom?.fieldName ? { [custom.fieldName]: note } : {}),
  };
}

/**
 * What the form held when the user replied in the message box instead. The
 * form's state lives in the client, so the message has to carry it.
 */
export type ElicitationReplyContext = {
  requestId: number;
  /** The question that was open, or null when all were folded away. */
  openQuestion: string | null;
  /** Answers already given in the form. */
  content: Record<string, ElicitationValue>;
};

export function parseElicitationReplyContext(value: unknown): ElicitationReplyContext | null {
  if (typeof value !== "object" || value === null) return null;
  const { requestId, openQuestion, content } = value as Record<string, unknown>;
  if (typeof requestId !== "number" || !Number.isFinite(requestId)) return null;
  const answers = typeof content === "object" && content !== null && !Array.isArray(content) ? content : {};
  return {
    requestId,
    openQuestion: typeof openQuestion === "string" ? openQuestion : null,
    content: Object.fromEntries(Object.entries(answers).filter(([, item]) => (
      typeof item === "string"
      || typeof item === "number"
      || typeof item === "boolean"
      || (Array.isArray(item) && item.every((entry) => typeof entry === "string"))
    ))) as Record<string, ElicitationValue>,
  };
}

/**
 * Turn a chat message into the answer to a pending question.
 *
 * It answers the open question, as "Something else" would, and keeps what the
 * form already held for the others. Agents ignore fields they did not ask for
 * and read a missing one as skipped, so the text must land on a real field.
 */
export function elicitationReplyContent(
  text: string,
  requestedSchema: unknown,
  context: ElicitationReplyContext | null = null,
): Record<string, ElicitationValue> {
  const fields = parseElicitationFields(requestedSchema);
  if (!context && fields.some((field) => field.name === GLOBAL_CUSTOM_FIELD)) {
    return { [GLOBAL_CUSTOM_FIELD]: text };
  }
  const { questions, isQuestionnaire } = groupElicitationForm(fields);
  if (!isQuestionnaire) {
    const [only] = fields;
    return { [fields.length === 1 && only ? only.name : "response"]: text };
  }

  const names = new Set(fields.map((field) => field.name));
  const content = Object.fromEntries(Object.entries(context?.content ?? {}).filter(([name]) => names.has(name)));
  const isAnswered = ({ field, custom }: ElicitationQuestion) => (
    content[field.name] !== undefined || (custom?.fieldName ? content[custom.fieldName] !== undefined : false)
  );
  const open = questions.find((question) => question.field.name === context?.openQuestion);
  const target = open ?? questions.find((question) => !isAnswered(question)) ?? questions.at(-1)!;
  const { field, custom } = target;

  if (field.kind === "multi_select") {
    // Picks and typed text add up, exactly as they do in the form.
    if (custom?.fieldName) return { ...content, [custom.fieldName]: text };
    return { ...content, [field.name]: applyOtherAnswer(field, content[field.name] ?? [], text) };
  }
  if (!open && isAnswered(target)) {
    // Every question was settled, so this is a remark on top of the answers.
    const name = custom?.fieldName ?? field.name;
    const existing = content[name];
    return { ...content, [name]: existing === undefined ? text : `${String(existing)}\n${text}` };
  }
  delete content[field.name];
  return { ...content, ...typedAnswerContent(target, text) };
}
