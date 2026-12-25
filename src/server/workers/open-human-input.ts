export type HumanInputEntryLike = {
  type?: string | null;
  status?: string | null;
  raw?: unknown;
};

const CLOSED_STATUSES = new Set([
  "answered",
  "approved",
  "cancelled",
  "canceled",
  "completed",
  "declined",
  "denied",
  "failed",
  "rejected",
  "skipped",
]);

export function humanInputRequestId(entry: HumanInputEntryLike) {
  const raw = entry.raw;
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const requestId = (raw as { requestId?: unknown }).requestId;
  return typeof requestId === "number" && Number.isFinite(requestId) ? requestId : null;
}

/**
 * The questions (or permission requests) in a worker's output that nobody has
 * answered yet, oldest first.
 *
 * Output is append-only: an answer is a new entry with the same request id, and
 * the original entry keeps saying `pending`. Checking entries one at a time
 * therefore reports every answered question as still open.
 */
export function openHumanInputEntries<T extends HumanInputEntryLike>(
  entries: readonly T[] | null | undefined,
  types: ReadonlyArray<"elicitation" | "permission">,
): T[] {
  const open = new Map<string, T>();
  for (const [index, entry] of (entries ?? []).entries()) {
    if (!types.some((type) => type === entry.type)) continue;
    const requestId = humanInputRequestId(entry);
    const key = requestId === null ? `entry:${index}` : `${entry.type}:${requestId}`;
    if (CLOSED_STATUSES.has((entry.status ?? "pending").trim().toLowerCase())) {
      open.delete(key);
    } else {
      open.set(key, entry);
    }
  }
  return [...open.values()];
}
