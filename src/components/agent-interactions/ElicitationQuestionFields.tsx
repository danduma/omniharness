"use client";

import React from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  presentElicitationOption,
  type ElicitationQuestion,
  type ElicitationQuestionDraft,
} from "@/lib/acp/elicitation-questions";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import {
  isNoteOpen,
  openNote,
  pickSingleOption,
  setCustomSelected,
  setCustomText,
  setFieldText,
  setNote,
  toggleMultiOption,
} from "./elicitation-drafts";

const optionRowClass = "flex cursor-pointer items-start gap-3 rounded-lg px-2.5 py-2 text-sm leading-5 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";
const optionInputClass = "mt-0.5 h-4 w-4 shrink-0 accent-sky-600 outline-none dark:accent-sky-400";
const compactTextareaClass = "min-h-9 resize-none py-1.5 text-sm";

export const elicitationLinkClass = "rounded text-xs font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function rowTint(selected: boolean) {
  return selected ? "bg-sky-500/10 dark:bg-sky-400/10" : "hover:bg-muted/60";
}

/** Enter confirms, Shift+Enter breaks the line; an IME's Enter is its own. */
function confirmOnEnter(event: React.KeyboardEvent, onConfirm?: () => void) {
  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || !onConfirm) return;
  event.preventDefault();
  onConfirm();
}

/** Focus a control that only exists after the current update has rendered. */
export function focusAfterRender(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.focus());
}

/** The answer controls of one question: its options, or an input if it has none. */
export function ElicitationQuestionFields({
  question,
  draft,
  prefix,
  prompt,
  disabled,
  onPicked,
  onConfirm,
}: {
  question: ElicitationQuestion;
  draft: ElicitationQuestionDraft;
  prefix: string;
  prompt: string;
  disabled: boolean;
  /** A pointer chose a single-select option, which settles the question. */
  onPicked?: () => void;
  /** Enter was pressed. */
  onConfirm?: () => void;
}) {
  const { field, custom } = question;
  const id = `${prefix}${field.name}`;

  if (field.kind === "number") {
    return (
      <Input
        type="number"
        value={draft.text}
        disabled={disabled}
        aria-label={prompt}
        placeholder={t("worker.elicitation.inputPlaceholder")}
        onChange={(event) => setFieldText(prefix, field, event.target.value)}
        onKeyDown={(event) => confirmOnEnter(event, onConfirm)}
        className="text-sm"
      />
    );
  }
  if (field.kind !== "single_select" && field.kind !== "multi_select") {
    return (
      <Textarea
        value={draft.text}
        disabled={disabled}
        aria-label={prompt}
        placeholder={t("worker.elicitation.inputPlaceholder")}
        onChange={(event) => setFieldText(prefix, field, event.target.value)}
        onKeyDown={(event) => confirmOnEnter(event, onConfirm)}
        className="min-h-16 text-sm"
      />
    );
  }

  const multiple = field.kind === "multi_select";
  const customSelected = draft.customSelected && !draft.delegated;
  const canAddNote = !multiple && custom?.allowsNote === true && !customSelected && !draft.delegated && draft.picks.length > 0;

  return (
    <div className="space-y-2">
      <div className="-mx-2.5 grid gap-0.5">
        {field.options.map((option) => {
          const { title, description, recommended } = presentElicitationOption(option);
          const checked = !draft.delegated && !(customSelected && !multiple) && draft.picks.includes(option.value);
          return (
            <label
              key={option.value}
              className={cn(optionRowClass, rowTint(checked))}
              // Arrow keys also fire change/click on a radio, with detail 0.
              // Only a real pointer click settles the question, so browsing
              // with the keyboard never jumps ahead. Handled here rather than
              // on change so clicking the current pick again confirms it.
              onClick={multiple || disabled ? undefined : (event) => {
                if (event.detail === 0) return;
                pickSingleOption(prefix, field, option.value);
                onPicked?.();
              }}
            >
              <input
                type={multiple ? "checkbox" : "radio"}
                name={id}
                value={option.value}
                checked={checked}
                disabled={disabled}
                onChange={(event) => {
                  if (multiple) toggleMultiOption(prefix, field, option.value, event.target.checked);
                  else pickSingleOption(prefix, field, option.value);
                }}
                onKeyDown={(event) => confirmOnEnter(event, onConfirm)}
                className={optionInputClass}
              />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium text-foreground">{title}</span>
                  {recommended ? (
                    <span className="text-xs font-medium text-sky-700 dark:text-sky-300">
                      {t("worker.elicitation.recommended")}
                    </span>
                  ) : null}
                </span>
                {description ? <span className="block text-muted-foreground">{description}</span> : null}
              </span>
            </label>
          );
        })}
        {custom ? (
          <div className={cn("rounded-lg transition-colors", rowTint(customSelected))}>
            <label
              className={optionRowClass}
              onClick={(event) => {
                // Only a pointer jumps to the text; arrowing past must not.
                if (event.detail > 0 && !disabled) focusAfterRender(`${id}:other`);
              }}
            >
              <input
                type={multiple ? "checkbox" : "radio"}
                name={id}
                checked={customSelected}
                disabled={disabled}
                onChange={(event) => setCustomSelected(prefix, field, event.target.checked)}
                onKeyDown={(event) => confirmOnEnter(event, () => {
                  if (customSelected && !draft.customText.trim()) focusAfterRender(`${id}:other`);
                  else onConfirm?.();
                })}
                className={optionInputClass}
              />
              <span className="font-medium text-foreground">{t("worker.elicitation.somethingElse")}</span>
            </label>
            {customSelected ? (
              <div className="pb-2.5 pl-[2.375rem] pr-2.5">
                <Textarea
                  id={`${id}:other`}
                  rows={1}
                  value={draft.customText}
                  disabled={disabled}
                  aria-label={t("worker.elicitation.somethingElse")}
                  placeholder={t("worker.elicitation.inputPlaceholder")}
                  onChange={(event) => setCustomText(prefix, field, event.target.value)}
                  onKeyDown={(event) => confirmOnEnter(event, onConfirm)}
                  className={compactTextareaClass}
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      {canAddNote ? (
        isNoteOpen(prefix, field) ? (
          <Textarea
            id={`${id}:note`}
            rows={1}
            value={draft.note}
            disabled={disabled}
            aria-label={t("worker.elicitation.note")}
            placeholder={t("worker.elicitation.notePlaceholder")}
            onChange={(event) => setNote(prefix, field, event.target.value)}
            onKeyDown={(event) => confirmOnEnter(event, onConfirm)}
            className={compactTextareaClass}
          />
        ) : (
          <button type="button" disabled={disabled} className={elicitationLinkClass} onClick={() => {
            openNote(prefix, field);
            focusAfterRender(`${id}:note`);
          }}>
            {t("worker.elicitation.addNote")}
          </button>
        )
      ) : null}
    </div>
  );
}
