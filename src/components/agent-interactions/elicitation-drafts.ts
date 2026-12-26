import { workerCardManager } from "@/components/component-state-managers";
import type { PendingWorkerElicitation } from "@/interface/home/worker-elicitations";
import {
  elicitationQuestionContent,
  groupElicitationForm,
  isChoiceField,
  type ElicitationQuestion,
  type ElicitationQuestionDraft,
  type ElicitationReplyContext,
} from "@/lib/acp/elicitation-questions";
import { parseElicitationFields, type ElicitationField, type ElicitationValue } from "@/lib/acp/elicitation-schema";

/**
 * Reads and writes one request's answers in `workerCardManager`, which owns
 * them so they survive a remount or reload. Keys are scoped by the request
 * prefix, which is also what clears them after sending.
 */

const ALL_CLOSED = ":none";

const read = workerCardManager.readElicitationDraft;
const write = workerCardManager.setElicitationDraft;

export function elicitationDraftPrefix(workerId: string, elicitation: PendingWorkerElicitation) {
  return [
    workerId,
    elicitation.sessionId ?? "session",
    elicitation.requestId,
    elicitation.toolCallId ?? "tool",
    "",
  ].join(":");
}

function optionKey(prefix: string, name: string, value: string) {
  return `${prefix}${name}:option:${value}`;
}

export function readQuestionDraft(prefix: string, { field }: ElicitationQuestion): ElicitationQuestionDraft {
  const stored = read(`${prefix}${field.name}`);
  const value = stored !== "" ? stored : String(field.defaultValue ?? "");
  const defaults = Array.isArray(field.defaultValue) ? field.defaultValue : [];
  const picks = field.kind === "multi_select"
    ? field.options.map((option) => option.value).filter((option) => {
        const checked = read(optionKey(prefix, field.name, option));
        return checked === "true" || (checked === "" && defaults.includes(option));
      })
    : field.options.map((option) => option.value).filter((option) => option === value);
  return {
    picks,
    customSelected: read(`${prefix}${field.name}:custom`) === "true",
    customText: read(`${prefix}${field.name}:other`),
    note: read(`${prefix}${field.name}:note`),
    text: isChoiceField(field) ? "" : value,
    delegated: read(`${prefix}${field.name}:delegated`) === "true",
  };
}

export function pickSingleOption(prefix: string, field: ElicitationField, value: string) {
  write(`${prefix}${field.name}:delegated`, "false");
  write(`${prefix}${field.name}:custom`, "false");
  write(`${prefix}${field.name}`, value);
}

export function toggleMultiOption(prefix: string, field: ElicitationField, value: string, checked: boolean) {
  write(`${prefix}${field.name}:delegated`, "false");
  write(optionKey(prefix, field.name, value), String(checked));
}

export function setCustomSelected(prefix: string, field: ElicitationField, selected: boolean) {
  write(`${prefix}${field.name}:delegated`, "false");
  write(`${prefix}${field.name}:custom`, String(selected));
}

export function setCustomText(prefix: string, field: ElicitationField, text: string) {
  write(`${prefix}${field.name}:other`, text);
}

export function setNote(prefix: string, field: ElicitationField, note: string) {
  write(`${prefix}${field.name}:note`, note);
}

export function isNoteOpen(prefix: string, field: ElicitationField) {
  return read(`${prefix}${field.name}:note-open`) === "true" || read(`${prefix}${field.name}:note`) !== "";
}

export function openNote(prefix: string, field: ElicitationField) {
  write(`${prefix}${field.name}:note-open`, "true");
}

/** Leave a question to the agent, dropping whatever had been chosen for it. */
export function delegateQuestion(prefix: string, field: ElicitationField) {
  write(`${prefix}${field.name}`, "");
  for (const option of field.kind === "multi_select" ? field.options : []) {
    write(optionKey(prefix, field.name, option.value), "false");
  }
  write(`${prefix}${field.name}:custom`, "false");
  write(`${prefix}${field.name}:note`, "");
  write(`${prefix}${field.name}:note-open`, "false");
  write(`${prefix}${field.name}:delegated`, "true");
}

export function setFieldText(prefix: string, field: ElicitationField, value: string) {
  write(`${prefix}${field.name}:delegated`, "false");
  write(`${prefix}${field.name}`, value);
}

/** Undefined means unset, so an untouched optional field is not sent at all. */
export function readFieldValue(prefix: string, field: ElicitationField): ElicitationValue | undefined {
  const stored = read(`${prefix}${field.name}`);
  if (field.kind === "boolean") return stored ? stored === "true" : field.defaultValue === true;
  const value = stored !== "" ? stored : field.defaultValue;
  return value === "" ? undefined : value;
}

export function readActiveQuestion(prefix: string, questions: readonly ElicitationQuestion[]) {
  const stored = read(`${prefix}active-question`);
  if (stored === ALL_CLOSED) return null;
  return questions.find((question) => question.field.name === stored) ?? questions[0] ?? null;
}

export function setActiveQuestion(prefix: string, question: ElicitationQuestion | null) {
  write(`${prefix}active-question`, question?.field.name ?? ALL_CLOSED);
}

/**
 * The form's state, for a message typed while it is open. Null for a plain
 * data form, where one message cannot stand in for the fields.
 */
export function readElicitationReplyContext(
  workerId: string,
  elicitation: PendingWorkerElicitation,
): ElicitationReplyContext | null {
  const form = groupElicitationForm(parseElicitationFields(elicitation.requestedSchema));
  if (!form.isQuestionnaire) return null;
  const prefix = elicitationDraftPrefix(workerId, elicitation);
  const open = form.questions.length > 1 ? readActiveQuestion(prefix, form.questions) : form.questions[0];
  return {
    requestId: elicitation.requestId,
    openQuestion: open?.field.name ?? null,
    content: Object.assign({}, ...form.questions.map((question) => (
      elicitationQuestionContent(question, readQuestionDraft(prefix, question))
    ))),
  };
}
