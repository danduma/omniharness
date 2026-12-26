/**
 * Single source of truth for the unified worker conversation stream on
 * the frontend.
 *
 * Per (workerId) we hold a contiguous *window* [lowestSeq..latestContiguousSeq]:
 *   - entries: the contiguous window in seq order, never with gaps.
 *   - lowestSeq: the lowest seq currently in `entries` (0 if empty).
 *   - latestContiguousSeq: the highest seq we have proven contiguous
 *     from lowestSeq. Used as the cursor for forward refetch.
 *   - latestKnownSeq: the highest seq the server has told us exists.
 *     Updates immediately on a wake-up frame; the fetch fills the gap.
 *   - hasOlder: true if older entries exist on the server before
 *     lowestSeq. Set by initial tail-load and `loadOlder`.
 *   - status: "idle" → "loading" → "loaded"; "error" on a fetch failure.
 *
 * Initial load fetches the last N entries via `?limit=N`. Forward
 * extension uses `?afterSeq=latestContiguousSeq`. Backward hydration
 * uses `?beforeSeq=lowestSeq&limit=N` via `loadOlder`.
 *
 * SSE frames carry only `{ workerId, seq }` — the content is fetched
 * via the HTTP endpoint. The frame is a wake-up hint; we never trust
 * it as the entry payload.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { coalesceWorkerEntriesById, type WorkerEntry } from "@/shared/worker-entries";
import { withoutSupersededEntries, type SupersededSeqRange } from "@/lib/superseded-entries";
import {
  DEFAULT_ENTRY_RETENTION,
  pruneEntryWindow,
  retainedEntryCount,
  type EntryRetentionPolicy,
} from "./entry-retention";
import type { RuntimeAPIs } from "@/runtime-api/types";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import { runtimeErrorMessage } from "@/runtime-api/request";

/**
 * Collapse multiple rows that share an entry `id` into a single
 * conversation item. The server's unified stream intentionally appends
 * a new row whenever an entry's text grows (so a streaming assistant
 * message can be revised in place — see the
 * `appends changed bridge message revisions so streaming prose can expand`
 * test in `tests/server/workers/output-store.test.ts`). It also
 * writes the same user_input id onto a newer worker's stream when a run
 * cycles through workers.
 *
 * Coalesce policy:
 *   - Keep the entry at its FIRST appearance in the input order, so
 *     conversational position doesn't jump when text grows.
 *   - Use the LATEST revision's text / metadata (text grows; latest
 *     revision is the finished one).
 *   - Take the timestamp from the copy on the NEWEST worker, because that
 *     is the one the live thread actually contains. Neither "earliest" nor
 *     "latest" works on its own: a rewind re-delivers a message with a new
 *     timestamp (newest is right, earliest pins it back above output it was
 *     rewound past), while `reconcileWorkerUserMessagesInStream` backfills
 *     history onto a fresh worker with the original `createdAt` (earliest is
 *     right, latest drags the opening prompt into the middle of the day).
 *     Worker order settles both. Copies from the same worker — streaming
 *     revisions, which share a timestamp anyway — keep the earliest.
 *   - Entries without an id pass through unchanged.
 *
 * `workerOrder` is the run's workers in creation order. Without it (a single
 * worker stream, or a caller that has no worker list yet) the earliest
 * timestamp is kept, which is the conservative choice: a message stays where
 * it already is.
 */
export { coalesceWorkerEntriesById };

type WorkerEntryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

// v2: transcript recovery renumbered seqs and changed entry ids on repaired
// worker streams. This cache merges with server data by entry id, so a v1
// cache keeps rendering stale pre-repair entries (raw streaming fragments)
// alongside the fixed ones — a transcript shredded mid-word. Bumping the key
// retires those caches instead of requiring users to clear storage by hand.
const DEFAULT_STORAGE_KEY = "omni-worker-entries-cache:v2";
const DEFAULT_MAX_WORKERS = 16;
const DEFAULT_MAX_SERIALIZED_BYTES = 4_000_000;
const DEFAULT_TAIL_LIMIT = 100;
const DEFAULT_OLDER_LIMIT = 100;
// Entries are remembered on every append and every stream poll. Serializing
// the whole cache envelope synchronously on each one is main-thread work that
// competes with keystrokes, so the write is coalesced onto a trailing timer
// while reads stay served from the in-memory envelope.
const DEFAULT_FLUSH_INTERVAL_MS = 1_000;

interface CachedWorkerStream {
  updatedAt: number;
  entries: WorkerEntry[];
}

