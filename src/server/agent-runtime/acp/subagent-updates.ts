function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * True for a tool call made by a Claude sub-agent rather than the session's own
 * turn. claude-agent-acp tags these with the `Agent` call that launched them.
 *
 * A background sub-agent outlives the turn that launched it, so its activity
 * says nothing about whether the session is running a turn of its own.
 */
export function isSubagentUpdate(update: unknown) {
  const claudeCode = asRecord(asRecord(asRecord(update)?._meta)?.claudeCode);
  return typeof claudeCode?.parentToolUseId === "string" && claudeCode.parentToolUseId.length > 0;
}

/**
 * True for the tool call claude-agent-acp reports while Claude compacts the
 * conversation. Claude also does this between turns, once a session sits idle.
 */
export function isCompactionUpdate(update: unknown) {
  const claudeCode = asRecord(asRecord(asRecord(update)?._meta)?.claudeCode);
  return claudeCode?.toolName === "compact";
}
