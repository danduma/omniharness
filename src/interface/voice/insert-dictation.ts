/** Puts dictated text at the cursor, with a space where words would run together. */
export function insertDictation(draft: string, cursor: number, text: string) {
  const at = Math.max(0, Math.min(cursor, draft.length));
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const lead = before && !/\s$/.test(before) ? " " : "";
  const trail = after && !/^[\s.,;:!?)]/.test(after) ? " " : "";
  return { command: before + lead + text + trail + after, commandCursor: at + lead.length + text.length };
}