interface WorkerEntriesCacheEnvelope {
  version: 1;
  workers: Record<string, CachedWorkerStream>;
}

export type WorkerStreamStatus = "idle" | "loading" | "loaded" | "error";

export interface WorkerStreamState {
  workerId: string;
  entries: WorkerEntry[];
  lowestSeq: number;
  latestContiguousSeq: number;
  latestKnownSeq: number;
  hasOlder: boolean;
  status: WorkerStreamStatus;
  lastError: string | null;
  needsTailValidation?: boolean;
}

type Listener = (state: WorkerStreamState) => void;

interface FetchResponse {
  entries: WorkerEntry[];
  latestSeq: number;
  hasOlder?: boolean;
}

export interface WorkerEntriesManagerOptions {
  listEntries?: RuntimeAPIs["workers"]["listEntries"];
  storage?: WorkerEntryStorage | null;
  storageKey?: string;
  maxWorkers?: number;
  maxSerializedBytes?: number;
  now?: () => number;
  flushIntervalMs?: number;
  retention?: EntryRetentionPolicy;
}

function latestSeq(entries: WorkerEntry[]) {
  return entries.reduce((latest, entry) => (
    typeof entry.seq === "number" && Number.isFinite(entry.seq)
      ? Math.max(latest, entry.seq)
      : latest
  ), 0);
}

function initialState(
  workerId: string,
  entries: WorkerEntry[] = [],
  options: { needsTailValidation?: boolean } = {},
): WorkerStreamState {
  const latest = latestSeq(entries);
  const lowest = entries.length > 0
    ? entries.reduce((acc, entry) => (
      typeof entry.seq === "number" && entry.seq > 0 && (acc === 0 || entry.seq < acc) ? entry.seq : acc
    ), 0)
    : 0;
  return {
    workerId,
    entries,
    lowestSeq: lowest,
    latestContiguousSeq: latest,
    latestKnownSeq: latest,
    hasOlder: lowest > 1,
    status: entries.length > 0 ? "loaded" : "idle",
    lastError: null,
    needsTailValidation: options.needsTailValidation,
  };
}

function defaultStorage(): WorkerEntryStorage | null {
  // Worker transcript bodies are server-owned and fetched through the
  // unified worker stream. Persisting them in localStorage can crowd out
  // preferences and credentials, so browser storage is opt-in for tests or
  // explicitly bounded consumers only.
  return null;
}

function emptyEnvelope(): WorkerEntriesCacheEnvelope {
  return {
    version: 1,
    workers: {},
  };
}

function isWorkerEntryArray(value: unknown): value is WorkerEntry[] {
  return Array.isArray(value) && value.every((entry) => (
    typeof entry === "object"
    && entry !== null
    && typeof (entry as Partial<WorkerEntry>).id === "string"
    && typeof (entry as Partial<WorkerEntry>).seq === "number"
  ));
}

function compactEntryForCache(entry: WorkerEntry): WorkerEntry {
  return {
    ...entry,
    raw: undefined,
  };
}

export const EMPTY_WORKER_STREAM_STATE: WorkerStreamState = initialState("__none__");

