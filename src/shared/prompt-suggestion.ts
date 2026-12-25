/** Off only when saved as "false". Agents read it when they start. */
export const PROMPT_SUGGESTIONS_SETTING = "PROMPT_SUGGESTIONS";

/** The next message an agent expects from the user. `id` is new for every reply, even when the words repeat. */
export type PromptSuggestion = { id: string; text: string };

const MAX_SUGGESTION_CHARS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The likeliest suggestion of an ACP `prompt_suggestions_update` that is plain
 * text, on one line. It is offered as something the user might type, so nothing
 * in it may be hidden from them: no control or text-direction characters, and
 * no cutting a long one short.
 */
export function readPromptSuggestionText(suggestions: unknown): string | null {
  if (!Array.isArray(suggestions)) return null;
  for (const suggestion of suggestions) {
    const blocks = isRecord(suggestion) && Array.isArray(suggestion.prompt) ? suggestion.prompt : [];
    if (!blocks.every((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")) continue;
    const text = blocks.map((block) => block.text).join(" ")
      .replace(/\s+/gu, " ")
      .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, "")
      .trim();
    if (text && text.length <= MAX_SUGGESTION_CHARS) return text;
  }
  return null;
}
