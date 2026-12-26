"use client";

import React from "react";
import { Check, MessageCircleQuestion } from "lucide-react";
import { workerCardManager } from "@/components/component-state-managers";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  elicitationQuestionContent,
  groupElicitationForm,
  isChoiceField,
  isElicitationQuestionAnswered,
  meaningfulElicitationMessage,
  presentElicitationOption,
  type ElicitationForm,
  type ElicitationQuestion,
  type ElicitationQuestionDraft,
} from "@/lib/acp/elicitation-questions";
import {
  buildElicitationContent,
  hasInvalidElicitationField,
  hasMissingRequiredElicitationField,
  parseElicitationFields,
  type ElicitationField,
  type ElicitationValue,
} from "@/lib/acp/elicitation-schema";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import type { PendingWorkerElicitation } from "@/interface/home/worker-elicitations";
import {
  delegateQuestion,
  elicitationDraftPrefix,
  openNote,
  readActiveQuestion,
  readFieldValue,
  readQuestionDraft,
  setActiveQuestion,
  setFieldText,
} from "./elicitation-drafts";
import { ElicitationQuestionFields, elicitationLinkClass, focusAfterRender } from "./ElicitationQuestionFields";

export type ElicitationResponseInput = {
  workerId: string;
  requestId: number;
  action: "accept" | "decline" | "cancel";
  content?: Record<string, ElicitationValue>;
};

const secondaryButtonClass = "inline-flex h-8 items-center rounded-lg px-3 text-sm font-medium text-foreground ring-1 ring-inset ring-border transition-colors hover:bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

/** What to ask, and the short topic some agents send alongside it. */
function questionCopy(form: ElicitationForm, question: ElicitationQuestion, index: number, message: string | null) {
  const { field } = question;
  const label = field.titled ? field.label : null;
  if (!form.isQuestionnaire) return { prompt: field.label, topic: null, help: field.description };
  // A lone question is carried by the request's message instead of its field.
  const prompt = field.description ?? (form.questions.length === 1 ? message : null);
  return prompt
    ? { prompt, topic: label !== prompt ? label : null, help: null }
    : { prompt: label ?? t("worker.elicitation.fieldFallback", { number: index + 1 }), topic: null, help: null };
}

/** One line describing the answer given, for a collapsed question. */
function answerSummary(question: ElicitationQuestion, draft: ElicitationQuestionDraft) {
  if (draft.delegated) return t("worker.elicitation.delegated");
  if (!isChoiceField(question.field)) return draft.text.trim();
  const custom = draft.customSelected ? draft.customText.trim() : "";
  if (custom && question.field.kind === "single_select") return custom;
  const picks = question.field.options
    .filter((option) => draft.picks.includes(option.value))
    .map((option) => presentElicitationOption(option).title);
  return [...picks, ...(custom ? [custom] : [])].join(", ");
}

