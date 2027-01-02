import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { promises as fs, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { brotliDecompressSync, gzipSync, gunzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import { eq } from "drizzle-orm";
import { incomingAgentCommunication, outgoingAgentCommunication } from "@/lib/agent-communication";
import type { AgentOutputEntry } from "@/lib/agent-output";
import type { AgentRecord } from "@/server/bridge-client";
import { getAppDataPath } from "@/server/app-root";
import { resolveArtifactStreamLocation } from "@/server/artifacts/append-only-store";
import {
  INDEX_CADENCE,
  appendIndexEntries,
  appendIndexEntry,
  findIndexPointForSeq,
  readIndex,
  rebuildIndex,
  shouldIndex,
  type IndexEntry,
} from "@/server/artifacts/stream-index";
import { emitNamedEvent, type WorkerStreamIndexRebuildReason } from "@/server/events/named-events";
import type {
  WorkerEntry,
} from "@/server/workers/entries-types";
import { preserveInlineImageContentData } from "@/shared/worker-entries";

type OutputEntry = WorkerEntry;

const RUN_DATA_SUBDIR = "run-data";
const COMPRESSED_LEGACY_PREFIX = "br:v1:";
const RAW_HISTORY_LINE_LIMIT = 8;
const RAW_HISTORY_HEAD_LINES = 4;
const RAW_HISTORY_TAIL_LINES = 4;
const RAW_HISTORY_CHAR_LIMIT = 4_000;
const WORKER_FILE_LOCK_STALE_MS = 30_000;
const WORKER_FILE_LOCK_UPDATE_MS = 5_000;
const WORKER_FILE_LOCK_RETRIES = 20;
const WORKER_FILE_LOCK_MIN_TIMEOUT_MS = 25;
const WORKER_FILE_LOCK_MAX_TIMEOUT_MS = 250;
const WORKER_FILE_LOCK_FACTOR = 1.2;

const TERMINAL_WORKER_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "error",
  "stopped",
  "done",
]);

export const WORKER_COMPACTION_MIN_AGE_MS = 5 * 60 * 1000;

function runDataDir() {
  return getAppDataPath(RUN_DATA_SUBDIR);
}

function legacyRunDir(runId: string) {
  return path.join(runDataDir(), runId);
}

// Must match the `workers/` prefix in `streamRelativePath` for the
// "worker_entries" kind (src/server/artifacts/append-only-store.ts).
const WORKER_STREAM_DIR_NAME = "workers";

function legacyWorkerFilePath(runId: string, workerId: string) {
  return path.join(legacyRunDir(runId), `${workerId}.jsonl`);
}

function legacyWorkerCompressedFilePath(runId: string, workerId: string) {
  return `${legacyWorkerFilePath(runId, workerId)}.gz`;
}

type WorkerStreamPaths = {
  filePath: string;
  compressedFilePath: string;
  lockPath: string;
};

// Per-(runId,workerId) cache for the resolved stream paths. Read-mode
// resolution does a SELECT against runs.projectPath plus the artifact
// location resolver; project_path is immutable for a run's lifetime so
// the resolution is stable. Reads happen at snapshot cadence (multiple
// per second), so caching here eliminates a meaningful chunk of the
// per-request latency budget. Write-mode resolution runs through
// ensureArtifactStreamRow, which itself caches downstream; we still
// memoize here so the cache key matches across read/write.
const workerStreamPathsCache = new Map<string, WorkerStreamPaths>();

// Tracks worker chains whose `artifact_streams` row has been ensured
// for write in this process. A separate set from `workerStreamPathsCache`
// because the path cache is populated by both read- and write-mode
// resolution — and read-mode resolution does NOT create the row. So if
// the first call for a chain was a read, the path got cached but no row
// was ever inserted; later write calls used to hit the path cache,
// skip `ensureArtifactStreamRow`, and append to disk forever without a
// metadata row. Result: hand-repairs every time a worker is spawned
// after a cancel (see worker-3 in run 2182b07381c8). Tracking
// ensure-for-write separately lets us populate the row exactly once
// per chain per process, even if a read warmed the path cache first.
const ensuredForWriteByKey = new Set<string>();

async function workerStreamPaths(
  runId: string,
  workerId: string,
  mode: "read" | "write",
): Promise<WorkerStreamPaths> {
  const key = chainKey(runId, workerId);
  if (mode === "write" && !ensuredForWriteByKey.has(key)) {
    try {
      const { ensureArtifactStreamRow } = await import("@/server/artifacts/stream-metadata");
      const row = await ensureArtifactStreamRow({
        runId,
        kind: "worker_entries",
        ownerId: workerId,
      });
      const resolved: WorkerStreamPaths = {
        filePath: row.location.filePath,
        compressedFilePath: row.location.compressedFilePath,
        lockPath: row.location.lockPath,
      };
      workerStreamPathsCache.set(key, resolved);
      ensuredForWriteByKey.add(key);
      return resolved;
    } catch (error) {
      if (String((error as Error).message ?? "").includes("missing run")) {
        const resolved = legacyWorkerStreamPaths(runId, workerId);
        workerStreamPathsCache.set(key, resolved);
        ensuredForWriteByKey.add(key);
        return resolved;
      }
      throw error;
    }
  }

  const cached = workerStreamPathsCache.get(key);
  if (cached) return cached;

  const legacyPaths = legacyWorkerStreamPaths(runId, workerId);
  if (existsSync(legacyPaths.filePath) || existsSync(legacyPaths.compressedFilePath)) {
    workerStreamPathsCache.set(key, legacyPaths);
    return legacyPaths;
  }

  // Read-mode cold path. We do NOT insert an artifact_streams row here
  // — that's exclusively a write responsibility.
  let resolved: WorkerStreamPaths;
  const [{ db }, { runs }] = await Promise.all([
    import("@/server/db"),
    import("@/server/db/schema"),
  ]);
  const run = await db
    .select({ projectPath: runs.projectPath })
    .from(runs)
    .where(eq(runs.id, runId))
    .get();
  if (!run) {
    resolved = legacyWorkerStreamPaths(runId, workerId);
  } else {
    const location = await resolveArtifactStreamLocation(
      {
        runId,
        kind: "worker_entries",
        ownerId: workerId,
        projectPath: run.projectPath ?? null,
      },
      "read",
    );
    resolved = {
      filePath: location.filePath,
      compressedFilePath: location.compressedFilePath,
      lockPath: location.lockPath,
    };
  }
  workerStreamPathsCache.set(key, resolved);
  return resolved;
}

function legacyWorkerStreamPaths(runId: string, workerId: string): WorkerStreamPaths {
  const filePath = legacyWorkerFilePath(runId, workerId);
  return {
    filePath,
    compressedFilePath: `${filePath}.gz`,
    lockPath: `${filePath}.lock`,
  };
}

function runArchivePath(runId: string) {
  return path.join(runDataDir(), `${runId}.zip`);
}

function truncateHistoryStringByChars(value: string) {
  if (value.length <= RAW_HISTORY_CHAR_LIMIT) {
    return value;
  }
  const headLength = Math.floor(RAW_HISTORY_CHAR_LIMIT / 2);
  const tailLength = RAW_HISTORY_CHAR_LIMIT - headLength;
  return [
    value.slice(0, headLength),
    `[${value.length - RAW_HISTORY_CHAR_LIMIT} characters omitted from persisted command history]`,
    value.slice(-tailLength),
  ].join("\n");
}

