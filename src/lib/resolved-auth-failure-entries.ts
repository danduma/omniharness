// Claude's ACP adapter reports an expired or revoked login by writing the
// failure as an ordinary assistant message ("Failed to authenticate: OAuth
// session expired and could not be refreshed"). It lands in the worker stream
// like any other reply, so after the user signs in again and the agent carries
// on, the stale failure keeps sitting in the transcript as if it were current.
//
// A failure line is only worth showing while it is the latest word from the
// agent. Once the same stream shows the agent working again, the login was
// evidently fixed and the line is hidden. Lines that carry anything beyond the
// bare failure (e.g. "Goal cleared after an unrecoverable error") are kept.

const STANDALONE_AUTH_FAILURE_PATTERN = /^(?:failed to authenticate|authentication failed|invalid api key|oauth (?:session|token|access token)|api error: 401|not logged in)[^\n*]*$/i;

const AGENT_PROGRESS_TYPES = new Set([
  "message",
  "thought",
  "tool_call",
  "tool_call_update",
  "agent_content",
]);

type EntryLike = { type: string; text?: string | null };

export function isStandaloneAuthFailureMessage(entry: EntryLike) {
  return entry.type === "message" && STANDALONE_AUTH_FAILURE_PATTERN.test((entry.text ?? "").trim());
}

/**
 * Drops auth-failure lines that later agent output has superseded. Returns the
 * input array unchanged when nothing is dropped so memoized callers keep
 * identity.
 */
export function dropResolvedAuthFailureEntries<T extends EntryLike>(entries: T[]): T[] {
  let agentProgressedLater = false;
  let dropped: Set<number> | null = null;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (isStandaloneAuthFailureMessage(entry)) {
      if (agentProgressedLater) {
        dropped ??= new Set();
        dropped.add(index);
      }
      continue;
    }
    if (AGENT_PROGRESS_TYPES.has(entry.type) && (entry.text ?? "").trim().length > 0) {
      agentProgressedLater = true;
    }
  }
  if (!dropped) return entries;
  const droppedIndexes = dropped;
  return entries.filter((_, index) => !droppedIndexes.has(index));
}