export function InlineElicitation({
  workerId,
  elicitation,
  onRespond,
  disabled = false,
  className,
}: {
  workerId: string;
  elicitation: PendingWorkerElicitation;
  onRespond?: (input: ElicitationResponseInput) => void | Promise<unknown>;
  disabled?: boolean;
  className?: string;
}) {
  useI18nSnapshot();
  useManagerSnapshot(workerCardManager);
  const isUrl = elicitation.mode === "url" && Boolean(elicitation.url);
  const safeUrl = isUrl && /^https?:\/\//i.test(elicitation.url ?? "") ? elicitation.url : null;
  const prefix = elicitationDraftPrefix(workerId, elicitation);
  const sendButtonId = `${prefix}send`;

  const fields = parseElicitationFields(elicitation.requestedSchema);
  const form = groupElicitationForm(fields);
  const entries = form.questions.map((question) => {
    const draft = readQuestionDraft(prefix, question);
    return { question, draft, answered: isElicitationQuestionAnswered(question, draft) };
  });
  const total = entries.length;
  const answeredCount = entries.filter((entry) => entry.answered).length;
  // Several questions are taken one at a time, the rest folded to a line each.
  const stepped = form.isQuestionnaire && total > 1;
  const active = stepped ? readActiveQuestion(prefix, form.questions) : null;
  const message = meaningfulElicitationMessage(elicitation.message);
  const title = stepped
    ? t("worker.elicitation.decisions", { count: total })
    : t("worker.elicitation.title");
  // A lone question shows the message as its own prompt; do not say it twice.
  const showMessage = form.isQuestionnaire
    ? message !== null && (stepped || form.questions[0]?.field.description != null)
    : true;

  const content = buildElicitationContent(fields, {
    ...Object.fromEntries(form.otherFields.map((field) => [field.name, readFieldValue(prefix, field)])),
    ...Object.assign({}, ...entries.map(({ question, draft }) => elicitationQuestionContent(question, draft))),
  });
  // Answering by typing satisfies a question even though its own field is empty.
  const missingRequired = hasMissingRequiredElicitationField(form.otherFields, content)
    || entries.some(({ question, draft, answered }) => question.field.required && (!answered || draft.delegated));
  // An agent reads a blank answer as "the user skipped it", so a question is
  // only ever left out on purpose. Plain data forms keep their optional fields.
  const unanswered = form.isQuestionnaire ? total - answeredCount : 0;
  const cannotSend = unanswered > 0 || missingRequired || hasInvalidElicitationField(fields, content);

  const submit = async (action: ElicitationResponseInput["action"]) => {
    try {
      await onRespond?.({
        workerId,
        requestId: elicitation.requestId,
        action,
        ...(action === "accept" ? { content } : {}),
      });
      workerCardManager.clearElicitationDrafts(prefix);
    } catch {
      // The mutation owner restores the pending interaction and surfaces the
      // error; retaining the request-token draft lets the user retry safely.
    }
  };

  const openQuestion = (question: ElicitationQuestion) => {
    setActiveQuestion(prefix, question);
    focusAfterRender(`${prefix}${question.field.name}:panel`);
  };

  /** Close a settled question and move to the next open one, or to Send. */
  const advance = (index: number) => {
    const next = [...entries.slice(index + 1), ...entries.slice(0, index)].find((entry) => !entry.answered);
    if (next) {
      openQuestion(next.question);
    } else {
      setActiveQuestion(prefix, null);
      focusAfterRender(sendButtonId);
    }
  };

  const renderOpenQuestion = (entry: (typeof entries)[number], index: number) => {
    const { question, draft, answered } = entry;
    const { prompt, topic, help } = questionCopy(form, question, index, message);
    const confirm = stepped && answered ? () => advance(index) : undefined;
    const isLastOpen = entries.every((other) => other === entry || other.answered);
    return (
      <fieldset
        key={question.field.name}
        id={`${prefix}${question.field.name}:panel`}
        tabIndex={stepped ? -1 : undefined}
        className={cn("min-w-0 outline-none", stepped && "py-2")}
      >
        <legend className="flex w-full gap-3">
          {stepped ? <QuestionMarker number={index + 1} state="active" /> : null}
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {topic ? <span className="block text-xs leading-5 text-muted-foreground">{topic}</span> : null}
            <span className="block text-sm font-semibold leading-5 text-foreground">{prompt}</span>
          </span>
        </legend>
        <div className={cn("pt-2", stepped && "sm:pl-8")}>
          {help ? <p className="pb-2 text-xs leading-5 text-muted-foreground">{help}</p> : null}
          <ElicitationQuestionFields
            question={question}
            draft={draft}
            prefix={prefix}
            prompt={prompt}
            disabled={disabled}
            onPicked={stepped ? () => advance(index) : undefined}
            onConfirm={confirm}
          />
          {stepped ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3">
              <button type="button" className={secondaryButtonClass} disabled={disabled || !confirm} onClick={confirm}>
                {t(isLastOpen ? "worker.elicitation.done" : "worker.elicitation.next")}
              </button>
              {question.field.required ? null : (
                <button
                  type="button"
                  className={elicitationLinkClass}
                  disabled={disabled}
                  onClick={() => {
                    delegateQuestion(prefix, question.field);
                    advance(index);
                  }}
                >
                  {t("worker.elicitation.delegate")}
                </button>
              )}
            </div>
          ) : null}
        </div>
      </fieldset>
    );
  };

  const renderClosedQuestion = (entry: (typeof entries)[number], index: number) => {
    const { question, draft, answered } = entry;
    const { prompt } = questionCopy(form, question, index, message);
    const note = question.custom?.allowsNote && question.field.kind === "single_select" && !draft.customSelected && !draft.delegated
      ? draft.note.trim()
      : "";
    const canAddNote = answered
      && !note
      && question.custom?.allowsNote === true
      && question.field.kind === "single_select"
      && !draft.customSelected
      && !draft.delegated;
    return (
      <div key={question.field.name} className="-mx-2 flex items-start gap-3 rounded-lg pr-2 transition-colors hover:bg-muted/60">
        <button
          type="button"
          aria-expanded={false}
          disabled={disabled}
          onClick={() => openQuestion(question)}
          className="group flex min-w-0 flex-1 items-start gap-3 rounded-lg py-1.5 pl-2 text-left text-sm leading-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60"
        >
          <QuestionMarker number={index + 1} state={answered ? "answered" : "open"} />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="block text-muted-foreground">{prompt}</span>
            {answered ? (
              <span className={cn("block font-medium text-foreground", draft.delegated && "font-normal italic")}>
                {answerSummary(question, draft)}
              </span>
            ) : null}
            {note ? <span className="block text-muted-foreground">{t("worker.elicitation.noteSummary", { note })}</span> : null}
          </span>
          {answered ? (
            <span className="shrink-0 text-xs font-medium leading-5 text-muted-foreground group-hover:text-foreground">
              {t("worker.elicitation.edit")}
            </span>
          ) : null}
        </button>
        {canAddNote ? (
          <button
            type="button"
            disabled={disabled}
            // Narrow cards keep the width for the answer; the open question
            // offers the same action.
            className={cn(elicitationLinkClass, "mt-1.5 hidden shrink-0 leading-5 sm:block")}
            onClick={() => {
              openNote(prefix, question.field);
              setActiveQuestion(prefix, question);
              focusAfterRender(`${prefix}${question.field.name}:note`);
            }}
          >
            {t("worker.elicitation.addNote")}
          </button>
        ) : null}
      </div>
    );
  };

  const renderPlainField = (field: ElicitationField) => {
    const inputId = `${prefix}${field.name}`;
    const value = readFieldValue(prefix, field);
    const inputProps = {
      id: inputId,
      disabled,
      value: String(value ?? ""),
      placeholder: t("worker.elicitation.inputPlaceholder"),
    };
    return (
      <div key={field.name} className="space-y-1.5">
        <label htmlFor={inputId} className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">{field.label}</label>
        {field.description ? (
          <p className="text-xs leading-5 text-muted-foreground">{field.description}</p>
        ) : null}
        {field.kind === "boolean" ? (
          <Switch
            id={inputId}
            checked={value === true}
            disabled={disabled}
            onCheckedChange={(checked) => setFieldText(prefix, field, String(checked))}
          />
        ) : field.kind === "number" ? (
          <Input {...inputProps} type="number" className="text-sm" onChange={(event) => setFieldText(prefix, field, event.target.value)} />
        ) : (
          <Textarea {...inputProps} className="min-h-16 text-sm" onChange={(event) => setFieldText(prefix, field, event.target.value)} />
        )}
      </div>
    );
  };

  return (
    <section
      className={cn(
        // Sits on the app's card surface like every other panel, with the sky
        // accent carried by a single edge rather than a full wash.
        "relative overflow-hidden rounded-xl bg-card p-4 pl-[1.0625rem] text-card-foreground ring-1 ring-foreground/10",
        "before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-sky-500/70 dark:before:bg-sky-400/70",
        className,
      )}
      aria-label={title}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className={cn("flex items-center gap-2", stepped ? "text-sm font-semibold text-foreground" : "text-xs font-medium text-muted-foreground")}>
          <MessageCircleQuestion className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
          {title}
        </div>
        {stepped ? (
          <p aria-live="polite" className="text-xs tabular-nums text-muted-foreground">
            {t("worker.elicitation.progress", { answered: answeredCount, total })}
          </p>
        ) : null}
      </div>
      {showMessage ? (
        <p className={cn("mt-1.5 text-sm leading-6 text-foreground [overflow-wrap:anywhere]", !stepped && "font-semibold")}>
          {message ?? t("worker.elicitation.defaultQuestion")}
        </p>
      ) : null}
      {safeUrl ? (
        <a
          href={safeUrl}
          target="_blank"
          rel="noreferrer noopener"
          className="mt-3 inline-flex h-9 items-center rounded-lg bg-sky-500/10 px-3 text-sm font-medium text-sky-700 transition-colors hover:bg-sky-500/15 dark:text-sky-300"
        >
          {t("worker.elicitation.openLink")}
        </a>
      ) : null}
      {fields.length > 0 ? (
        <div className={cn("mt-3", stepped ? "space-y-1" : "space-y-5")}>
          {/* A data form keeps the order its author gave the fields. */}
          {fields.map((field) => {
            const index = entries.findIndex((entry) => entry.question.field.name === field.name);
            const entry = entries[index];
            if (!entry) return form.otherFields.includes(field) ? renderPlainField(field) : null;
            return !stepped || entry.question === active
              ? renderOpenQuestion(entry, index)
              : renderClosedQuestion(entry, index);
          })}
        </div>
      ) : null}
      <div className={cn("mt-4 flex flex-wrap items-center justify-between gap-2", stepped && "border-t border-border/70 pt-3")}>
        <button
          type="button"
          className="-ml-2.5 inline-flex h-8 items-center rounded-lg px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
          disabled={disabled || !onRespond}
          onClick={() => { void submit("decline"); }}
        >
          {t(stepped ? "worker.elicitation.skipAll" : "worker.elicitation.skip")}
        </button>
        <div className="flex items-center gap-3">
          {stepped && unanswered > 0 ? (
            <span className="text-xs tabular-nums text-muted-foreground">{t("worker.elicitation.remaining", { count: unanswered })}</span>
          ) : null}
          <button
            id={sendButtonId}
            type="button"
            className="inline-flex h-8 items-center rounded-lg bg-primary px-3.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
            disabled={disabled || !onRespond || cannotSend}
            // Enter on the last answer moves focus here; holding it must not send.
            onKeyDown={(event) => { if (event.repeat) event.preventDefault(); }}
            onClick={() => { void submit("accept"); }}
          >
            {t(isUrl ? "worker.elicitation.done" : "worker.elicitation.submit")}
          </button>
        </div>
      </div>
    </section>
  );
}

function QuestionMarker({ number, state }: { number: number; state: "active" | "answered" | "open" }) {
  return (
    <span
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums",
        state === "active" && "bg-sky-600 text-white dark:bg-sky-400 dark:text-sky-950",
        state === "answered" && "text-sky-600 dark:text-sky-400",
        state === "open" && "text-muted-foreground ring-1 ring-inset ring-border",
      )}
    >
      {state === "answered" ? <Check className="h-4 w-4" aria-hidden="true" /> : number}
    </span>
  );
}