export class WorkerEntriesManager {
  private readonly stateByWorker = new Map<string, WorkerStreamState>();
  private readonly listenersByWorker = new Map<string, Set<Listener>>();
  private readonly inFlightByWorker = new Map<string, Promise<void>>();
  private readonly olderLoadInFlightByWorker = new Set<string>();
  private readonly wakeVersionByWorker = new Map<string, number>();
  private readonly everLoadedWorkers = new Set<string>();
  private readonly supersededRangesByWorker = new Map<string, SupersededSeqRange[]>();
  // Last scroll-back load per worker. Raises the retention ceiling so the
  // collector does not drop history the user is currently reading.
  private readonly lastScrollbackAtByWorker = new Map<string, number>();
  private listEntries: RuntimeAPIs["workers"]["listEntries"] | null;
  private readonly storage: WorkerEntryStorage | null;
  private readonly storageKey: string;
  private readonly maxWorkers: number;
  private readonly maxSerializedBytes: number;
  private readonly now: () => number;
  private readonly flushIntervalMs: number;
  private readonly retention: EntryRetentionPolicy;
  private envelope: WorkerEntriesCacheEnvelope | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WorkerEntriesManagerOptions = {}) {
    const usesDefaultStorage = options.storage === undefined;
    this.listEntries = options.listEntries ?? null;
    this.storage = usesDefaultStorage ? defaultStorage() : options.storage ?? null;
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.maxWorkers = options.maxWorkers ?? DEFAULT_MAX_WORKERS;
    this.maxSerializedBytes = options.maxSerializedBytes ?? DEFAULT_MAX_SERIALIZED_BYTES;
    this.now = options.now ?? Date.now;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.retention = options.retention ?? DEFAULT_ENTRY_RETENTION;

    if (usesDefaultStorage && this.storage && typeof window !== "undefined") {
      const flushNow = () => this.flushCache();
      window.addEventListener("pagehide", flushNow);
      window.addEventListener("visibilitychange", flushNow);
    }
  }

  configure(listEntries: RuntimeAPIs["workers"]["listEntries"]) {
    this.listEntries = listEntries;
  }

  private load(input: Parameters<RuntimeAPIs["workers"]["listEntries"]>[0]) {
    if (!this.listEntries) {
      return Promise.reject(new Error("Worker entries are not connected to the runtime."));
    }
    return this.listEntries(input) as Promise<FetchResponse>;
  }

  getState(workerId: string, initialEntries: WorkerEntry[] = []): WorkerStreamState {
    const existing = this.stateByWorker.get(workerId);
    if (existing) {
      if (
        initialEntries.length > 0
        && existing.latestContiguousSeq === 0
        && existing.entries.length === 0
      ) {
        const hydrated = initialState(workerId, initialEntries);
        this.stateByWorker.set(workerId, hydrated);
        return hydrated;
      }
      return existing;
    }
    const cachedEntries = initialEntries.length > 0 ? [] : this.getCachedEntries(workerId);
    const rawNextEntries = initialEntries.length > 0 ? initialEntries : cachedEntries;
    // Trim to the tail window — see getCachedEntries for the rationale.
    // Same trim is applied to caller-supplied initialEntries (e.g. an
    // event-snapshot hydration) so a long transcript doesn't render in
    // full on mount.
    const nextEntries = rawNextEntries.length > DEFAULT_TAIL_LIMIT
      ? rawNextEntries.slice(-DEFAULT_TAIL_LIMIT)
      : rawNextEntries;
    const next = initialState(workerId, nextEntries, {
      needsTailValidation: initialEntries.length === 0 && cachedEntries.length > 0,
    });
    this.stateByWorker.set(workerId, next);
    if (nextEntries.length > 0) {
      this.rememberState(workerId, nextEntries);
    }
    return next;
  }

  isLoaded(workerId: string): boolean {
    const state = this.stateByWorker.get(workerId);
    if (!state) {
      return false;
    }
    return (
      state.status === "loaded"
      && state.latestContiguousSeq === state.latestKnownSeq
      && !state.needsTailValidation
    );
  }

  /**
   * Latched variant of `isLoaded`: once a worker's stream has completed a
   * validated load, this stays true through wake-up catch-up fetches and
   * refresh cycles. `isLoaded` flips false on every appended entry until the
   * gap is fetched, which makes it unusable as a render gate — anything
   * conditioned on it flickers while the worker streams output.
   */
  hasEverLoaded(workerId: string): boolean {
    if (this.everLoadedWorkers.has(workerId)) {
      return true;
    }
    const state = this.stateByWorker.get(workerId);
    if (state && state.status === "loaded" && !state.needsTailValidation) {
      this.everLoadedWorkers.add(workerId);
      return true;
    }
    return false;
  }

  hasSubscribers(workerId: string): boolean {
    return (this.listenersByWorker.get(workerId)?.size ?? 0) > 0;
  }

  subscribe(workerId: string, listener: Listener): () => void {
    let bucket = this.listenersByWorker.get(workerId);
    if (!bucket) {
      bucket = new Set<Listener>();
      this.listenersByWorker.set(workerId, bucket);
    }
    bucket.add(listener);
    return () => {
      bucket?.delete(listener);
      if (bucket && bucket.size === 0) {
        this.listenersByWorker.delete(workerId);
        this.collectUnsubscribedWorker(workerId);
      }
    };
  }

  ensureLoaded(workerId: string): Promise<void> {
    const state = this.getState(workerId);
    if (state.status === "loading") {
      return this.inFlightByWorker.get(workerId) ?? Promise.resolve();
    }
    const loadedEmptyWithoutProof = state.status === "loaded"
      && state.latestContiguousSeq === 0
      && state.latestKnownSeq === 0
      && state.entries.length === 0;
    if (
      state.status === "loaded"
      && state.latestContiguousSeq === state.latestKnownSeq
      && !loadedEmptyWithoutProof
      && !state.needsTailValidation
    ) {
      return Promise.resolve();
    }
    // Cold start (no entries yet) → tail-load the last N entries instead
    // of pulling the whole transcript from seq 1.
    if (state.entries.length === 0 || state.needsTailValidation) {
      return this.fetchTail(workerId, DEFAULT_TAIL_LIMIT);
    }
    return this.fetchForward(workerId, state.latestContiguousSeq);
  }

  /**
   * Fetch a page of older entries (strictly before lowestSeq). The
   * returned page is prepended to the window. Caller can poll
   * `state.hasOlder` to decide whether to keep loading on scroll-back.
   */
  loadOlder(workerId: string, limit: number = DEFAULT_OLDER_LIMIT): Promise<void> {
    const existing = this.inFlightByWorker.get(workerId);
    if (existing) {
      if (this.olderLoadInFlightByWorker.has(workerId)) {
        return existing;
      }
      // A live refresh may occupy the single-flight slot when the user
      // reaches the top of the viewport. Preserve that scroll-back intent and
      // start the older-page request after the refresh settles.
      return existing.then(
        () => this.loadOlder(workerId, limit),
        () => this.loadOlder(workerId, limit),
      );
    }
    const state = this.getState(workerId);
    if (!state.hasOlder || state.lowestSeq <= 1) {
      return Promise.resolve();
    }
    // Reaching the top of the viewport is the only access signal that raises
    // the retention ceiling — live output at the bottom must not keep old
    // history pinned in memory.
    this.lastScrollbackAtByWorker.set(workerId, this.now());
    this.olderLoadInFlightByWorker.add(workerId);
    return this.fetchBefore(workerId, state.lowestSeq, limit).finally(() => {
      this.olderLoadInFlightByWorker.delete(workerId);
    });
  }

  refresh(workerId: string): Promise<void> {
    const state = this.getState(workerId);
    return this.fetchForward(workerId, state.latestContiguousSeq);
  }

  /**
   * Wake-up hint from the SSE stream. The body carries only
   * `{ workerId, seq }`; the entry payload is never trusted from here.
   * Triggers a refetch from the current contiguous cursor.
   */
  onWakeUp(args: { workerId: string; seq: number }): void {
    const state = this.getState(args.workerId);
    if (args.seq <= state.latestContiguousSeq) {
      // Already received; the wake-up was redundant (e.g. another tab fired).
      return;
    }
    this.updateState(args.workerId, {
      ...state,
      latestKnownSeq: Math.max(state.latestKnownSeq, args.seq),
    });
    this.markWake(args.workerId);
    void this.fetchForward(args.workerId, state.latestContiguousSeq);
  }

  /**
   * Durable cursor hints from global event snapshots. These recover
   * from missed `worker.entry_appended` wake-up frames without carrying
   * worker transcript content on the global snapshot stream.
   */
  onKnownSeqs(workerEntrySeqs: Record<string, unknown> | null | undefined): void {
    if (!workerEntrySeqs) {
      return;
    }

    for (const [workerId, rawSeq] of Object.entries(workerEntrySeqs)) {
      const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq)
        ? Math.max(0, Math.floor(rawSeq))
        : 0;
      if (seq <= 0) {
        continue;
      }

      const state = this.getState(workerId);

      const latestKnownSeq = Math.max(state.latestKnownSeq, seq);
      if (latestKnownSeq <= state.latestContiguousSeq && state.status !== "error") {
        continue;
      }

      this.updateState(workerId, {
        ...state,
        latestKnownSeq,
      });
      this.markWake(workerId);
      void this.fetchForward(workerId, state.latestContiguousSeq);
    }
  }

  /**
   * Live notification that a retry/edit discarded `[fromSeq..throughSeq]` on
   * this worker. Drops those entries from memory immediately without rolling
   * back the contiguous cursor so we never refetch the discarded branch.
   */
  onBranchSuperseded(args: { workerId: string; fromSeq: number; throughSeq: number }): void {
    const from = Math.floor(args.fromSeq);
    const through = Math.floor(args.throughSeq);
    if (!Number.isFinite(from) || !Number.isFinite(through) || through < from) {
      return;
    }
    const existingRanges = this.supersededRangesByWorker.get(args.workerId) ?? [];
    const nextRanges = [...existingRanges, { from, through }];
    this.supersededRangesByWorker.set(args.workerId, nextRanges);

    const state = this.stateByWorker.get(args.workerId);
    if (!state || state.entries.length === 0) {
      return;
    }
    const filtered = withoutSupersededEntries(state.entries, nextRanges);
    if (filtered.length === state.entries.length) {
      return;
    }
    this.updateState(args.workerId, {
      ...state,
      entries: filtered,
    });
  }

  /**
   * Global SSE resync signal. Re-validates every worker we track by
   * refetching from each one's current contiguous cursor. A worker
   * whose `latestContiguousSeq === latestKnownSeq` will get an empty
   * fetch and stay loaded — a global resync is a no-op for it.
   */
  onStreamResync(): void {
    for (const workerId of this.stateByWorker.keys()) {
      const state = this.getState(workerId);
      void this.fetchForward(workerId, state.latestContiguousSeq);
    }
  }

  reset(): void {
    this.stateByWorker.clear();
    this.listenersByWorker.clear();
    this.inFlightByWorker.clear();
    this.wakeVersionByWorker.clear();
    this.olderLoadInFlightByWorker.clear();
    this.everLoadedWorkers.clear();
    this.supersededRangesByWorker.clear();
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.envelope = null;
  }

  private filterSuperseded(workerId: string, entries: WorkerEntry[]): WorkerEntry[] {
    const ranges = this.supersededRangesByWorker.get(workerId);
    if (!ranges || ranges.length === 0) {
      return entries;
    }
    return withoutSupersededEntries(entries, ranges);
  }

  private markWake(workerId: string): void {
    this.wakeVersionByWorker.set(workerId, (this.wakeVersionByWorker.get(workerId) ?? 0) + 1);
  }

  /**
   * Garbage collect the head of a worker's window. See `entry-retention.ts`
   * for the policy. Returns the original array when nothing is dropped so
   * memoized consumers keep their identity.
   */
  private retainedEntriesFor(workerId: string, entries: WorkerEntry[]): WorkerEntry[] {
    const keep = retainedEntryCount({
      total: entries.length,
      lastScrollbackAt: this.lastScrollbackAtByWorker.get(workerId) ?? null,
      now: this.now(),
      isVisible: (this.listenersByWorker.get(workerId)?.size ?? 0) > 0,
      policy: this.retention,
    });
    return pruneEntryWindow(entries, keep);
  }

  /**
   * Collapse a worker's window to the hot tail. Called when the last
   * subscriber goes away: an unrendered stream has no reason to hold
   * scroll-back in memory, and re-entering the conversation refetches.
   */
  private collectUnsubscribedWorker(workerId: string): void {
    const state = this.stateByWorker.get(workerId);
    if (!state || state.entries.length === 0) {
      return;
    }
    const retained = this.retainedEntriesFor(workerId, state.entries);
    if (retained.length === state.entries.length) {
      return;
    }
    this.stateByWorker.set(workerId, {
      ...state,
      entries: retained,
      lowestSeq: retained[0]?.seq ?? state.lowestSeq,
      hasOlder: true,
    });
  }

  private fetchTail(workerId: string, limit: number): Promise<void> {
    const existing = this.inFlightByWorker.get(workerId);
    if (existing) return existing;
    const previous = this.getState(workerId);
    this.updateState(workerId, { ...previous, status: "loading", lastError: null });
    const promise = this.load({ workerId, limit }).then(
      (response) => {
        const current = this.getState(workerId);
        const sorted = [...response.entries].sort((a, b) => a.seq - b.seq);
        const latestContiguous = sorted.length > 0 ? sorted[sorted.length - 1]!.seq : 0;
        const lowest = sorted.length > 0 ? sorted[0]!.seq : 0;
        const visibleSorted = this.filterSuperseded(workerId, sorted);
        // Preserve any latestKnownSeq advance that landed via wake-up
        // while this tail load was in flight.
        const currentKnown = current.needsTailValidation ? 0 : current.latestKnownSeq;
        const latestKnown = Math.max(currentKnown, response.latestSeq ?? 0, latestContiguous);
        this.updateState(workerId, {
          ...current,
          entries: visibleSorted,
          lowestSeq: lowest,
          latestContiguousSeq: latestContiguous,
          latestKnownSeq: latestKnown,
          hasOlder: response.hasOlder ?? (lowest > 1),
          status: "loaded",
          lastError: null,
          needsTailValidation: false,
        });
      },
      (error: unknown) => {
        const message = runtimeErrorMessage(error);
        const failing = this.getState(workerId);
        this.updateState(workerId, { ...failing, status: "error", lastError: message });
      },
    ).finally(() => {
      this.inFlightByWorker.delete(workerId);
      // If the server reported newer entries than we got in the tail
      // window, chase forward from latestContiguousSeq.
      const after = this.getState(workerId);
      if (after.status === "loaded" && after.latestContiguousSeq < after.latestKnownSeq) {
        void this.fetchForward(workerId, after.latestContiguousSeq);
      }
    });
    this.inFlightByWorker.set(workerId, promise);
    return promise;
  }

  private fetchBefore(workerId: string, beforeSeq: number, limit: number): Promise<void> {
    const existing = this.inFlightByWorker.get(workerId);
    if (existing) return existing;
    const previous = this.getState(workerId);
    this.updateState(workerId, { ...previous, status: "loading", lastError: null });
    const promise = this.load({ workerId, beforeSeq, limit }).then(
      (response) => {
        const current = this.getState(workerId);
        // Only accept entries strictly older than our current window and
        // adjacent to it (no gap to lowestSeq). If we'd introduce a gap,
        // drop the page — `loadOlder` can be retried.
        const sorted = [...response.entries]
          .filter((entry) => typeof entry.seq === "number" && entry.seq > 0 && entry.seq < current.lowestSeq)
          .sort((a, b) => a.seq - b.seq);
        if (sorted.length === 0) {
          this.updateState(workerId, {
            ...current,
            hasOlder: response.hasOlder ?? false,
            status: "loaded",
            lastError: null,
          });
          return;
        }
        const highestOlderSeq = sorted[sorted.length - 1]!.seq;
        if (current.lowestSeq > 0 && highestOlderSeq !== current.lowestSeq - 1) {
          // Gap — older page doesn't butt up to our window. Don't merge
          // (would violate the contiguity invariant). Still advance the
          // hasOlder hint if the server thinks there's nothing left.
          this.updateState(workerId, {
            ...current,
            hasOlder: response.hasOlder ?? current.hasOlder,
            status: "loaded",
            lastError: null,
          });
          return;
        }
        const lowest = sorted[0]!.seq;
        const merged = [...this.filterSuperseded(workerId, sorted), ...current.entries];
        this.updateState(workerId, {
          ...current,
          entries: merged,
          lowestSeq: lowest,
          hasOlder: response.hasOlder ?? (lowest > 1),
          status: "loaded",
          lastError: null,
        });
      },
      (error: unknown) => {
        const message = runtimeErrorMessage(error);
        const failing = this.getState(workerId);
        this.updateState(workerId, { ...failing, status: "error", lastError: message });
      },
    ).finally(() => {
      this.inFlightByWorker.delete(workerId);
    });
    this.inFlightByWorker.set(workerId, promise);
    return promise;
  }

  private fetchForward(workerId: string, afterSeq: number): Promise<void> {
    const existing = this.inFlightByWorker.get(workerId);
    if (existing) {
      return existing;
    }
    const previous = this.getState(workerId);
    this.updateState(workerId, { ...previous, status: "loading", lastError: null });
    const cursorBeforeFetch = previous.latestContiguousSeq;
    const knownBeforeFetch = previous.latestKnownSeq;
    const wakeVersionBeforeFetch = this.wakeVersionByWorker.get(workerId) ?? 0;
    const promise = this.load({ workerId, afterSeq }).then(
      (response) => {
        this.applyFetchResult(workerId, afterSeq, response);
      },
      (error: unknown) => {
        const message = runtimeErrorMessage(error);
        const failing = this.getState(workerId);
        this.updateState(workerId, { ...failing, status: "error", lastError: message });
      },
    ).finally(() => {
      this.inFlightByWorker.delete(workerId);
      // If applyFetchResult advanced the contiguous prefix and a known
      // gap remains, chase it now. Requiring progress prevents an
      // infinite loop when the server reports `latestSeq` ahead of the
      // entries it returned (race or stale latest hint).
      const after = this.getState(workerId);
      const wakeUpAdvancedKnownSeq = after.latestKnownSeq > knownBeforeFetch;
      const wakeUpArrivedDuringFetch = (this.wakeVersionByWorker.get(workerId) ?? 0) > wakeVersionBeforeFetch;
      if (
        after.status === "loaded"
        && (after.latestContiguousSeq > cursorBeforeFetch || wakeUpAdvancedKnownSeq || wakeUpArrivedDuringFetch)
        && after.latestContiguousSeq < after.latestKnownSeq
      ) {
        void this.fetchForward(workerId, after.latestContiguousSeq);
      }
    });
    this.inFlightByWorker.set(workerId, promise);
    return promise;
  }

  private applyFetchResult(
    workerId: string,
    cursorBeforeFetch: number,
    response: FetchResponse,
  ): void {
    const previous = this.getState(workerId);
    // The endpoint returns entries strictly newer than `afterSeq`. If
    // the caller's view advanced between request and response, drop
    // anything we've already merged.
    const incoming = response.entries
      .filter((entry) => entry.seq > previous.latestContiguousSeq)
      .sort((a, b) => a.seq - b.seq);

    let nextContiguous = previous.latestContiguousSeq;
    const supersededRanges = this.supersededRangesByWorker.get(workerId) ?? [];
    const merged = [...previous.entries];
    for (const entry of incoming) {
      if (entry.seq === nextContiguous + 1) {
        if (supersededRanges.length === 0 || withoutSupersededEntries([entry], supersededRanges).length > 0) {
          merged.push(entry);
        }
        nextContiguous = entry.seq;
      } else if (entry.seq > nextContiguous + 1) {
        // Gap. Don't include the entry; the next forward load (kicked off
        // below) will cover both this seq and the missing ones.
        break;
      }
    }

    const nextKnown = Math.max(previous.latestKnownSeq, response.latestSeq, nextContiguous);
    // Reuse the previous array when the poll appended nothing. The spread
    // above always allocates, so an idle validation poll used to hand every
    // subscriber a brand-new `entries` identity and invalidate each memo
    // derived from it — the transcript merge and Terminal's activity
    // rebuild both re-ran for a byte-identical result.
    const grew = merged.length > previous.entries.length;
    // Garbage collect the head as the window grows. Without this the window
    // is unbounded: the tail limit is only applied at hydration, so a session
    // that streams for a day accumulates every entry it ever received and
    // re-renders all of them on each append.
    const nextEntries = grew ? this.retainedEntriesFor(workerId, merged) : previous.entries;
    const trimmed = nextEntries.length < merged.length;
    // If we started with no entries, lowestSeq becomes the first retained
    // entry's seq; a trim raises it to the new head.
    const nextLowest = trimmed || previous.lowestSeq === 0
      ? nextEntries[0]?.seq ?? previous.lowestSeq
      : previous.lowestSeq;
    const next: WorkerStreamState = {
      ...previous,
      entries: nextEntries,
      lowestSeq: nextLowest,
      latestContiguousSeq: nextContiguous,
      latestKnownSeq: nextKnown,
      // hasOlder is otherwise preserved; only tail-load or loadOlder updates
      // it. A forward fetch starting from lowestSeq=0 (empty window) can't
      // assert anything about whether older entries exist. A trim always
      // implies older entries exist, since we just dropped some.
      hasOlder: previous.hasOlder || trimmed,
      status: "loaded",
      lastError: null,
      needsTailValidation: false,
    };
    this.updateState(workerId, next);

    // Gap chasing happens in the fetch wrapper's .finally so that
    // inFlightByWorker is cleared before the recursive call.
  }

  private updateState(workerId: string, next: WorkerStreamState): void {
    this.stateByWorker.set(workerId, next);
    if (next.status === "loaded" && !next.needsTailValidation) {
      this.everLoadedWorkers.add(workerId);
    }
    if (next.status === "loaded") {
      this.rememberState(workerId, next.entries);
    }
    const listeners = this.listenersByWorker.get(workerId);
    if (!listeners) {
      return;
    }
    for (const listener of listeners) {
      listener(next);
    }
  }

  private getCachedEntries(workerId: string): WorkerEntry[] {
    const cached = this.readEnvelope().workers[workerId];
    if (!cached || !isWorkerEntryArray(cached.entries)) {
      return [];
    }
    // Trim to the tail window. The cache used to rehydrate full
    // transcripts which caused the worker view to render every entry
    // from seq 1 and then auto-scroll down — bad UX on long sessions.
    // We want the user to see the most recent N entries immediately,
    // then load older ones on scroll-back via loadOlder().
    if (cached.entries.length > DEFAULT_TAIL_LIMIT) {
      return cached.entries.slice(-DEFAULT_TAIL_LIMIT);
    }
    return cached.entries;
  }

  private rememberState(workerId: string, entries: WorkerEntry[]): void {
    if (!this.storage) {
      return;
    }

    const currentEnvelope = this.readEnvelope();
    if (entries.length === 0) {
      const { [workerId]: _removed, ...workers } = currentEnvelope.workers;
      this.envelope = { ...currentEnvelope, workers };
      this.scheduleFlush();
      return;
    }

    this.envelope = this.pruneEnvelope({
      ...currentEnvelope,
      workers: {
        ...currentEnvelope.workers,
        [workerId]: {
          updatedAt: this.now(),
          entries,
        },
      },
    });
    this.scheduleFlush();
  }

  /** Write the pending cache envelope to storage now. */
  flushCache(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const envelope = this.envelope;
    if (!this.storage || !envelope) {
      return;
    }

    const serialized = JSON.stringify({
      version: 1,
      workers: Object.fromEntries(
        Object.entries(envelope.workers).map(([id, cached]) => [id, {
          updatedAt: cached.updatedAt,
          entries: cached.entries.map(compactEntryForCache),
        }]),
      ),
    } satisfies WorkerEntriesCacheEnvelope);
    if (serialized.length > this.maxSerializedBytes) {
      return;
    }

    try {
      this.storage.setItem(this.storageKey, serialized);
    } catch {
      // localStorage is a preview cache only; live server state remains authoritative.
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) {
      return;
    }

    if (this.flushIntervalMs <= 0) {
      this.flushCache();
      return;
    }

    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushCache();
    }, this.flushIntervalMs);
    (this.flushTimer as { unref?: () => void }).unref?.();
  }

  private readEnvelope(): WorkerEntriesCacheEnvelope {
    if (!this.storage) {
      return emptyEnvelope();
    }

    if (this.envelope) {
      return this.envelope;
    }

    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) {
        this.envelope = emptyEnvelope();
        return this.envelope;
      }

      const parsed = JSON.parse(raw) as Partial<WorkerEntriesCacheEnvelope>;
      if (parsed.version !== 1 || typeof parsed.workers !== "object" || parsed.workers === null) {
        this.envelope = emptyEnvelope();
        return this.envelope;
      }
      this.envelope = {
        version: 1,
        workers: parsed.workers as Record<string, CachedWorkerStream>,
      };
      return this.envelope;
    } catch {
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        // Ignore cleanup failures.
      }
      this.envelope = emptyEnvelope();
      return this.envelope;
    }
  }

  private pruneEnvelope(envelope: WorkerEntriesCacheEnvelope): WorkerEntriesCacheEnvelope {
    return {
      version: 1,
      workers: Object.fromEntries(
        Object.entries(envelope.workers)
          .sort((left, right) => {
            const updatedDelta = right[1].updatedAt - left[1].updatedAt;
            return updatedDelta !== 0 ? updatedDelta : left[0].localeCompare(right[0]);
          })
          .slice(0, this.maxWorkers),
      ),
    };
  }
}