function truncateHistoryString(value: string) {
  const lines = value.split(/\r?\n/);
  if (lines.length > RAW_HISTORY_LINE_LIMIT) {
    const omitted = lines.length - RAW_HISTORY_HEAD_LINES - RAW_HISTORY_TAIL_LINES;
    return truncateHistoryStringByChars([
      ...lines.slice(0, RAW_HISTORY_HEAD_LINES),
      `[${omitted} lines omitted from persisted command history]`,
      ...lines.slice(-RAW_HISTORY_TAIL_LINES),
    ].join("\n"));
  }
  return truncateHistoryStringByChars(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DIFF_CONTEXT_LINES = 3;
const DIFF_SIDE_CHAR_LIMIT = 4_000;

// Edit tool payloads arrive as { type: "diff", oldText, newText, path }
// where oldText/newText are typically the full pre/post file contents. The
// generic head+tail truncation in truncateHistoryString collapses both sides
// to byte-identical strings when the divergence sits in the middle of a
// large file — so the frontend then sees oldText === newText and renders no
// diff pane at all. Strip the common leading and trailing lines before
// truncation so the persisted oldText/newText retain their actual
// divergence, with a few lines of context on each side.
function compressDiffContentPair(record: Record<string, unknown>): Record<string, unknown> | null {
  const type = typeof record.type === "string" ? record.type : null;
  if (type !== "diff" && type !== "modify") {
    return null;
  }
  const oldText = typeof record.oldText === "string" ? record.oldText : null;
  const newText = typeof record.newText === "string" ? record.newText : null;
  if (oldText == null || newText == null || oldText === newText) {
    return null;
  }

  const oldLines = oldText.split("\n");
  const newLines = newText.split("\n");
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < maxPrefix && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  const remainingOld = oldLines.length - prefix;
  const remainingNew = newLines.length - prefix;
  let suffix = 0;
  const maxSuffix = Math.min(remainingOld, remainingNew);
  while (
    suffix < maxSuffix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  // Always take this path when oldText !== newText. The previous shortcut
  // that returned null for short prefix/suffix sent us into the generic
  // truncateHistoryString fallback, which is a line-count head+tail
  // truncator — when the divergent region sits in the middle of a long
  // file it gets dropped and both sides collapse to byte-identical
  // strings, erasing the diff signal.

  const droppedPrefix = Math.max(0, prefix - DIFF_CONTEXT_LINES);
  const droppedSuffix = Math.max(0, suffix - DIFF_CONTEXT_LINES);
  const keptPrefix = prefix - droppedPrefix;
  const keptSuffix = suffix - droppedSuffix;

  const headLines = oldLines.slice(prefix - keptPrefix, prefix);
  const tailLines = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + keptSuffix);
  const oldMiddleLines = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddleLines = newLines.slice(prefix, newLines.length - suffix);

  const headPrefixMarker = droppedPrefix > 0 ? `[${droppedPrefix} unchanged lines omitted]` : null;
  const tailSuffixMarker = droppedSuffix > 0 ? `[${droppedSuffix} unchanged lines omitted]` : null;
  const before = [
    ...(headPrefixMarker ? [headPrefixMarker] : []),
    ...headLines,
  ].join("\n");
  const after = [
    ...tailLines,
    ...(tailSuffixMarker ? [tailSuffixMarker] : []),
  ].join("\n");

  const oldMiddle = oldMiddleLines.join("\n");
  const newMiddle = newMiddleLines.join("\n");

  const fixedOverhead = before.length + (before ? 1 : 0) + (after ? 1 : 0) + after.length;

  // Character-level common prefix/suffix between the two middles. After
  // line-level prefix/suffix have been stripped, the divergent region
  // still often sits inside one long line (think: minified JS, JSON
  // dumps, single-line edits). Treating the middle as opaque text and
  // truncating its head+tail can chop the divergent slice out entirely
  // and leave both sides byte-identical. Pin the truncation around the
  // divergent slice itself.
  const middleCommonLimit = Math.min(oldMiddle.length, newMiddle.length);
  let middleCommonPrefix = 0;
  while (
    middleCommonPrefix < middleCommonLimit
    && oldMiddle.charCodeAt(middleCommonPrefix) === newMiddle.charCodeAt(middleCommonPrefix)
  ) {
    middleCommonPrefix += 1;
  }
  let middleCommonSuffix = 0;
  const maxMiddleSuffix = middleCommonLimit - middleCommonPrefix;
  while (
    middleCommonSuffix < maxMiddleSuffix
    && oldMiddle.charCodeAt(oldMiddle.length - 1 - middleCommonSuffix)
      === newMiddle.charCodeAt(newMiddle.length - 1 - middleCommonSuffix)
  ) {
    middleCommonSuffix += 1;
  }

  function shrink(middle: string) {
    const middleBudget = Math.max(0, DIFF_SIDE_CHAR_LIMIT - fixedOverhead);
    if (middle.length <= middleBudget) {
      return joinParts([before, middle, after]);
    }

    const divergentStart = Math.max(0, middleCommonPrefix - 32);
    const divergentEnd = Math.min(middle.length, middle.length - middleCommonSuffix + 32);
    const divergent = middle.slice(divergentStart, divergentEnd);

    if (divergent.length <= middleBudget) {
      // Anchor the truncation on the divergent slice itself, with a
      // little surrounding context. Both sides keep the bytes that
      // actually differ, so the diff signal survives.
      const surroundingBudget = middleBudget - divergent.length;
      const leadingBudget = Math.floor(surroundingBudget / 2);
      const trailingBudget = surroundingBudget - leadingBudget;
      const leading = middle.slice(Math.max(0, divergentStart - leadingBudget), divergentStart);
      const trailing = middle.slice(divergentEnd, divergentEnd + trailingBudget);
      const leadingOmitted = divergentStart - leading.length;
      const trailingOmitted = (middle.length - divergentEnd) - trailing.length;
      const segments = [
        leadingOmitted > 0 ? `[${leadingOmitted} characters omitted before divergent region]` : null,
        leading + divergent + trailing,
        trailingOmitted > 0 ? `[${trailingOmitted} characters omitted after divergent region]` : null,
      ].filter((segment): segment is string => Boolean(segment));
      return joinParts([before, segments.join("\n"), after]);
    }

    // The divergent slice itself outruns the budget. Keep its head and
    // tail so both sides still differ — each half is taken from the same
    // anchor offsets in old and new middles, so as long as those bytes
    // disagree the two sides do too.
    const half = Math.max(40, Math.floor(middleBudget / 2));
    const headSlice = divergent.slice(0, half);
    const tailSlice = divergent.slice(-half);
    const omittedInside = divergent.length - headSlice.length - tailSlice.length;
    return joinParts([
      before,
      [
        divergentStart > 0
          ? `[${divergentStart} characters omitted before divergent region]`
          : null,
        headSlice,
        omittedInside > 0
          ? `[${omittedInside} characters omitted from divergent region]`
          : null,
        tailSlice,
        (middle.length - divergentEnd) > 0
          ? `[${middle.length - divergentEnd} characters omitted after divergent region]`
          : null,
      ].filter((segment): segment is string => Boolean(segment)).join("\n"),
      after,
    ]);
  }

  return {
    ...record,
    oldText: shrink(oldMiddle),
    newText: shrink(newMiddle),
    __diffCompressed: true,
  };
}

function joinParts(parts: Array<string | null | undefined>) {
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join("\n");
}

function compactHistoryRawValue(value: unknown): unknown {
  if (typeof value === "string") {
    return truncateHistoryString(value);
  }
  if (Array.isArray(value)) {
    return value.map(compactHistoryRawValue);
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  const compressed = compressDiffContentPair(value);
  if (compressed) {
    // oldText/newText have already been compacted with diff-aware logic
    // that preserves their divergence. Skipping the generic per-string
    // truncator on those two fields is required — line-based truncation
    // would re-collapse them to identical head/tail strings and erase the
    // diff signal.
    return Object.fromEntries(
      Object.entries(compressed)
        .filter(([key]) => key !== "__diffCompressed")
        .map(([key, nested]) => (
          key === "oldText" || key === "newText"
            ? [key, nested]
            : [key, compactHistoryRawValue(nested)]
        )),
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, nested]) => [key, compactHistoryRawValue(nested)]),
  );
}

type CompactableEntry = {
  type?: string;
  text?: string;
  raw?: unknown;
  [key: string]: unknown;
};

export function compactEntryForHistory<T extends CompactableEntry>(entry: T): T {
  // Accepted ACP core plans are already ingress-bounded and their original raw
  // notification is part of the durable replay contract. Generic history
  // compaction must not silently rewrite that accepted evidence.
  if (entry.planProjection === "accepted_core") {
    return entry;
  }
  const text = (entry.type === "tool_call" || entry.type === "tool_call_update") && typeof entry.text === "string"
    ? truncateHistoryString(entry.text)
    : entry.text;
  if (entry.raw === undefined && text === entry.text) {
    return entry;
  }
  let compactedRaw = entry.raw === undefined
    ? undefined
    : preserveInlineImageContentData(entry.type, entry.raw, compactHistoryRawValue(entry.raw));
  // Messages are conversation content, even when a provider embeds them in
  // tool arguments or usage metadata. Do not shorten their body as diagnostics.
  if (isPlainRecord(entry.raw) && isPlainRecord(compactedRaw)) {
    if (outgoingAgentCommunication(entry.raw)) {
      compactedRaw = { ...compactedRaw, rawInput: entry.raw.rawInput };
    } else if (entry.type === "usage" && incomingAgentCommunication("usage", "", entry.raw)) {
      const originalMeta = entry.raw._meta as Record<string, unknown>;
      const compactedMeta = isPlainRecord(compactedRaw._meta) ? compactedRaw._meta : {};
      compactedRaw = { ...compactedRaw, _meta: { ...compactedMeta, "_claude/origin": originalMeta["_claude/origin"] } };
    }
  }
  return {
    ...entry,
    text,
    raw: compactedRaw,
  };
}

// ---------------------------------------------------------------------------
// Per-worker write chain.
//
// Mutating operations on `${runId}/${workerId}` files acquire both an
// in-process chain and an OS-visible lock. The chain keeps local callers
// ordered; the file lock covers Next/server module instances and dev
// process boundaries. Bridge entry deduplication depends on this because
// every writer must re-read the current transcript before assigning seqs.
// ---------------------------------------------------------------------------

const writeChainByKey = new Map<string, Promise<void>>();
let tmpCounter = 0;

// Cache of the next-seq to assign per (runId, workerId). Filled lazily on
// first append by reading existing entries. Kept valid by comparing file
// stat before each chained write so normal streaming appends do not parse
// the whole transcript every tick.
const nextSeqByKey = new Map<string, number>();
// Read-side cache: maps a (runId, workerId) to its latest persisted seq,
// pinned to the file's (size, mtimeMs). On a read we stat the file once;
// if the stat matches the pinned values, we return the cached seq without
// opening the file. Writes happen in a separate bridge process, so this
// cache cannot piggyback on nextSeqByKey — but the stat-based invariant
// catches any external writer's append correctly.
const readLatestSeqByKey = new Map<string, { latestSeq: number; size: number; mtimeMs: number }>();
// Same shape but for the full parsed entries list. Used by
// readWorkerEntriesSince to skip read+parse when (size, mtimeMs) matches.
// The entries list also lets us filter by afterSeq in memory, so even an
// afterSeq=0 first-load is served from this cache after the initial read.
const readEntriesByKey = new Map<string, { entries: WorkerEntry[]; latestSeq: number; size: number; mtimeMs: number }>();
// Cap how many full-entries chains we keep resident. Each value is the
// entire parsed transcript for one worker; with long-running supervisor
// runs across many workers this Map was the dominant resident-memory
// source. Map iteration order is insertion order, so we evict the
// oldest-inserted key on overflow. Cache hits also "touch" the key by
// re-inserting so genuinely-active chains stay resident.
const READ_ENTRIES_CACHE_MAX = 32;
function setReadEntriesCache(
  key: string,
  value: { entries: WorkerEntry[]; latestSeq: number; size: number; mtimeMs: number },
) {
  if (readEntriesByKey.has(key)) {
    readEntriesByKey.delete(key);
  } else if (readEntriesByKey.size >= READ_ENTRIES_CACHE_MAX) {
    const oldestKey = readEntriesByKey.keys().next().value;
    if (oldestKey !== undefined) readEntriesByKey.delete(oldestKey);
  }
  readEntriesByKey.set(key, value);
}
function touchReadEntriesCache(key: string) {
  const value = readEntriesByKey.get(key);
  if (value !== undefined) {
    readEntriesByKey.delete(key);
    readEntriesByKey.set(key, value);
  }
  return value;
}
// Cache of bridge entry ids that have already been written, used to make
// append-from-snapshot idempotent. Built lazily from the file on first
// use and updated on every successful append.
const seenIdsByKey = new Map<string, Set<string>>();
const fingerprintsByKey = new Map<string, Map<string, string>>();
const fileStateByKey = new Map<string, { size: number; mtimeMs: number }>();
let chainCacheDiskRefreshesForTests = 0;

// Bound the write-side chain caches the same way as readEntriesByKey:
// supervisor runs can spawn hundreds of workers and seenIds/fingerprints
// each grow linearly with entry count per worker. Eviction is safe — the
// next refreshChainCaches call rebuilds from disk and from the DB-tracked
// latestSeq. Keep insertion order so cache hits "touch" by re-inserting.
const CHAIN_CACHE_MAX = 64;
function rememberChainKey(key: string) {
  // Insertion-order LRU across the four maps that share this key set.
  if (nextSeqByKey.has(key)) {
    nextSeqByKey.delete(key);
    seenIdsByKey.delete(key);
    fingerprintsByKey.delete(key);
    fileStateByKey.delete(key);
  } else if (nextSeqByKey.size >= CHAIN_CACHE_MAX) {
    const oldest = nextSeqByKey.keys().next().value;
    if (oldest !== undefined) {
      nextSeqByKey.delete(oldest);
      seenIdsByKey.delete(oldest);
      fingerprintsByKey.delete(oldest);
      fileStateByKey.delete(oldest);
    }
  }
}

function chainKey(runId: string, workerId: string) {
  return `${runId}/${workerId}`;
}

function runOnChain<T>(runId: string, workerId: string, task: () => Promise<T>): Promise<T> {
  const key = chainKey(runId, workerId);
  const previous = writeChainByKey.get(key) ?? Promise.resolve();
  const next = previous.then(() => task());
  const tracked = next.then(() => undefined, () => undefined);
  writeChainByKey.set(key, tracked);
  return next.finally(() => {
    if (writeChainByKey.get(key) === tracked) {
      writeChainByKey.delete(key);
    }
  });
}

// A current index has a point within INDEX_CADENCE seqs of the tail. Once it
// lags by two cadences it can no longer bound a read — seeking from its last
// point would parse everything since — so readers stop trusting it.
const STALE_INDEX_SEQ_LAG = 2 * INDEX_CADENCE;
const pendingIndexRebuildByKey = new Map<string, Promise<void>>();

/** Rebuild the index in place. Callers must already hold the worker chain. */
async function rebuildWorkerStreamIndex(
  runId: string,
  workerId: string,
  filePath: string,
  reason: WorkerStreamIndexRebuildReason,
): Promise<void> {
  const started = Date.now();
  try {
    const indexPoints = await rebuildIndex(filePath);
    emitNamedEvent({
      kind: "worker.stream_index_rebuilt",
      runId,
      workerId,
      reason,
      indexPoints,
      durationMs: Date.now() - started,
    });
  } catch (error) {
    emitNamedEvent({
      kind: "worker.stream_index_rebuild_failed",
      runId,
      workerId,
      reason,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Queue one rebuild on the worker's write chain so it cannot interleave
 * with an append. Readers call this and fall back for the current request
 * rather than waiting on it.
 */
function scheduleWorkerStreamIndexRebuild(
  runId: string,
  workerId: string,
  filePath: string,
  reason: WorkerStreamIndexRebuildReason,
) {
  const key = chainKey(runId, workerId);
  if (pendingIndexRebuildByKey.has(key)) return;
  const task = runOnChain(runId, workerId, () => rebuildWorkerStreamIndex(runId, workerId, filePath, reason))
    .finally(() => pendingIndexRebuildByKey.delete(key));
  pendingIndexRebuildByKey.set(key, task);
}

/**
 * The on-disk index, or null when it cannot bound a read of a stream whose
 * tail is at `latestSeq`. A null return for a long stream schedules a rebuild.
 */
async function readCurrentIndex(
  runId: string,
  workerId: string,
  filePath: string,
  latestSeq: number,
): Promise<IndexEntry[] | null> {
  const index = await readIndex(filePath);
  const highest = index?.at(-1);
  if (!index || !highest) {
    if (latestSeq >= STALE_INDEX_SEQ_LAG) {
      scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "missing_index");
    }
    return null;
  }
  if (latestSeq - highest.seq >= STALE_INDEX_SEQ_LAG) {
    scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "stale_index");
    return null;
  }
  return index;
}

/**
 * Serialize a worker-state fence with every append to that worker's JSONL.
 * Rewinds advance the turn generation through this boundary, so provider
 * output that was already queued either lands before the rewind calculates
 * its superseded range or observes the newer generation and is rejected.
 */
export function withWorkerOutputWriteFence<T>(
  runId: string,
  workerId: string,
  task: () => Promise<T>,
): Promise<T> {
  return runOnChain(runId, workerId, () => withWorkerFileLock(runId, workerId, task));
}

/** Above the runtime's own 10s steer timeout, so a lost release cannot block output for good. */
const AGENT_OUTPUT_HOLD_MAX_MS = 15_000;
const agentOutputHolds = new Map<string, Promise<void>>();
const agentOutputHoldOwner = new AsyncLocalStorage<string>();

/**
 * Make other writers of a worker's agent output wait while `task` runs.
 *
 * The stream is append-only, so order on disk is order on screen. A message
 * steered into a running turn is recorded only after the agent accepts it, and
 * the agent can answer first; a sync pass that saved the answer in that gap put
 * it above the message it replies to. Writes made by `task` itself go through.
 */
export async function withAgentOutputHeld<T>(workerId: string, task: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const previous = agentOutputHolds.get(workerId);
  const held = previous ? Promise.all([previous, mine]).then(() => undefined) : mine;
  agentOutputHolds.set(workerId, held);
  try {
    return await agentOutputHoldOwner.run(workerId, task);
  } finally {
    release();
    if (agentOutputHolds.get(workerId) === held) {
      agentOutputHolds.delete(workerId);
    }
  }
}

async function waitForAgentOutputHold(workerId: string) {
  const held = agentOutputHolds.get(workerId);
  if (!held || agentOutputHoldOwner.getStore() === workerId) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    held,
    new Promise<void>((resolve) => { timer = setTimeout(resolve, AGENT_OUTPUT_HOLD_MAX_MS); }),
  ]);
  clearTimeout(timer);
}

async function readWorkerTurnGenerationMatch(workerId: string, expectedTurnGeneration?: number) {
  if (expectedTurnGeneration === undefined) {
    return { matches: true, currentTurnGeneration: null };
  }
  const [{ db }, { workers: workersTable }] = await Promise.all([
    import("@/server/db"),
    import("@/server/db/schema"),
  ]);
  const worker = await db.select({ turnGeneration: workersTable.turnGeneration })
    .from(workersTable)
    .where(eq(workersTable.id, workerId))
    .get();
  return {
    matches: worker?.turnGeneration === expectedTurnGeneration,
    currentTurnGeneration: worker?.turnGeneration ?? null,
  };
}

async function recordStaleWorkerOutputIgnored(args: {
  runId: string;
  workerId: string;
  expectedTurnGeneration: number;
  currentTurnGeneration: number | null;
  source: "entry_append" | "snapshot_batch";
}) {
  emitNamedEvent({ kind: "worker.stale_output_ignored", ...args });
  // Loaded on demand like the turn-generation lookup above: reading a worker
  // stream is a hot path that must not pull the database in with it, and
  // ignoring stale output is rare enough that the import costs nothing here.
  const { recordExecutionEvent } = await import("@/server/events/execution-event-store");
  await recordExecutionEvent({
    runId: args.runId,
    workerId: args.workerId,
    planItemId: null,
    eventType: "stale_worker_output_ignored",
    details: {
      summary: `Ignored stale ${args.source === "snapshot_batch" ? "provider snapshot" : "worker entry"} output from ${args.workerId}.`,
      expectedTurnGeneration: args.expectedTurnGeneration,
      currentTurnGeneration: args.currentTurnGeneration,
      source: args.source,
    },
  });
}

function clearChainCaches(runId: string, workerId: string) {
  const key = chainKey(runId, workerId);
  nextSeqByKey.delete(key);
  seenIdsByKey.delete(key);
  fingerprintsByKey.delete(key);
  fileStateByKey.delete(key);
  readLatestSeqByKey.delete(key);
  readEntriesByKey.delete(key);
}

function workerFileLockDelay(attempt: number) {
  const delay = WORKER_FILE_LOCK_MIN_TIMEOUT_MS * (WORKER_FILE_LOCK_FACTOR ** attempt);
  return Math.min(Math.round(delay), WORKER_FILE_LOCK_MAX_TIMEOUT_MS);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecoverableLockRaceError(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL";
}

async function isWorkerFileLockStale(lockPath: string) {
  try {
    const stat = await fs.stat(lockPath);
    try {
      await fs.access(path.join(lockPath, "owner.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return true;
      }
      throw error;
    }
    return stat.mtimeMs < Date.now() - WORKER_FILE_LOCK_STALE_MS;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return true;
    }
    throw error;
  }
}

async function acquireWorkerFileLock(lockPath: string): Promise<() => Promise<void>> {
  const ownerPath = path.join(lockPath, "owner.json");
  const ownerToken = randomUUID();
  const owner = JSON.stringify({
    token: ownerToken,
    pid: process.pid,
    createdAt: new Date().toISOString(),
  });

  for (let attempt = 0; attempt <= WORKER_FILE_LOCK_RETRIES; attempt += 1) {
    try {
      await fs.mkdir(lockPath);
      try {
        await fs.writeFile(ownerPath, owner, "utf8");
      } catch (error) {
        await fs.rm(lockPath, { recursive: true, force: true });
        if (isRecoverableLockRaceError(error)) {
          continue;
        }
        throw error;
      }

      let released = false;
      const refresh = async () => {
        if (released) {
          return;
        }
        const now = new Date();
        await fs.utimes(lockPath, now, now);
        await fs.utimes(ownerPath, now, now);
      };
      const interval = setInterval(() => {
        void refresh().catch(() => {});
      }, WORKER_FILE_LOCK_UPDATE_MS);
      interval.unref?.();

      return async () => {
        if (released) {
          return;
        }
        released = true;
        clearInterval(interval);
        try {
          const currentOwner = await fs.readFile(ownerPath, "utf8");
          if (currentOwner !== owner) {
            return;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return;
          }
          throw error;
        }
        await fs.rm(lockPath, { recursive: true, force: true });
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw error;
      }

      if (await isWorkerFileLockStale(lockPath)) {
        await fs.rm(lockPath, { recursive: true, force: true });
        continue;
      }

      if (attempt === WORKER_FILE_LOCK_RETRIES) {
        throw Object.assign(new Error(`Timed out waiting for worker output lock: ${lockPath}`), {
          code: "ELOCKED",
        });
      }

      await sleep(workerFileLockDelay(attempt));
    }
  }

  throw Object.assign(new Error(`Timed out waiting for worker output lock: ${lockPath}`), {
    code: "ELOCKED",
  });
}

async function withWorkerFileLock<T>(
  runId: string,
  workerId: string,
  task: (paths: WorkerStreamPaths) => Promise<T>,
): Promise<T> {
  const paths = await workerStreamPaths(runId, workerId, "write");
  await fs.mkdir(path.dirname(paths.filePath), { recursive: true });
  // Appending an empty string with `a` is an atomic touch.
  await fs.writeFile(paths.filePath, "", { flag: "a" });
  const release = await acquireWorkerFileLock(paths.lockPath);
  try {
    return await task(paths);
  } finally {
    await release();
  }
}

async function readWorkerFileState(runId: string, workerId: string) {
  const paths = await workerStreamPaths(runId, workerId, "read");
  try {
    const stat = await fs.stat(paths.filePath);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { size: 0, mtimeMs: 0 };
    }
    throw error;
  }
}

async function refreshChainCaches(runId: string, workerId: string): Promise<{ nextSeq: number; seen: Set<string>; fingerprints: Map<string, string> }> {
  const key = chainKey(runId, workerId);
  const currentFileState = await readWorkerFileState(runId, workerId);
  const cachedNextSeq = nextSeqByKey.get(key);
  const cachedSeen = seenIdsByKey.get(key);
  const cachedFingerprints = fingerprintsByKey.get(key);
  const cachedFileState = fileStateByKey.get(key);
  if (
    cachedNextSeq !== undefined
    && cachedSeen
    && cachedFingerprints
    && cachedFileState
    && cachedFileState.size === currentFileState.size
    && cachedFileState.mtimeMs === currentFileState.mtimeMs
  ) {
    // Touch the LRU so an actively-used chain stays resident.
    rememberChainKey(key);
    nextSeqByKey.set(key, cachedNextSeq);
    seenIdsByKey.set(key, cachedSeen);
    fingerprintsByKey.set(key, cachedFingerprints);
    fileStateByKey.set(key, cachedFileState);
    return {
      nextSeq: cachedNextSeq,
      seen: cachedSeen,
      fingerprints: cachedFingerprints,
    };
  }

  chainCacheDiskRefreshesForTests += 1;
  // Use RAW persisted entries (pre-dedupe, pre-renumber) for the seq cursor
  // so we never advance backward. A previous in-disk corruption (e.g.
  // duplicate seqs from a cross-process race) used to be "corrected" by
  // normalizeWorkerEntrySeqs renumbering from 1, which then caused the
  // writer to land on seqs already present on disk — making the dupe
  // problem self-reinforcing. Read dedup signals (seen ids, fingerprints)
  // from the canonicalized view, but take maxSeq from the raw stream.
  const rawExisting = await readAllPersistedEntries(runId, workerId);
  let rawMaxSeq = 0;
  for (const entry of rawExisting) {
    if (typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > rawMaxSeq) {
      rawMaxSeq = entry.seq;
    }
  }
  const canonical = normalizePersistedEntries(rawExisting);
  const seen = new Set<string>();
  const fingerprints = new Map<string, string>();
  for (const entry of canonical) {
    if (typeof entry.id === "string" && entry.id) {
      seen.add(entry.id);
      fingerprints.set(entry.id, workerEntryFingerprint(entry));
    }
  }
  // Cross-process safety: artifact_streams.latest_seq is updated after every
  // successful commit, so consulting it ensures we never reuse a seq another
  // process already claimed even if our file view is stale.
  let dbLatestSeq = 0;
  try {
    const { readArtifactStreamMetadata } = await import("@/server/artifacts/stream-metadata");
    const metadata = await readArtifactStreamMetadata({
      runId,
      kind: "worker_entries",
      ownerId: workerId,
    });
    if (metadata && typeof metadata.latestSeq === "number" && metadata.latestSeq > 0) {
      dbLatestSeq = metadata.latestSeq;
    }
  } catch {
    // Best-effort — if the metadata read fails, fall back to the file-only
    // cursor. The file lock still serializes within a process.
  }
  const nextSeq = Math.max(rawMaxSeq, dbLatestSeq) + 1;
  rememberChainKey(key);
  nextSeqByKey.set(key, nextSeq);
  seenIdsByKey.set(key, seen);
  fingerprintsByKey.set(key, fingerprints);
  fileStateByKey.set(key, await readWorkerFileState(runId, workerId));
  return { nextSeq, seen, fingerprints };
}

async function rememberWorkerFileState(runId: string, workerId: string) {
  fileStateByKey.set(chainKey(runId, workerId), await readWorkerFileState(runId, workerId));
}

async function readAllPersistedEntries(runId: string, workerId: string): Promise<WorkerEntry[]> {
  // Mirrors readWorkerOutputEntries's plaintext-first fallback chain but
  // returns the raw on-disk shape (WorkerEntry-ish — seq may be absent on
  // legacy lines; that's fine since the writer treats missing seq as 0).
  const paths = await workerStreamPaths(runId, workerId, "read");
  try {
    const body = await fs.readFile(paths.filePath, "utf8");
    const parsed = parseWorkerEntryLines(body);
    if (body.trim() || parsed.length > 0) {
      return parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  const compressed = await readFromCompressedFile(paths.compressedFilePath);
  if (compressed.length > 0) {
    return compressed;
  }
  if (paths.filePath !== legacyWorkerFilePath(runId, workerId)) {
    const legacy = await readFromLegacyWorkerFiles(runId, workerId);
    if (legacy.length > 0) {
      return legacy;
    }
  }
  const archived = await readFromArchive(runId, workerId);
  if (archived.length > 0) {
    return archived;
  }
  return readLegacyDbEntries(workerId);
}

/**
 * Guard against resuming a transcript mid-stream.
 *
 * `refreshChainCaches` seeds the seq cursor from
 * `max(fileMaxSeq, artifact_streams.latest_seq) + 1`. That `max()` exists for
 * cross-process safety, but it has a failure mode: when the plaintext stream
 * file is missing or empty while the DB cursor is already advanced, the writer
 * happily starts numbering at `latest_seq + 1` and appends forward forever. The
 * entries below that seq are never written, so the transcript silently loses its
 * head — the UI then renders the survivors as if the conversation began there.
 * This is what destroyed the head of runs e51514929b72 / e74cf7a81b7f /
 * ef23fac96fdb / 1795ba24270e.
 *
 * The fallback chain in `readAllPersistedEntries` can usually still see that
 * history (compacted `.gz`, the legacy path, or the raw runtime archive), but it
 * is only consulted while the plaintext is empty — the moment one entry lands,
 * the partial file shadows every fallback permanently. So the only safe moment
 * to repair is right here, before the first append.
 *
 * Must be called with the worker file lock held.
 */
async function healStrandedStreamHead(
  runId: string,
  workerId: string,
  paths: WorkerStreamPaths,
): Promise<void> {
  // Fast path: a non-empty file means the head (if any) is already
  // materialized. Normal streaming appends pay one stat and nothing else.
  // Stat `paths.filePath` (the write target) rather than going through
  // `readWorkerFileState`, whose read-mode resolution can point at the legacy
  // flat path and hide an empty live stream.
  const size = await fs.stat(paths.filePath).then((stat) => stat.size).catch(() => 0);
  if (size > 0) {
    return;
  }

  let dbLatestSeq = 0;
  try {
    const { readArtifactStreamMetadata } = await import("@/server/artifacts/stream-metadata");
    const metadata = await readArtifactStreamMetadata({ runId, kind: "worker_entries", ownerId: workerId });
    if (metadata && typeof metadata.latestSeq === "number" && metadata.latestSeq > 0) {
      dbLatestSeq = metadata.latestSeq;
    }
  } catch {
    // Metadata unavailable — nothing to reconcile against, so nothing to heal.
    return;
  }
  if (dbLatestSeq <= 0) {
    // Genuinely a brand-new stream. Numbering starts at 1 as usual.
    return;
  }

  // Empty file + advanced cursor = the head is stranded. Recover whatever the
  // fallback chain can still reach and write it back before numbering resumes.
  let recovered = await readAllPersistedEntries(runId, workerId);
  if (recovered.length === 0) {
    // Last resort: the agent runtime's raw output archive. It is the only
    // source that survived the outage this guard exists to prevent, and it is
    // deliberately NOT in readAllPersistedEntries's chain — `readFromArchive`
    // there reads the run `.zip`, a different artifact entirely.
    recovered = await readFromRuntimeOutputArchive(workerId);
  }
  if (recovered.length === 0) {
    emitNamedEvent({
      kind: "worker.stream_head_unrecoverable",
      runId,
      workerId,
      expectedLatestSeq: dbLatestSeq,
    });
    console.error(
      `[worker-output] ${workerId}: stream file is empty but artifact_streams.latest_seq=${dbLatestSeq}`
      + ` and no fallback source (gz/legacy/archive) holds the missing head.`
      + ` Resuming would strand ${dbLatestSeq} entries; resetting the cursor to 0 so numbering restarts at 1.`,
    );
    // Better to renumber from 1 than to leave a permanent unfillable hole.
    await setStreamCursor(runId, workerId, 0, null);
    return;
  }

  const renumbered = recovered.map((entry, index) => {
    const { seq: _dropped, ...rest } = entry as WorkerEntry & { seq?: number };
    return compactEntryForHistory({ ...rest, seq: index + 1 } as unknown as CompactableEntry) as unknown as WorkerEntry;
  });

  const body = renumbered.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  const tmpPath = `${paths.filePath}.heal-${process.pid}-${(tmpCounter += 1)}.tmp`;
  const handle = await fs.open(tmpPath, "w");
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(tmpPath, paths.filePath);
  // Renumbering moved every line; the old offsets now point elsewhere.
  await rebuildWorkerStreamIndex(runId, workerId, paths.filePath, "file_rewritten");

  // Set the cursor directly: the recovered transcript is authoritative, and it
  // is usually SHORTER than the stale cursor (streaming chunks collapse into
  // assembled entries). `commitArtifactAppend` never moves a cursor backward,
  // so using it here would leave the writer numbering above the file again.
  const last = renumbered.at(-1);
  await setStreamCursor(runId, workerId, renumbered.length, last?.id ?? `seq-${renumbered.length}`);

  // Force the next refreshChainCaches to re-read from the healed file.
  const key = chainKey(runId, workerId);
  nextSeqByKey.delete(key);
  seenIdsByKey.delete(key);
  fingerprintsByKey.delete(key);
  fileStateByKey.delete(key);

  emitNamedEvent({
    kind: "worker.stream_head_healed",
    runId,
    workerId,
    expectedLatestSeq: dbLatestSeq,
    recoveredEntries: renumbered.length,
  });
  console.warn(
    `[worker-output] ${workerId}: recovered ${renumbered.length} stranded entries into an empty stream file`
    + ` (cursor was at ${dbLatestSeq}); transcript head preserved.`,
  );
}

/**
 * Read the agent runtime's raw output archive for a worker and reassemble it
 * into worker-stream shape.
 *
 * The runtime writes every bridge record here as it streams, so this file
 * outlives stream-file damage. Its records are per-chunk, so streaming deltas
 * must be re-joined (see `reassembleArchivedEntries`) or the transcript comes
 * back shredded mid-word.
 */
export async function readFromRuntimeOutputArchive(workerId: string): Promise<WorkerEntry[]> {
  const archivePath = path.join(
    process.cwd(),
    ".omniharness",
    "agent-runtime-output",
    `${workerId}.jsonl`,
  );
  let body: string;
  try {
    body = await fs.readFile(archivePath, "utf8");
  } catch {
    return [];
  }
  const parsed = parseWorkerEntryLines(body).filter((entry) => entry.id !== "output-archive-marker");
  if (parsed.length === 0) {
    return [];
  }
  const { reassembleArchivedEntries } = await import("@/server/agent-runtime/output-store");
  return reassembleArchivedEntries(parsed);
}

/**
 * Recover entries that rolled out of the runtime's live window unsaved.
 *
 * The runtime keeps only the newest ~80 entries live and marks the batch with
 * `output-archive-marker` once older ones were pruned. Normally the oldest live
 * entry was persisted long ago. When it was not, every sync that would have
 * saved the entries in between was skipped (a Codex /goal ran turns for hours
 * on a conversation the runner had settled), and appending only the live window
 * leaves a silent hole in the transcript. The runtime archive still holds the
 * missing stretch, under the same ids.
 *
 * Returns the archived entries after the last one this stream already holds
 * and before the live window. Must be called with the worker file lock held.
 */
async function readArchivedEntriesMissingBeforeLiveWindow(
  runId: string,
  workerId: string,
  liveEntries: NonNullable<AgentRecord["outputEntries"]>,
  persistedFingerprints: Map<string, string>,
): Promise<AgentOutputEntry[]> {
  if (!liveEntries.some((entry) => entry?.id === "output-archive-marker")) {
    return [];
  }
  const firstLiveId = liveEntries.find((entry) => entry?.id && entry.id !== "output-archive-marker")?.id;
  if (!firstLiveId || persistedFingerprints.has(firstLiveId)) {
    return [];
  }

  const archived = await readFromRuntimeOutputArchive(workerId);
  const liveStart = archived.findIndex((entry) => entry.id === firstLiveId);
  if (liveStart < 0) {
    emitNamedEvent({
      kind: "worker.stream_gap_unrecoverable",
      runId,
      workerId,
      reason: "live_entry_not_archived",
    });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "worker.stream.gap_unrecoverable",
      message: "Some worker activity was never saved to this conversation and could not be recovered from the runtime archive.",
      surface: "log",
      runId,
      workerId,
      cause: null,
    });
    return [];
  }
  // Start after the newest archived entry the stream already has, so anything
  // the stream deliberately skipped before it stays skipped.
  let anchor = -1;
  for (let index = liveStart - 1; index >= 0; index -= 1) {
    const id = archived[index]?.id;
    if (id && persistedFingerprints.has(id)) {
      anchor = index;
      break;
    }
  }
  const missing = archived
    .slice(anchor + 1, liveStart)
    .filter((entry) => !entry.id || !persistedFingerprints.has(entry.id)) as unknown as AgentOutputEntry[];
  if (missing.length > 0) {
    emitNamedEvent({
      kind: "worker.stream_gap_backfilled",
      runId,
      workerId,
      recoveredEntries: missing.length,
    });
  }
  return missing;
}

/**
 * Repair a hole that already landed in the middle of a worker stream.
 *
 * `readArchivedEntriesMissingBeforeLiveWindow` keeps new holes from forming;
 * this fills one written before that guard existed. Archived entries that sit
 * between the entry at `afterSeq` and the one after it, and that the stream
 * does not hold, are inserted there. Entries up to `afterSeq` keep their seq;
 * later ones shift up by the number inserted, so open clients must reload.
 */
export async function backfillWorkerStreamGapFromArchive(
  runId: string,
  workerId: string,
  afterSeq: number,
  options: { dryRun?: boolean } = {},
): Promise<{ inserted: number; latestSeq: number }> {
  return runOnChain(runId, workerId, async () => {
    return withWorkerFileLock(runId, workerId, async (paths) => {
      await expandWorkerOutputFileInternal(runId, workerId, paths);
      const persisted = parseWorkerEntryLines(await fs.readFile(paths.filePath, "utf8"));
      const beforeIndex = persisted.findIndex((entry) => entry.seq === afterSeq);
      const before = persisted[beforeIndex];
      const after = persisted[beforeIndex + 1];
      if (!before?.id || !after?.id) {
        throw new Error(`No persisted entry pair at seq ${afterSeq} for ${workerId}`);
      }
      const archived = await readFromRuntimeOutputArchive(workerId);
      const from = archived.findIndex((entry) => entry.id === before.id);
      const to = archived.findIndex((entry) => entry.id === after.id);
      if (from < 0 || to <= from) {
        throw new Error(`The runtime archive cannot place the gap after seq ${afterSeq} for ${workerId}`);
      }
      const persistedIds = new Set(persisted.map((entry) => entry.id).filter(Boolean));
      const missing = archived
        .slice(from + 1, to)
        .filter((entry) => !entry.id || !persistedIds.has(entry.id));
      const latestBefore = persisted.reduce((max, entry) => Math.max(max, entry.seq ?? 0), 0);
      if (options.dryRun || missing.length === 0) {
        return { inserted: missing.length, latestSeq: latestBefore };
      }

      const shift = missing.length;
      const repaired = [
        ...persisted.slice(0, beforeIndex + 1),
        ...missing.map((entry, index) => ({ ...entry, seq: afterSeq + 1 + index })),
        ...persisted.slice(beforeIndex + 1).map((entry) => ({ ...entry, seq: (entry.seq ?? 0) + shift })),
      ].map((entry) => compactEntryForHistory(entry as unknown as CompactableEntry) as unknown as WorkerEntry);

      const tmpPath = `${paths.filePath}.gap-${process.pid}-${(tmpCounter += 1)}.tmp`;
      const handle = await fs.open(tmpPath, "w");
      try {
        await handle.writeFile(repaired.map((entry) => JSON.stringify(entry)).join("\n") + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmpPath, paths.filePath);
      // Inserted lines shifted every later offset and seq.
      await rebuildWorkerStreamIndex(runId, workerId, paths.filePath, "file_rewritten");

      const last = repaired.at(-1);
      const latestSeq = last?.seq ?? 0;
      await setStreamCursor(runId, workerId, latestSeq, last?.id ?? `seq-${latestSeq}`);
      emitNamedEvent({
        kind: "worker.stream_gap_backfilled",
        runId,
        workerId,
        recoveredEntries: shift,
      });
      return { inserted: shift, latestSeq };
    });
  });
}

/**
 * Force `artifact_streams.latest_seq` to match what is actually on disk.
 *
 * `commitArtifactAppend` deliberately never moves a cursor backward, which is
 * right for the append path but wrong for repair — after healing, the file is
 * authoritative and may legitimately be shorter than the stale cursor. This
 * writes the row directly and drops the chain caches so the next write re-reads
 * from the healed file.
 */
async function setStreamCursor(
  runId: string,
  workerId: string,
  latestSeq: number,
  latestRecordId: string | null,
): Promise<void> {
  try {
    const [{ db }, { artifactStreams }, { and: andOp, eq: eqOp }] = await Promise.all([
      import("@/server/db"),
      import("@/server/db/schema"),
      import("drizzle-orm"),
    ]);
    await db
      .update(artifactStreams)
      .set({ latestSeq, latestRecordId, updatedAt: new Date() })
      .where(
        andOp(
          eqOp(artifactStreams.runId, runId),
          eqOp(artifactStreams.kind, "worker_entries"),
          eqOp(artifactStreams.ownerId, workerId),
        ),
      );
  } catch {
    // Non-fatal: the append still proceeds, just at the stale cursor.
  }
  const key = chainKey(runId, workerId);
  nextSeqByKey.delete(key);
  seenIdsByKey.delete(key);
  fingerprintsByKey.delete(key);
  fileStateByKey.delete(key);
}

/**
 * Append a single worker entry to the JSONL file. The writer assigns
 * `seq` from the in-memory cursor (seeded from the file tail on first
 * use). Acquires the per-worker chain so it cannot interleave with
 * compaction/expand/delete.
 *
 * If `entry.id` is already present on disk (or in the seen-ids cache),
 * the call is a no-op and the previously persisted entry is returned
 * with `appended: false` so wake-up publishers do not re-announce old seqs.
 */
export type AppendWorkerEntryResult = {
  entry: WorkerEntry;
  appended: boolean;
  rejectedReason?: "turn_generation_changed";
};

export async function appendWorkerEntryWithResult(
  runId: string,
  workerId: string,
  entry: Omit<WorkerEntry, "seq">,
  options: { expectedTurnGeneration?: number } = {},
): Promise<AppendWorkerEntryResult> {
  return runOnChain(runId, workerId, async () => {
    return withWorkerFileLock(runId, workerId, async (paths) => {
      const generation = await readWorkerTurnGenerationMatch(workerId, options.expectedTurnGeneration);
      if (!generation.matches) {
        await recordStaleWorkerOutputIgnored({
          runId,
          workerId,
          expectedTurnGeneration: options.expectedTurnGeneration!,
          currentTurnGeneration: generation.currentTurnGeneration,
          source: "entry_append",
        });
        return {
          entry: { ...(entry as WorkerEntry), seq: 0 },
          appended: false,
          rejectedReason: "turn_generation_changed" as const,
        };
      }
      // If a compaction race somehow stranded the plaintext file under .gz,
      // expand it first so cache refresh sees the live transcript rather
      // than the lock-created empty placeholder.
      await expandWorkerOutputFileInternal(runId, workerId, paths);
      // Never resume numbering above a head that isn't on disk.
      await healStrandedStreamHead(runId, workerId, paths);

      const { nextSeq, seen, fingerprints } = await refreshChainCaches(runId, workerId);
      if (entry.id && seen.has(entry.id)) {
        // Already persisted; load it back so the caller has a stable
        // record. Linear scan is fine: this is the dedup path and runs at
        // append cadence, not read cadence.
        const persisted = await readCanonicalPersistedEntries(runId, workerId);
        const match = persisted.find((line) => line.id === entry.id);
        if (match && typeof match.seq === "number") {
          return { entry: match, appended: false };
        }
        // Legacy line without seq: assign one virtually based on file
        // position. The writer doesn't advance nextSeq in this case.
        return { entry: { ...(entry as WorkerEntry), seq: 0 }, appended: false };
      }

      const persistedEntry: WorkerEntry = {
        ...(entry as WorkerEntry),
        seq: nextSeq,
      };
      const compact = compactEntryForHistory(persistedEntry as unknown as CompactableEntry) as unknown as WorkerEntry;
      const line = JSON.stringify(compact) + "\n";

      const target = paths.filePath;
      const newlineGuard = await needsLeadingNewline(target);
      // Capture pre-append size so we can record the byte offset of the
      // new line in the sparse seq→offset index. The newline-guard byte
      // (if any) is written before the JSON line, so the line starts one
      // byte past sizeBefore in that case.
      let sizeBefore = 0;
      try {
        sizeBefore = (await fs.stat(target)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const lineStartOffset = sizeBefore + (newlineGuard ? 1 : 0);
      const handle = await fs.open(target, "a");
      try {
        await handle.appendFile(newlineGuard ? "\n" + line : line, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }

      if (shouldIndex(persistedEntry.seq)) {
        // Best-effort: appendIndexEntry swallows its own errors. The
        // index is opportunistic — a failure here only slows future tail
        // reads until the next rebuild.
        await appendIndexEntry(target, {
          seq: persistedEntry.seq,
          offset: lineStartOffset,
        });
      }

      if (entry.id) {
        seen.add(entry.id);
        fingerprints.set(entry.id, workerEntryFingerprint(compact));
      }
      nextSeqByKey.set(chainKey(runId, workerId), nextSeq + 1);
      await rememberWorkerFileState(runId, workerId);
      const { commitArtifactAppend } = await import("@/server/artifacts/stream-metadata");
      await commitArtifactAppend({
        streamId: { runId, kind: "worker_entries", ownerId: workerId },
        seq: compact.seq,
        recordId: compact.id ?? `seq-${compact.seq}`,
      });
      return { entry: compact, appended: true };
    });
  });
}

export async function appendWorkerEntry(
  runId: string,
  workerId: string,
  entry: Omit<WorkerEntry, "seq">,
): Promise<WorkerEntry> {
  return (await appendWorkerEntryWithResult(runId, workerId, entry)).entry;
}

/**
 * Diff-and-append a batch of bridge-emitted output entries. Exact
 * replays are skipped, but changed records with the same bridge id are
 * appended as revisions. Streaming assistant prose can arrive first as
 * "One" and later as the complete paragraph; the append-only stream must
 * publish that later revision with a fresh seq so clients repaint.
 *
 * Existing callers (`persistWorkerSnapshot`) get the same observable
 * behavior as the old overwrite-on-snapshot path with no file rewrite.
 */
export async function writeWorkerOutputEntries(
  runId: string,
  workerId: string,
  entries: AgentRecord["outputEntries"],
  options: { expectedTurnGeneration?: number } = {},
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return true;
  }

  await waitForAgentOutputHold(workerId);
  return runOnChain(runId, workerId, async () => {
    return withWorkerFileLock(runId, workerId, async (paths) => {
      const generation = await readWorkerTurnGenerationMatch(workerId, options.expectedTurnGeneration);
      if (!generation.matches) {
        await recordStaleWorkerOutputIgnored({
          runId,
          workerId,
          expectedTurnGeneration: options.expectedTurnGeneration!,
          currentTurnGeneration: generation.currentTurnGeneration,
          source: "snapshot_batch",
        });
        return false;
      }
      await expandWorkerOutputFileInternal(runId, workerId, paths);
      // Never resume numbering above a head that isn't on disk.
      await healStrandedStreamHead(runId, workerId, paths);

      const { fingerprints } = await refreshChainCaches(runId, workerId);
      const gapEntries = await readArchivedEntriesMissingBeforeLiveWindow(runId, workerId, entries, fingerprints);
      const newEntries: AgentOutputEntry[] = [];
      const acceptedFingerprintsById = new Map<string, string>();
      for (const entry of gapEntries.length > 0 ? [...gapEntries, ...entries] : entries) {
        if (!entry) continue;
        // The agent-runtime live view prepends a synthetic archive marker
        // ("X older raw worker activity records are only in archived
        // history…") when entries have been pruned past the live window.
        // It is a render-time hint, not real conversation content — never
        // persist it into the unified worker stream.
        if (entry.id === "output-archive-marker") {
          continue;
        }
        // Real bridge entries always carry an id; tooling/migration code that
        // hands us synthetic snapshots may not. In that case, treat the entry
        // as opaque and always append (no dedup possible).
        //
        // Dedup keyed on (id, fingerprint): re-writing the exact same
        // entry is a no-op, but a streaming chunk that grew between two
        // persistWorkerSnapshot calls produces a second row with the
        // same id and a longer text — the FE is expected to coalesce by
        // id and render the latest revision. (Test:
        // `appends changed bridge message revisions so streaming prose can expand`.)
        const id = typeof entry.id === "string" && entry.id ? entry.id : null;
        if (id) {
          const fingerprint = bridgeOutputEntryFingerprint(entry);
          if (
            fingerprints.get(id) === fingerprint
            || acceptedFingerprintsById.get(id) === fingerprint
          ) {
            continue;
          }
          acceptedFingerprintsById.set(id, fingerprint);
        }
        newEntries.push(entry);
      }
      if (newEntries.length === 0) {
        return true;
      }

      const key = chainKey(runId, workerId);
      let nextSeq = nextSeqByKey.get(key);
      if (nextSeq === undefined) {
        // refreshChainCaches just populated it; refuse to silently lose entries.
        throw new Error(`writeWorkerOutputEntries: missing nextSeq for ${key}`);
      }

      const target = paths.filePath;
      const newlineGuard = await needsLeadingNewline(target);

      const lines: string[] = [];
      const appendedEntries: WorkerEntry[] = [];
      for (const entry of newEntries) {
        const id = typeof entry.id === "string" && entry.id ? entry.id : `synthetic-${nextSeq}`;
        // Preserve input shape: spread the entry first, then layer on
        // id/seq. Adding null placeholders for absent optional fields
        // would change the on-disk shape callers expect to round-trip.
        const promoted = {
          ...(entry as unknown as Record<string, unknown>),
          id,
          seq: nextSeq,
        };
        const compact = compactEntryForHistory(promoted as unknown as CompactableEntry) as unknown as WorkerEntry;
        lines.push(JSON.stringify(compact));
        appendedEntries.push(compact);
        fingerprints.set(id, workerEntryFingerprint(compact));
        nextSeq += 1;
      }
      const body = lines.join("\n") + "\n";

      // Same sparse index points the single-entry append records; a batch
      // that skipped them left long transcripts with a lagging index.
      let sizeBefore = 0;
      try {
        sizeBefore = (await fs.stat(target)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const indexPoints: IndexEntry[] = [];
      let lineOffset = sizeBefore + (newlineGuard ? 1 : 0);
      for (let index = 0; index < lines.length; index += 1) {
        const seq = appendedEntries[index]!.seq;
        if (shouldIndex(seq)) {
          indexPoints.push({ seq, offset: lineOffset });
        }
        lineOffset += Buffer.byteLength(lines[index]!, "utf8") + 1;
      }

      const handle = await fs.open(target, "a");
      try {
        await handle.appendFile(newlineGuard ? "\n" + body : body, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      await appendIndexEntries(target, indexPoints);
      nextSeqByKey.set(key, nextSeq);
      await rememberWorkerFileState(runId, workerId);
      const latestEntry = appendedEntries.at(-1);
      if (latestEntry && typeof latestEntry.seq === "number" && Number.isFinite(latestEntry.seq)) {
        const { commitArtifactAppend } = await import("@/server/artifacts/stream-metadata");
        await commitArtifactAppend({
          streamId: { runId, kind: "worker_entries", ownerId: workerId },
          seq: latestEntry.seq,
          recordId: latestEntry.id ?? `seq-${latestEntry.seq}`,
        });
      }
      // One wake-up per append batch, not per entry. The frame only carries a
      // cursor — the client responds by pulling everything after its own last
      // seq — so the highest seq in the batch describes the batch completely.
      // Emitting per entry multiplied the wake-up rate (and, before snapshot
      // pacing, the full-rebuild rate) by the batch size for no added
      // information.
      let highestAppendedSeq = 0;
      for (const entry of appendedEntries) {
        if (typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > highestAppendedSeq) {
          highestAppendedSeq = entry.seq;
        }
      }
      if (highestAppendedSeq > 0) {
        emitNamedEvent({
          kind: "worker.entry_appended",
          runId,
          workerId,
          seq: highestAppendedSeq,
        });
      }
      return true;
    });
  });
}

/**
 * If the file ends with bytes that are not a newline (e.g. a previous
 * append was truncated mid-line by a crash), the next append must start
 * with a newline so the truncated line stays a separate broken line
 * rather than being concatenated to our new JSON object. `parseWorkerEntryLines`
 * already tolerates malformed lines, so isolating the broken bytes is
 * enough to recover.
 */
async function needsLeadingNewline(target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(target);
    if (stat.size === 0) {
      return false;
    }
    const handle = await fs.open(target, "r");
    try {
      const buf = Buffer.alloc(1);
      await handle.read(buf, 0, 1, stat.size - 1);
      return buf[0] !== 0x0a;
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function parseWorkerEntryLines(body: string): WorkerEntry[] {
  const out: WorkerEntry[] = [];
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        out.push(parsed as WorkerEntry);
      }
    } catch {
      // skip malformed line (e.g. truncated last line after crash)
    }
  }
  return out;
}

async function readFromCompressedFile(compressed: string): Promise<WorkerEntry[]> {
  try {
    const buf = await fs.readFile(compressed);
    return parseWorkerEntryLines(gunzipSync(buf).toString("utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function readFromLegacyWorkerFiles(runId: string, workerId: string): Promise<WorkerEntry[]> {
  const filePath = legacyWorkerFilePath(runId, workerId);
  try {
    const body = await fs.readFile(filePath, "utf8");
    const parsed = parseWorkerEntryLines(body);
    if (body.trim() || parsed.length > 0) {
      return parsed;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }
  return readFromCompressedFile(legacyWorkerCompressedFilePath(runId, workerId));
}

async function readFromArchive(runId: string, workerId: string): Promise<WorkerEntry[]> {
  const archive = runArchivePath(runId);
  if (!existsSync(archive)) {
    return [];
  }
  try {
    const zip = new AdmZip(archive);
    const entry = zip.getEntry(`${runId}/${workerId}.jsonl`);
    if (!entry) {
      return [];
    }
    return parseWorkerEntryLines(entry.getData().toString("utf8"));
  } catch {
    return [];
  }
}

async function readLegacyDbEntries(workerId: string): Promise<WorkerEntry[]> {
  // Lazy import to avoid a circular dependency through @/server/db.
  const { db } = await import("@/server/db");
  const { workers } = await import("@/server/db/schema");
  const { eq } = await import("drizzle-orm");
  const row = await db
    .select({ outputEntriesJson: workers.outputEntriesJson })
    .from(workers)
    .where(eq(workers.id, workerId))
    .get();
  return parseLegacyOutputEntriesJson(row?.outputEntriesJson) as unknown as WorkerEntry[];
}

/**
 * Read all worker entries. Legacy entries without `seq` are assigned
 * monotonic virtual seqs in file order in-memory only — the file is not
 * rewritten on read. The first compaction sweep that touches the file
 * will persist the assigned seqs.
 */
export async function readWorkerOutputEntries(
  runId: string,
  workerId: string,
): Promise<OutputEntry[]> {
  const entries = await readCanonicalPersistedEntries(runId, workerId);
  return entries as unknown as OutputEntry[];
}

/**
 * Seq of the entry with this id, or null when the worker never wrote it.
 * Used by run recovery to find where a re-delivered user message first
 * landed on the worker that is being rewound.
 */
export async function findWorkerEntrySeqById(
  runId: string,
  workerId: string,
  entryId: string,
): Promise<number | null> {
  const entries = await readCanonicalPersistedEntries(runId, workerId);
  for (const entry of entries) {
    if (entry.id === entryId && typeof entry.seq === "number") {
      return entry.seq;
    }
  }
  return null;
}

/**
 * Read entries with seq strictly greater than `afterSeq`. Returns the
 * latest persisted seq so the caller can advance its cursor even when
 * the returned list is empty (e.g. a wake-up arrived but the on-disk
 * tail hadn't actually changed yet).
 */
export type ReadWorkerEntriesPath =
  | "nextSeq.caughtUp"
  | "cache.caughtUp"
  | "cache.filtered"
  | "jsonl.tail"
  | "jsonl.indexSeek"
  | "canonical.fullRead";

// Cap the forward-fetch response so a client whose afterSeq is far
// behind doesn't get a multi-MB JSON blob (which the dev proxy then
// spends seconds brotli-compressing). The manager's gap-chasing loop
// handles the rest of the catch-up automatically.
const MAX_FORWARD_ENTRIES = 200;

export async function readWorkerEntriesSince(
  runId: string,
  workerId: string,
  afterSeq: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; _path?: ReadWorkerEntriesPath }> {
  const key = chainKey(runId, workerId);
  const paths = await workerStreamPaths(runId, workerId, "read");
  const filePath = paths.filePath;

  // Authoritative in-process cursor: if afterSeq is already at-or-past
  // nextSeq-1, the client is caught up and no FS access is needed. See
  // readWorkerLatestSeq for the same invariant.
  const nextSeq = nextSeqByKey.get(key);
  if (afterSeq > 0 && nextSeq !== undefined && nextSeq > 0 && afterSeq >= nextSeq - 1) {
    return { entries: [], latestSeq: nextSeq - 1, _path: "nextSeq.caughtUp" };
  }

  // Stat the plaintext .jsonl up front. ENOENT here means we'll fall back
  // to compressed/legacy paths inside readCanonicalPersistedEntries and
  // can't validate the entries cache against an mtime, so skip the cache
  // entirely in that case.
  let stat: { size: number; mtimeMs: number } | null = null;
  try {
    const s = await fs.stat(filePath);
    stat = { size: s.size, mtimeMs: s.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  if (stat) {
    const cached = touchReadEntriesCache(key);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      // File hasn't moved since we parsed it — serve from memory.
      // Trim allocation when the caller is already caught up so we don't
      // churn the GC on every snapshot poll.
      if (afterSeq > 0 && cached.latestSeq <= afterSeq) {
        return { entries: [], latestSeq: cached.latestSeq, _path: "cache.caughtUp" };
      }
      const filtered = afterSeq <= 0
        ? cached.entries
        : cached.entries.filter((entry) => typeof entry.seq === "number" && entry.seq > afterSeq);
      const capped = afterSeq > 0 && filtered.length > MAX_FORWARD_ENTRIES
        ? filtered.slice(0, MAX_FORWARD_ENTRIES)
        : filtered;
      return { entries: capped, latestSeq: cached.latestSeq, _path: "cache.filtered" };
    }
  }

  if (afterSeq > 0) {
    const fromJsonlTail = await readWorkerEntriesSinceJsonlTail(runId, workerId, afterSeq);
    if (fromJsonlTail) {
      // Tail-scan only gives us a partial entries list (those > afterSeq),
      // so we can't populate the full-entries cache here. Bump the seq
      // cache for the snapshot path's benefit.
      if (stat) {
        readLatestSeqByKey.set(key, {
          latestSeq: fromJsonlTail.latestSeq,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
      // Cap the response so a client far behind doesn't get a megablob.
      // Returning the oldest unseen entries first lets the manager's
      // gap-chasing fill the rest on subsequent polls.
      const capped = fromJsonlTail.entries.length > MAX_FORWARD_ENTRIES
        ? fromJsonlTail.entries.slice(0, MAX_FORWARD_ENTRIES)
        : fromJsonlTail.entries;
      return {
        entries: capped,
        latestSeq: fromJsonlTail.latestSeq,
        _path: fromJsonlTail.viaIndex ? "jsonl.indexSeek" : "jsonl.tail",
      };
    }
  }

  const withSeqs = await readCanonicalPersistedEntries(runId, workerId);
  let latestSeq = 0;
  for (const entry of withSeqs) {
    if (typeof entry.seq === "number" && entry.seq > latestSeq) {
      latestSeq = entry.seq;
    }
  }
  if (stat) {
    setReadEntriesCache(key, {
      entries: withSeqs,
      latestSeq,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    });
    readLatestSeqByKey.set(key, { latestSeq, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  const filtered = afterSeq <= 0
    ? withSeqs
    : withSeqs.filter((entry) => typeof entry.seq === "number" && entry.seq > afterSeq);
  // Same cap as the tail-scan path: limit forward catch-up responses so
  // the client gets a fast first page even when far behind.
  const capped = afterSeq > 0 && filtered.length > MAX_FORWARD_ENTRIES
    ? filtered.slice(0, MAX_FORWARD_ENTRIES)
    : filtered;
  return { entries: capped, latestSeq, _path: "canonical.fullRead" };
}

/**
 * Read the last `limit` entries (in seq order) and the file's latest seq.
 * Uses the same backward chunk-scan as readWorkerEntriesSinceJsonlTail —
 * for an active worker streaming output we only touch the tail of the
 * file, not the whole transcript.
 *
 * Returns null when the file doesn't exist or the tail-scan can't prove
 * its boundary (e.g. legacy lines without seq). Caller falls back to the
 * canonical full read.
 */
export async function readWorkerEntriesTail(
  runId: string,
  workerId: string,
  limit: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean } | null> {
  if (limit <= 0) {
    return { entries: [], latestSeq: 0, hasOlder: true };
  }
  const tail = await readWorkerEntriesTailJsonl(runId, workerId, limit);
  if (!tail) {
    return null;
  }
  return expandTailToMessageFragmentBoundary(runId, workerId, tail);
}

const PLAN_BOUNDARY_TAIL_WINDOW = 200;
const PLAN_BOUNDARY_SCAN_CHUNK_BYTES = 64 * 1024;
const PLAN_PROJECTION_CACHE_MAX = 500;

/**
 * The deep plan scan's result for a stream, valid through `scannedThroughSeq`.
 * A plan session that outlives the tail window is the normal case for a long
 * conversation, and the plan view is polled: rescanning back to its boundary
 * on every poll parsed ~40MB of a long transcript per request. The scan
 * result stays exact while every entry after it is inside the tail window,
 * which the reader checks again on each poll.
 */
type PlanProjectionCacheEntry = {
  filePath: string;
  ino: number;
  scannedThroughSeq: number;
  projection: WorkerEntry[];
};
const planProjectionCacheByKey = new Map<string, PlanProjectionCacheEntry>();
let planBoundaryScanCount = 0;

function rememberPlanProjection(key: string, entry: PlanProjectionCacheEntry) {
  planProjectionCacheByKey.delete(key);
  planProjectionCacheByKey.set(key, entry);
  if (planProjectionCacheByKey.size > PLAN_PROJECTION_CACHE_MAX) {
    const oldest = planProjectionCacheByKey.keys().next().value;
    if (oldest !== undefined) planProjectionCacheByKey.delete(oldest);
  }
}

function latestPlanBoundary(entries: readonly WorkerEntry[]): WorkerEntry | null {
  let latest: WorkerEntry | null = null;
  for (const entry of entries) {
    if (
      entry.planProjection === "session_reset"
      && typeof entry.acpSessionId === "string"
      && entry.acpSessionId.length > 0
      && typeof entry.seq === "number"
      && entry.seq > 0
      && (!latest || entry.seq > latest.seq)
    ) {
      latest = entry;
    }
  }
  return latest;
}

/**
 * Scan backward until the newest durable ACP session boundary is found.
 * The common path is handled by the sparse-index tail reader above; this
 * deeper scan is only used when a plan session has outlived the tail window.
 */
async function scanLatestPlanBoundaryFromJsonl(filePath: string): Promise<WorkerEntry[] | null | undefined> {
  let size: number;
  try {
    size = (await fs.stat(filePath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (size === 0) return null;

  const acceptedBySession = new Map<string, WorkerEntry>();
  const visit = (entry: WorkerEntry): WorkerEntry[] | null => {
    if (entry.planProjection === "accepted_core" && entry.acpSessionId && !acceptedBySession.has(entry.acpSessionId)) {
      acceptedBySession.set(entry.acpSessionId, entry);
    }
    if (entry.planProjection !== "session_reset" || !entry.acpSessionId) return null;
    const accepted = acceptedBySession.get(entry.acpSessionId);
    return accepted && accepted.seq > entry.seq ? [entry, accepted] : [entry];
  };
  const handle = await fs.open(filePath, "r");
  try {
    let offset = size;
    let leadingFragment = "";
    while (offset > 0) {
      const readSize = Math.min(PLAN_BOUNDARY_SCAN_CHUNK_BYTES, offset);
      offset -= readSize;
      const buffer = Buffer.alloc(readSize);
      await handle.read(buffer, 0, readSize, offset);
      const lines = `${buffer.toString("utf8")}${leadingFragment}`.split("\n");
      const nextLeadingFragment = lines.shift() ?? "";

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]?.trim();
        if (!line) continue;
        try {
          const entry = JSON.parse(line) as WorkerEntry;
          if (typeof entry.seq !== "number" || !Number.isFinite(entry.seq) || entry.seq <= 0) {
            return undefined;
          }
          const projection = visit(entry);
          if (projection) return projection;
        } catch {
          // A malformed line inside the stream means sequence boundaries cannot
          // be proven. Fall back to the canonical legacy/recovery reader.
          return undefined;
        }
      }

      if (offset === 0) {
        const firstLine = nextLeadingFragment.trim();
        if (!firstLine) return null;
        try {
          const entry = JSON.parse(firstLine) as WorkerEntry;
          if (typeof entry.seq !== "number" || !Number.isFinite(entry.seq) || entry.seq <= 0) {
            return undefined;
          }
          return visit(entry);
        } catch {
          return undefined;
        }
      }
      leadingFragment = nextLeadingFragment;
    }
    return null;
  } finally {
    await handle.close();
  }
}

function retainCurrentPlanProjection(
  boundary: WorkerEntry,
  entries: readonly WorkerEntry[],
): WorkerEntry[] {
  let accepted: WorkerEntry | null = null;
  for (const entry of entries) {
    if (
      entry.planProjection === "accepted_core"
      && entry.acpSessionId === boundary.acpSessionId
      && entry.seq > boundary.seq
      && (!accepted || entry.seq > accepted.seq)
    ) {
      accepted = entry;
    }
  }
  return accepted ? [boundary, accepted] : [boundary];
}

/**
 * Bounded derived reader for the current ACP plan. It finds the newest
 * session boundary via the existing sparse-index tail path (or a single
 * backward scan when the boundary is older), retaining only the newest
 * accepted projection for each encountered session.
 */
export async function readLatestWorkerPlanEntries(
  runId: string,
  workerId: string,
): Promise<{ entries: WorkerEntry[]; latestSeq: number }> {
  const paths = await workerStreamPaths(runId, workerId, "read");
  const tail = await readWorkerEntriesTailJsonl(runId, workerId, PLAN_BOUNDARY_TAIL_WINDOW);
  const boundary = tail ? latestPlanBoundary(tail.entries) : null;
  if (boundary && tail) {
    return { entries: retainCurrentPlanProjection(boundary, tail.entries), latestSeq: tail.latestSeq };
  }
  if (tail) {
    if (!tail.hasOlder) return { entries: [], latestSeq: tail.latestSeq };
    const key = chainKey(runId, workerId);
    const ino = await fs.stat(paths.filePath).then((stat) => stat.ino, () => null);
    const cached = planProjectionCacheByKey.get(key);
    const firstTailSeq = tail.entries[0]?.seq;
    // The tail holds no boundary, so a boundary newer than the cached one
    // would have to sit between the scan and the tail. None can when the
    // tail starts at or before the first entry the scan did not see. A
    // rewrite (new inode) or a renumbered stream (seq went backwards)
    // invalidates the scan outright.
    if (
      cached
      && ino !== null
      && cached.filePath === paths.filePath
      && cached.ino === ino
      && typeof firstTailSeq === "number"
      && firstTailSeq <= cached.scannedThroughSeq + 1
      && tail.latestSeq >= cached.scannedThroughSeq
    ) {
      const boundary = cached.projection[0];
      return {
        entries: boundary ? retainCurrentPlanProjection(boundary, [...cached.projection, ...tail.entries]) : [],
        latestSeq: tail.latestSeq,
      };
    }
    // Collect the newest accepted plan while scanning back to its boundary.
    // Paging forward again would repeatedly revisit the same long history.
    planBoundaryScanCount += 1;
    const projection = await scanLatestPlanBoundaryFromJsonl(paths.filePath);
    if (projection !== undefined) {
      if (ino !== null) {
        rememberPlanProjection(key, {
          filePath: paths.filePath,
          ino,
          scannedThroughSeq: tail.latestSeq,
          projection: projection ?? [],
        });
      }
      return { entries: projection ?? [], latestSeq: tail.latestSeq };
    }
  }
  const canonical = await readCanonicalPersistedEntries(runId, workerId);
  const canonicalBoundary = latestPlanBoundary(canonical);
  return {
    entries: canonicalBoundary ? retainCurrentPlanProjection(canonicalBoundary, canonical) : [],
    latestSeq: canonical.reduce((latest, entry) => Math.max(latest, entry.seq || 0), 0),
  };
}

function isWorkerMessageFragmentCandidate(entry: WorkerEntry | null | undefined) {
  if (!entry || entry.type !== "message" || entry.toolCallId || entry.status) {
    return false;
  }
  const text = entry.text ?? "";
  return text.length > 0 && text.length <= 24;
}

function hasWorkerMessageFragmentEvidence(entries: WorkerEntry[]) {
  if (entries.length < 4) {
    return false;
  }

  const totalLength = entries.reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0);
  if (totalLength < 32) {
    return false;
  }

  return entries.some((entry) => {
    const text = entry.text ?? "";
    return /^\s/.test(text)
      || /\s$/.test(text)
      || /^[`.,:;!?()[\]{}<>=+\-_/\\\n]/.test(text);
  });
}

function tailStartsWithFragmentedAssistantMessage(entries: WorkerEntry[]) {
  const initialRun: WorkerEntry[] = [];
  for (const entry of entries) {
    if (!isWorkerMessageFragmentCandidate(entry)) {
      break;
    }
    initialRun.push(entry);
  }
  return hasWorkerMessageFragmentEvidence(initialRun);
}

async function expandTailToMessageFragmentBoundary(
  runId: string,
  workerId: string,
  tail: { entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean },
): Promise<{ entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean }> {
  if (!tail.hasOlder || !tailStartsWithFragmentedAssistantMessage(tail.entries)) {
    return tail;
  }

  const firstTailSeq = tail.entries[0]?.seq;
  if (typeof firstTailSeq !== "number") {
    return tail;
  }

  const all = await readCanonicalPersistedEntries(runId, workerId);
  const firstTailIndex = all.findIndex((entry) => entry.seq === firstTailSeq);
  if (firstTailIndex <= 0) {
    return tail;
  }

  let fragmentStartIndex = firstTailIndex;
  while (
    fragmentStartIndex > 0
    && isWorkerMessageFragmentCandidate(all[fragmentStartIndex])
    && isWorkerMessageFragmentCandidate(all[fragmentStartIndex - 1])
  ) {
    fragmentStartIndex -= 1;
  }

  if (fragmentStartIndex === firstTailIndex) {
    return tail;
  }

  const expanded = all
    .slice(fragmentStartIndex)
    .filter((entry) => entry.seq <= tail.latestSeq);
  const firstExpandedSeq = expanded[0]?.seq;
  return {
    entries: expanded,
    latestSeq: tail.latestSeq,
    hasOlder: fragmentStartIndex > 0 || (typeof firstExpandedSeq === "number" && firstExpandedSeq > 1),
  };
}

async function readWorkerEntriesTailJsonl(
  runId: string,
  workerId: string,
  limit: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean } | null> {
  const { filePath } = await workerStreamPaths(runId, workerId, "read");
  const viaIndex = await readWorkerEntriesTailViaIndex(runId, workerId, filePath, limit);
  if (viaIndex) return viaIndex;
  let size = 0;
  try {
    size = (await fs.stat(filePath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (size <= 0) {
    return { entries: [], latestSeq: 0, hasOlder: false };
  }

  const maxBytes = Math.min(size, 4 * 1024 * 1024);
  const chunkSize = Math.min(maxBytes, 64 * 1024);
  const handle = await fs.open(filePath, "r");
  try {
    let offset = size;
    let tail = "";
    while (offset > 0 && Buffer.byteLength(tail, "utf8") < maxBytes) {
      const readSize = Math.min(chunkSize, offset);
      offset -= readSize;
      const buffer = Buffer.alloc(readSize);
      await handle.read(buffer, 0, readSize, offset);
      tail = buffer.toString("utf8") + tail;

      const parsed = entriesTailInJsonlText(tail, offset === 0, limit);
      if (parsed === "incomplete") {
        continue;
      }
      return parsed;
    }
    return null;
  } finally {
    await handle.close();
  }
}

function entriesTailInJsonlText(
  text: string,
  includesFileStart: boolean,
  limit: number,
): { entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean } | "incomplete" {
  const lines = text.split("\n");
  const firstLineIndex = includesFileStart ? 0 : 1;
  const entries: WorkerEntry[] = [];
  let latestSeq = 0;

  for (let index = lines.length - 1; index >= firstLineIndex; index -= 1) {
    const trimmed = lines[index]?.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as WorkerEntry;
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq)
        ? Math.floor(parsed.seq)
        : 0;
      if (seq <= 0) {
        // Legacy line without seq — boundary can't be proven from the tail.
        return "incomplete";
      }
      if (latestSeq === 0) latestSeq = seq;
      entries.push(parsed);
      if (entries.length >= limit) {
        entries.reverse();
        const lowestSeq = entries[0]?.seq;
        return {
          entries,
          latestSeq,
          // hasOlder iff there's at least one more durable line before
          // the first kept entry — we don't know for sure here unless we
          // saw the file start, so we conservatively assume there is.
          hasOlder: !includesFileStart || (typeof lowestSeq === "number" && lowestSeq > 1),
        };
      }
    } catch {
      // Last line may be a partial write after a crash. Tolerate that
      // single tail malformed line; treat any earlier malformed line as
      // proof we cannot disambiguate the cursor and bail.
      if (index !== lines.length - 1) {
        return "incomplete";
      }
    }
  }

  if (includesFileStart) {
    entries.reverse();
    return { entries, latestSeq, hasOlder: false };
  }
  return "incomplete";
}

/**
 * Read up to `limit` entries with seq strictly less than `beforeSeq`,
 * along with the file's latest seq and whether older entries remain on
 * disk. Used to hydrate scroll-back without re-reading the prefix the
 * client already has.
 */
export async function readWorkerEntriesBefore(
  runId: string,
  workerId: string,
  beforeSeq: number,
  limit: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean }> {
  if (limit <= 0 || beforeSeq <= 1) {
    return { entries: [], latestSeq: 0, hasOlder: false };
  }
  // No clever shortcut: the older range may not be in the tail window, so
  // we read the full canonical entries (using the existing cache) and
  // filter. The readEntriesByKey cache makes repeated scroll-back cheap.
  const all = await readCanonicalPersistedEntries(runId, workerId);
  let latestSeq = 0;
  for (const entry of all) {
    if (typeof entry.seq === "number" && entry.seq > latestSeq) {
      latestSeq = entry.seq;
    }
  }
  const older = all.filter((entry) => typeof entry.seq === "number" && entry.seq < beforeSeq);
  const slice = older.slice(Math.max(0, older.length - limit));
  const lowestKeptSeq = slice[0]?.seq;
  const hasOlder = older.length > slice.length || (typeof lowestKeptSeq === "number" && lowestKeptSeq > 1);
  return { entries: slice, latestSeq, hasOlder };
}

/**
 * Read forward from the on-disk seq→offset index. Returns `null` if the
 * index is missing, lags the tail, or doesn't match the file — caller
 * falls back to the backward tail scan.
 *
 * The index is sparse (one entry per INDEX_CADENCE seqs) so the seek
 * point is at-or-before the first record we need. Stream only one page
 * from that offset, and obtain the latest sequence separately from the tail.
 */
async function readWorkerEntriesSinceViaIndex(
  runId: string,
  workerId: string,
  filePath: string,
  afterSeq: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number } | null> {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const stat = await handle.stat();
      // Obtain the authoritative cursor from the tail, independently of the
      // page. Loading the entire suffix here made each 200-entry plan page
      // reallocate and parse the rest of a long conversation.
      const latestSeq = await readLatestSeqFromJsonlTail(filePath, stat.size);
      if (latestSeq === null) return null;
      const index = await readCurrentIndex(runId, workerId, filePath, latestSeq);
      if (!index) return null;
      // findIndexPointForSeq returns at-or-before; we want the largest seq
      // strictly <= afterSeq so the read starts just before the cutoff.
      // Before the first index point, stream a page from the beginning rather
      // than falling back to a full transcript allocation.
      const seek = findIndexPointForSeq(index, afterSeq) ?? { seq: 0, offset: 0 };
      if (stat.size <= seek.offset) {
        scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
        return null;
      }
      const stream = handle.createReadStream({
        start: seek.offset,
        end: stat.size - 1,
        encoding: "utf8",
        highWaterMark: 64 * 1024,
        autoClose: false,
      });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const entries: WorkerEntry[] = [];
      // The seek line must be the record the index names. An offset left
      // behind by a rewrite can land later in the file, and starting there
      // would silently skip the entries in between.
      let seekVerified = seek.seq === 0;
      try {
        for await (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          let parsed: WorkerEntry;
          try {
            parsed = JSON.parse(trimmed) as WorkerEntry;
          } catch {
            if (!seekVerified) {
              scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
              return null;
            }
            // An incomplete final append is not part of the durable page.
            // Fall back if corruption appears before the authoritative tail.
            if (entries.at(-1)?.seq === latestSeq) break;
            return null;
          }
          const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq)
            ? Math.floor(parsed.seq)
            : 0;
          if (!seekVerified) {
            if (seq !== seek.seq) {
              scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
              return null;
            }
            seekVerified = true;
          }
          if (seq <= 0) return null;
          if (seq > afterSeq) entries.push(parsed);
          if (entries.length >= MAX_FORWARD_ENTRIES) break;
        }
        return { entries, latestSeq };
      } finally {
        lines.close();
        stream.destroy();
      }
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Read the last `limit` entries via the seq→offset index. Returns `null`
 * if the index can't help (missing, lagging the tail, mismatched, or not
 * reaching the desired range) — caller falls back to backward scan.
 */
async function readWorkerEntriesTailViaIndex(
  runId: string,
  workerId: string,
  filePath: string,
  limit: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; hasOlder: boolean } | null> {
  let body: string;
  let seek: IndexEntry;
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const stat = await handle.stat();
      const tailSeq = await readLatestSeqFromJsonlTail(filePath, stat.size);
      if (tailSeq === null) return null;
      const index = await readCurrentIndex(runId, workerId, filePath, tailSeq);
      if (!index) return null;
      // Seek far enough back from the tail to cover `limit` records.
      // INDEX_CADENCE=100 so two index points back covers up to 200 records.
      const target = Math.max(1, tailSeq - Math.max(limit, 100) - 1);
      const point = findIndexPointForSeq(index, target);
      if (!point) return null;
      seek = point;
      const length = Math.max(0, stat.size - seek.offset);
      if (length === 0) {
        scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
        return null;
      }
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, seek.offset);
      body = buf.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const lines = body.split("\n");
  const parsed: WorkerEntry[] = [];
  let latestSeq = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as WorkerEntry;
      const seq = typeof entry.seq === "number" && Number.isFinite(entry.seq)
        ? Math.floor(entry.seq)
        : 0;
      if (parsed.length === 0 && seq !== seek.seq) {
        // The seek line must be the record the index names.
        scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
        return null;
      }
      if (seq <= 0) return null;
      if (seq > latestSeq) latestSeq = seq;
      parsed.push(entry);
    } catch {
      if (parsed.length === 0) {
        scheduleWorkerStreamIndexRebuild(runId, workerId, filePath, "index_mismatch");
        return null;
      }
      // Trailing partial line is tolerable; mid-stream malformed line
      // means we can't trust the seek window.
      if (i !== lines.length - 1) return null;
    }
  }
  if (parsed.length === 0) return null;
  const slice = parsed.slice(Math.max(0, parsed.length - limit));
  // We started at an index point > seq 1, so there are by definition
  // older records on disk that we skipped.
  return { entries: slice, latestSeq, hasOlder: seek.seq > 1 };
}

async function readWorkerEntriesSinceJsonlTail(
  runId: string,
  workerId: string,
  afterSeq: number,
): Promise<{ entries: WorkerEntry[]; latestSeq: number; viaIndex: boolean } | null> {
  const { filePath } = await workerStreamPaths(runId, workerId, "read");
  // Index-based seek beats the backward chunk scan when available.
  const viaIndex = await readWorkerEntriesSinceViaIndex(runId, workerId, filePath, afterSeq);
  if (viaIndex) return { ...viaIndex, viaIndex: true };
  let size = 0;
  try {
    size = (await fs.stat(filePath)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  if (size <= 0) {
    return null;
  }

  // Read the tail window in one shot and parse once. The previous
  // implementation read 64KB chunks and re-parsed the accumulated tail
  // after every chunk — O(maxBytes^2 / chunkSize) parse work in the
  // worst case. Under active write load (cache constantly invalidated by
  // mtime changes) that was the dominant CPU draw on the worker-entries
  // route.
  const maxBytes = Math.min(size, 1024 * 1024);
  const readSize = Math.min(maxBytes, size);
  const offset = size - readSize;
  const buffer = Buffer.alloc(readSize);
  const handle = await fs.open(filePath, "r");
  try {
    await handle.read(buffer, 0, readSize, offset);
  } finally {
    await handle.close();
  }
  const tail = buffer.toString("utf8");
  const parsed = entriesSinceInJsonlText(tail, offset === 0, afterSeq);
  if (parsed.complete) {
    return {
      entries: parsed.entries,
      latestSeq: parsed.latestSeq,
      viaIndex: false,
    };
  }
  return null;
}

function entriesSinceInJsonlText(text: string, includesFileStart: boolean, afterSeq: number) {
  const lines = text.split("\n");
  const firstLineIndex = includesFileStart ? 0 : 1;
  const entries: WorkerEntry[] = [];
  let latestSeq = 0;

  for (let index = lines.length - 1; index >= firstLineIndex; index -= 1) {
    const trimmed = lines[index]?.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as WorkerEntry;
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq)
        ? Math.floor(parsed.seq)
        : 0;
      if (seq <= 0) {
        return { complete: false, entries: [], latestSeq: 0 };
      }
      latestSeq = Math.max(latestSeq, seq);
      if (seq <= afterSeq) {
        entries.reverse();
        return { complete: true, entries, latestSeq };
      }
      entries.push(parsed);
    } catch {
      // Last line can be truncated after a crash. Older malformed lines
      // are unusual; if we cannot prove the cursor boundary, fall back.
      if (index !== lines.length - 1) {
        return { complete: false, entries: [], latestSeq: 0 };
      }
    }
  }

  if (includesFileStart) {
    entries.reverse();
    return { complete: true, entries, latestSeq };
  }
  return { complete: false, entries: [], latestSeq: 0 };
}

/**
 * Return the latest durable worker-entry sequence number without loading
 * the whole transcript in the common JSONL case. Snapshot/bootstrap routes
 * only need this cursor hint; full content is fetched via
 * `readWorkerEntriesSince`.
 */
export async function readWorkerLatestSeq(
  runId: string,
  workerId: string,
): Promise<number> {
  const key = chainKey(runId, workerId);

  // Authoritative in-process cursor: every append in this process bumps
  // nextSeqByKey. If it's set, the latest persisted seq is nextSeq - 1
  // and no FS access is required. All writers to these files live in
  // the same Node process as this reader (see writeWorkerOutputEntries
  // call sites — sync.ts, snapshots.ts, recovery-reconciler.ts), so
  // this cache cannot fall behind disk.
  const nextSeq = nextSeqByKey.get(key);
  if (nextSeq !== undefined && nextSeq > 0) {
    return nextSeq - 1;
  }

  const { filePath } = await workerStreamPaths(runId, workerId, "read");
  let statForCache: { size: number; mtimeMs: number } | null = null;
  try {
    const stat = await fs.stat(filePath);
    statForCache = { size: stat.size, mtimeMs: stat.mtimeMs };
    const cached = readLatestSeqByKey.get(key);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached.latestSeq;
    }
    if (stat.size > 0) {
      // The backward scan finds the last complete line in its first 64KB
      // chunk. Do not seek forward from the index here: a lagging index
      // turns that into a parse of everything after its last point.
      const seq = await readLatestSeqFromJsonlTail(filePath, stat.size);
      if (seq !== null) {
        readLatestSeqByKey.set(key, { latestSeq: seq, size: stat.size, mtimeMs: stat.mtimeMs });
        return seq;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const entries = await readCanonicalPersistedEntries(runId, workerId);
  let latestSeq = 0;
  for (const entry of entries) {
    if (typeof entry.seq === "number" && Number.isFinite(entry.seq) && entry.seq > latestSeq) {
      latestSeq = entry.seq;
    }
  }
  if (statForCache) {
    readLatestSeqByKey.set(key, { latestSeq, size: statForCache.size, mtimeMs: statForCache.mtimeMs });
  }
  return latestSeq;
}

async function readLatestSeqFromJsonlTail(filePath: string, size: number): Promise<number | null> {
  const maxBytes = Math.min(size, 1024 * 1024);
  const chunkSize = Math.min(maxBytes, 64 * 1024);
  const handle = await fs.open(filePath, "r");
  try {
    let offset = size;
    let tail = "";
    while (offset > 0 && Buffer.byteLength(tail, "utf8") < maxBytes) {
      const readSize = Math.min(chunkSize, offset);
      offset -= readSize;
      const buffer = Buffer.alloc(readSize);
      await handle.read(buffer, 0, readSize, offset);
      tail = buffer.toString("utf8") + tail;

      const seq = latestSeqInJsonlText(tail, offset === 0);
      if (seq !== null) {
        return seq;
      }
    }
    return null;
  } finally {
    await handle.close();
  }
}

function latestSeqInJsonlText(text: string, includesFileStart: boolean): number | null {
  const lines = text.split("\n");
  const firstLineIndex = includesFileStart ? 0 : 1;
  for (let index = lines.length - 1; index >= firstLineIndex; index -= 1) {
    const trimmed = lines[index]?.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as { seq?: unknown };
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq)
        ? Math.floor(parsed.seq)
        : 0;
      if (seq > 0) {
        return seq;
      }
      return null;
    } catch {
      // The last line may be a partial write after a crash. Keep walking
      // backward for the latest complete entry.
    }
  }
  return null;
}

async function readCanonicalPersistedEntries(runId: string, workerId: string): Promise<WorkerEntry[]> {
  return normalizePersistedEntries(await readAllPersistedEntries(runId, workerId));
}

function normalizePersistedEntries(entries: WorkerEntry[]): WorkerEntry[] {
  const deduped = dedupePersistedEntries(entries);
  return normalizeWorkerEntrySeqs(deduped);
}

function workerEntryFingerprint(entry: unknown): string {
  if (!isPlainRecord(entry)) {
    return JSON.stringify(entry);
  }
  const { seq: _seq, ...rest } = entry;
  return JSON.stringify(rest);
}

function bridgeOutputEntryFingerprint(entry: AgentOutputEntry): string {
  const compact = compactEntryForHistory({
    ...(entry as unknown as Record<string, unknown>),
    seq: 0,
  } as unknown as CompactableEntry);
  return workerEntryFingerprint(compact);
}

function dedupePersistedEntries(entries: WorkerEntry[]): WorkerEntry[] {
  const seenFingerprints = new Set<string>();
  const out: WorkerEntry[] = [];
  for (const entry of entries) {
    const fingerprint = workerEntryFingerprint(entry);
    if (seenFingerprints.has(fingerprint)) {
      continue;
    }
    seenFingerprints.add(fingerprint);
    out.push(entry);
  }
  return out;
}

function normalizeWorkerEntrySeqs(entries: WorkerEntry[]): WorkerEntry[] {
  let previousSeq = 0;
  let needsRewrite = false;
  for (const entry of entries) {
    if (
      typeof entry.seq !== "number"
      || !Number.isFinite(entry.seq)
      || entry.seq <= previousSeq
    ) {
      needsRewrite = true;
      break;
    }
    previousSeq = entry.seq;
  }
  if (!needsRewrite) {
    return entries;
  }
  return entries.map((entry, index) => ({ ...entry, seq: index + 1 }));
}

export function parseLegacyOutputEntriesJson(value: string | null | undefined): OutputEntry[] {
  if (!value?.trim()) {
    return [];
  }
  const trimmed = value.trim();
  try {
    if (trimmed.startsWith(COMPRESSED_LEGACY_PREFIX)) {
      // Decompress synchronously using zlib for the one-shot migration path.
      const decoded = brotliDecompressSync(Buffer.from(trimmed.slice(COMPRESSED_LEGACY_PREFIX.length), "base64")).toString("utf8");
      const parsed = JSON.parse(decoded);
      return Array.isArray(parsed) ? parsed as OutputEntry[] : [];
    }
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed as OutputEntry[] : [];
  } catch {
    return [];
  }
}

async function compactWorkerOutputFileInternal(paths: WorkerStreamPaths): Promise<boolean> {
  const source = paths.filePath;
  let body: Buffer;
  try {
    body = await fs.readFile(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  // Rewrite the on-disk lines with their resolved seqs so legacy
  // pre-seq entries pick up durable sequence numbers in the gzip.
  const parsed = parseWorkerEntryLines(body.toString("utf8"));
  const withSeqs = normalizePersistedEntries(parsed);
  const normalizedBody = Buffer.from(withSeqs.map((entry) => JSON.stringify(entry)).join("\n") + (withSeqs.length > 0 ? "\n" : ""), "utf8");

  const target = paths.compressedFilePath;
  tmpCounter = (tmpCounter + 1) >>> 0;
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${tmpCounter}`;
  const compressed = gzipSync(normalizedBody);
  try {
    await fs.writeFile(tmp, compressed);
    await fs.rename(tmp, target);
  } catch (error) {
    fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
  await fs.unlink(source).catch(() => undefined);
  // Caches stay valid: compaction preserves seqs and ids; the file just
  // moves from .jsonl to .gz. Caller holds the per-worker chain so no
  // append is concurrent with this move.
  return true;
}

async function expandWorkerOutputFileInternal(
  runId: string,
  workerId: string,
  paths: WorkerStreamPaths,
): Promise<boolean> {
  const source = paths.compressedFilePath;
  let body: Buffer;
  try {
    body = await fs.readFile(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  const decompressed = gunzipSync(body);
  const target = paths.filePath;
  tmpCounter = (tmpCounter + 1) >>> 0;
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${tmpCounter}`;
  try {
    await fs.writeFile(tmp, decompressed);
    await fs.rename(tmp, target);
  } catch (error) {
    fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
  await fs.unlink(source).catch(() => undefined);
  // Caches stay valid: the bytes are the same, only the file shape changed.
  // The index does not: compaction normalizes lines, so any index left
  // beside the .gz may describe different bytes.
  await rebuildWorkerStreamIndex(runId, workerId, target, "file_rewritten");
  return true;
}

export async function compactWorkerOutputFile(runId: string, workerId: string): Promise<boolean> {
  return runOnChain(runId, workerId, async () => {
    const paths = await workerStreamPaths(runId, workerId, "read");
    if (!existsSync(paths.filePath)) {
      return false;
    }
    return withWorkerFileLock(runId, workerId, (lockedPaths) => compactWorkerOutputFileInternal(lockedPaths));
  });
}

export async function expandWorkerOutputFile(runId: string, workerId: string): Promise<boolean> {
  return runOnChain(runId, workerId, () =>
    withWorkerFileLock(runId, workerId, (paths) => expandWorkerOutputFileInternal(runId, workerId, paths)));
}

export async function compactRunOutputs(runId: string): Promise<{ compactedWorkerIds: string[] }> {
  const [{ db }, { workers }] = await Promise.all([
    import("@/server/db"),
    import("@/server/db/schema"),
  ]);
  const runWorkers = await db
    .select({ id: workers.id })
    .from(workers)
    .where(eq(workers.runId, runId));
  const compactedWorkerIds: string[] = [];
  for (const worker of runWorkers) {
    const ok = await compactWorkerOutputFile(runId, worker.id);
    if (ok) compactedWorkerIds.push(worker.id);
  }
  return { compactedWorkerIds };
}

/**
 * Per-worker gzip sweep. Compacts any plaintext `.jsonl` whose worker is in a
 * terminal status and whose file hasn't been touched for at least
 * `minAgeMs`. Idempotent — safe to call repeatedly.
 *
 * Acquires the per-worker write chain before touching each file. An
 * earlier version of this sweep mutated files outside the chain, which
 * could drop an append racing the rename; that latent loss bug is fixed
 * here.
 */
export async function compactStaleWorkerOutputs(options: {
  minAgeMs?: number;
  now?: number;
} = {}): Promise<{ compacted: Array<{ runId: string; workerId: string }> }> {
  const minAgeMs = options.minAgeMs ?? WORKER_COMPACTION_MIN_AGE_MS;
  const now = options.now ?? Date.now();
  const root = runDataDir();
  let runDirs: string[];
  try {
    runDirs = await fs.readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { compacted: [] };
    }
    throw error;
  }

  const { db } = await import("@/server/db");
  const { workers } = await import("@/server/db/schema");
  const { inArray } = await import("drizzle-orm");

  // Collect candidate (runId, workerId) pairs from disk before hitting the DB.
  const candidates: Array<{ runId: string; workerId: string; filePath: string }> = [];
  for (const entry of runDirs) {
    const runPath = path.join(root, entry);
    let stat;
    try {
      stat = await fs.stat(runPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    // Legacy transcripts sit directly in the run directory; once a run has an
    // `artifact_streams` row they are written to a `workers/` subdirectory
    // instead. Scanning only the flat layout meant no modern transcript was
    // ever swept, so run-data grew without bound.
    for (const dir of [runPath, path.join(runPath, WORKER_STREAM_DIR_NAME)]) {
      let workerFiles: string[];
      try {
        workerFiles = await fs.readdir(dir);
      } catch {
        continue;
      }
      for (const file of workerFiles) {
        if (!file.endsWith(".jsonl")) continue;
        const filePath = path.join(dir, file);
        let fileStat;
        try {
          fileStat = await fs.stat(filePath);
        } catch {
          continue;
        }
        if (!fileStat.isFile()) continue;
        if (now - fileStat.mtimeMs < minAgeMs) continue;
        candidates.push({
          runId: entry,
          workerId: file.slice(0, -".jsonl".length),
          filePath,
        });
      }
    }
  }

  if (candidates.length === 0) {
    return { compacted: [] };
  }

  const workerIds = candidates.map((c) => c.workerId);
  const rows: Array<{ id: string; status: string }> = workerIds.length > 0
    ? await db.select({ id: workers.id, status: workers.status })
        .from(workers)
        .where(inArray(workers.id, workerIds))
    : [];
  const statusByWorker = new Map(rows.map((r) => [r.id, (r.status ?? "").toLowerCase()]));

  const compacted: Array<{ runId: string; workerId: string }> = [];
  for (const candidate of candidates) {
    const status = (statusByWorker.get(candidate.workerId) ?? "").split(":")[0]?.trim() ?? "";
    if (!TERMINAL_WORKER_STATUSES.has(status)) continue;
    try {
      const ok = await compactWorkerOutputFile(candidate.runId, candidate.workerId);
      if (ok) compacted.push({ runId: candidate.runId, workerId: candidate.workerId });
    } catch (error) {
      console.warn(
        `Failed to compact worker output ${candidate.runId}/${candidate.workerId}:`,
        error,
      );
    }
  }
  return { compacted };
}

export async function deleteWorkerOutputFile(runId: string, workerId: string) {
  await runOnChain(runId, workerId, async () => {
    await withWorkerFileLock(runId, workerId, async (paths) => {
      const legacyPaths = legacyWorkerStreamPaths(runId, workerId);
      for (const target of [
        paths.filePath,
        paths.compressedFilePath,
        legacyPaths.filePath,
        legacyPaths.compressedFilePath,
      ]) {
        try {
          await fs.unlink(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
          }
        }
      }
      clearChainCaches(runId, workerId);
    });
  });
}

export function workerOutputFilePathFor(runId: string, workerId: string) {
  return legacyWorkerFilePath(runId, workerId);
}

/**
 * The path a worker's transcript actually lives at. Once a run has an
 * `artifact_streams` row the stream can be located under the run's project
 * path rather than the legacy run-data directory, so `workerOutputFilePathFor`
 * only tells the truth for runs that never got a row.
 */
export async function resolveWorkerOutputFilePaths(runId: string, workerId: string) {
  const paths = await workerStreamPaths(runId, workerId, "read");
  return { filePath: paths.filePath, compressedFilePath: paths.compressedFilePath };
}

/** @internal — vitest only */
export function __resetOutputStoreCachesForTests() {
  writeChainByKey.clear();
  nextSeqByKey.clear();
  seenIdsByKey.clear();
  fingerprintsByKey.clear();
  fileStateByKey.clear();
  readLatestSeqByKey.clear();
  readEntriesByKey.clear();
  workerStreamPathsCache.clear();
  ensuredForWriteByKey.clear();
  pendingIndexRebuildByKey.clear();
  planProjectionCacheByKey.clear();
  planBoundaryScanCount = 0;
  chainCacheDiskRefreshesForTests = 0;
}

/** @internal — vitest only */
export async function __drainWorkerIndexRebuildsForTests() {
  await Promise.all(pendingIndexRebuildByKey.values());
}

/** @internal — vitest only */
export function __getPlanBoundaryScanCountForTests() {
  return planBoundaryScanCount;
}

/** @internal — vitest only */
export function __getOutputStoreCacheStatsForTests() {
  return {
    workerCacheCount: nextSeqByKey.size,
    diskRefreshCount: chainCacheDiskRefreshesForTests,
    readEntriesCacheCount: readEntriesByKey.size,
    seenIdsCacheCount: seenIdsByKey.size,
    fingerprintsCacheCount: fingerprintsByKey.size,
  };
}