// A single process-wide instance is fine because manager state is keyed
// by workerId and the same worker is never owned by two tabs. The
// reset() method exists for tests; production code should not call it.
export const workerEntriesManager = new WorkerEntriesManager();

/**
 * Subscribe to the unified worker conversation stream for a single
 * worker. Returns the live state plus a `isLoaded` boolean derived
 * from the manager's contiguous-prefix invariant.
 *
 * `workerId === null` returns a stable empty state and skips the
 * fetch.
 */
interface UseWorkerStreamOptions {
  refreshIntervalMs?: number | null;
}

export function useWorkerStream(
  workerId: string | null,
  initialEntries: WorkerEntry[] = [],
  options: UseWorkerStreamOptions = {},
) {
  const runtimeApis = useRuntimeAPIs();
  workerEntriesManager.configure(runtimeApis.workers.listEntries);
  const state = useSyncExternalStore(
    useCallback((listener) => (
      workerId ? workerEntriesManager.subscribe(workerId, listener) : () => {}
    ), [workerId]),
    useCallback(() => (
      workerId ? workerEntriesManager.getState(workerId, initialEntries) : EMPTY_WORKER_STREAM_STATE
    ), [initialEntries, workerId]),
    () => EMPTY_WORKER_STREAM_STATE,
  );
  useEffect(() => {
    if (!workerId) {
      return;
    }
    void workerEntriesManager.ensureLoaded(workerId);
  }, [workerId]);
  useEffect(() => {
    if (!workerId || !options.refreshIntervalMs || options.refreshIntervalMs <= 0) {
      return;
    }
    const intervalId = window.setInterval(() => {
      void workerEntriesManager.refresh(workerId);
    }, options.refreshIntervalMs);
    return () => window.clearInterval(intervalId);
  }, [options.refreshIntervalMs, workerId]);
  const loadOlder = useCallback((limit?: number) => {
    if (!workerId) return Promise.resolve();
    return workerEntriesManager.loadOlder(workerId, limit);
  }, [workerId]);
  const entries = useMemo(() => coalesceWorkerEntriesById(state.entries), [state.entries]);
  return {
    state,
    entries,
    isLoaded: workerId ? workerEntriesManager.isLoaded(workerId) : false,
    hasEverLoaded: workerId ? workerEntriesManager.hasEverLoaded(workerId) : false,
    hasOlder: state.hasOlder,
    loadOlder,
  };
}
