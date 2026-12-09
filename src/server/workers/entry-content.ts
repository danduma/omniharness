import path from "node:path";
import { constants, promises as fs } from "node:fs";
import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { workers } from "@/server/db/schema";
import { readFromRuntimeOutputArchive, readWorkerOutputEntries } from "@/server/workers/output-store";
import { inlineImageContentData, workerImageContent } from "@/shared/worker-entries";

const MAX_WORKER_CONTENT_BYTES = 25 * 1024 * 1024;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export class WorkerEntryContentError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "WorkerEntryContentError";
  }
}

function findLatestEntryById<T extends { id?: string }>(entries: T[], entryId: string): T | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.id === entryId) {
      return entries[index] ?? null;
    }
  }
  return null;
}

function decodeCompleteBase64(data: string): Buffer | null {
  if (/\[(?:truncated|\d+ characters omitted)/i.test(data)) {
    return null;
  }
  const normalized = data.replace(/\s+/g, "");
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    return null;
  }
  const body = Buffer.from(normalized, "base64");
  return body.length > 0 ? body : null;
}

function decodeInlineImage(entryType: string | undefined, raw: unknown): Buffer | null {
  const data = inlineImageContentData(entryType, raw);
  return data === null ? null : decodeCompleteBase64(data);
}

/**
 * The same entry as recorded in the agent runtime's output archive.
 *
 * The archive is a separate, looser-bounded copy of every bridge record. It is
 * rotated and pruned, so it is a best-effort fallback only — never the
 * authority. Returns null when the archive is gone or never held the payload.
 */
async function decodeArchivedImage(workerId: string, entryId: string): Promise<Buffer | null> {
  const archived = findLatestEntryById(await readFromRuntimeOutputArchive(workerId), entryId);
  return archived ? decodeInlineImage(archived.type, archived.raw) : null;
}

async function readCodexGeneratedImage(cwd: string, uri: string): Promise<Buffer> {
  const generatedImagesRoot = path.join(
    cwd,
    ".omniharness",
    "cli-home",
    "codex",
    "home",
    "generated_images",
  );
  const [canonicalRoot, canonicalTarget] = await Promise.all([
    fs.realpath(generatedImagesRoot),
    fs.realpath(uri),
  ]);
  const relative = path.relative(canonicalRoot, canonicalTarget);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new WorkerEntryContentError("Generated image path is outside the worker content root.", 403);
  }
  return readLocalImage(canonicalTarget, canonicalRoot);
}

async function readLocalImage(canonicalTarget: string, canonicalRoot?: string): Promise<Buffer> {
  const handle = await fs.open(canonicalTarget, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new WorkerEntryContentError("Generated image is not a regular file.", 404);
    }
    if (info.size > MAX_WORKER_CONTENT_BYTES) {
      throw new WorkerEntryContentError("Generated image exceeds the supported size limit.", 413);
    }

    // Re-resolve after opening, then prove the checked pathname still names
    // the exact inode held by the descriptor. This closes the check/read race:
    // later path replacement cannot redirect reads from the already-open fd.
    const canonicalAfterOpen = await fs.realpath(canonicalTarget);
    const relativeAfterOpen = canonicalRoot ? path.relative(canonicalRoot, canonicalAfterOpen) : null;
    if (relativeAfterOpen !== null && (
      !relativeAfterOpen
      || relativeAfterOpen === ".."
      || relativeAfterOpen.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeAfterOpen)
    )) {
      throw new WorkerEntryContentError("Generated image path changed outside the worker content root.", 403);
    }
    const pathInfo = await fs.stat(canonicalAfterOpen);
    if (pathInfo.dev !== info.dev || pathInfo.ino !== info.ino) {
      throw new WorkerEntryContentError("Generated image changed while it was being opened.", 409);
    }
    const body = await handle.readFile();
    if (body.length > MAX_WORKER_CONTENT_BYTES) {
      throw new WorkerEntryContentError("Image exceeds the supported size limit.", 413);
    }
    return body;
  } finally {
    await handle.close();
  }
}

function matchesImageSignature(body: Buffer, mimeType: string) {
  switch (mimeType) {
    case "image/png": return body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    case "image/jpeg": return body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff;
    case "image/gif": return ["GIF87a", "GIF89a"].includes(body.subarray(0, 6).toString("ascii"));
    case "image/webp": return body.subarray(0, 4).toString("ascii") === "RIFF" && body.subarray(8, 12).toString("ascii") === "WEBP";
    default: return false;
  }
}

export async function readWorkerEntryContent(workerId: string, entryId: string) {
  const worker = await db.select({
    id: workers.id,
    runId: workers.runId,
    type: workers.type,
    cwd: workers.cwd,
  }).from(workers).where(eq(workers.id, workerId)).get();
  if (!worker) {
    throw new WorkerEntryContentError("Worker not found.", 404);
  }

  const entries = await readWorkerOutputEntries(worker.runId, worker.id);
  const entry = findLatestEntryById(entries, entryId);
  const content = workerImageContent(entry?.raw);
  if (!entry || !content) {
    throw new WorkerEntryContentError("Generated image entry not found.", 404);
  }

  const mimeType = content.mimeType;
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new WorkerEntryContentError("Generated image type is not supported.", 415);
  }

  const inlineBody = content.type === "image" ? (decodeInlineImage(entry.type, entry.raw)
    // Streams written before image payloads were exempted from raw-string
    // compaction hold only a truncated prefix of the base64. The runtime
    // archive bounds the same record far more loosely, so it can still answer
    // for those older transcripts.
    ?? await decodeArchivedImage(workerId, entryId)) : null;
  if (inlineBody) {
    if (inlineBody.length > MAX_WORKER_CONTENT_BYTES) {
      throw new WorkerEntryContentError("Generated image exceeds the supported size limit.", 413);
    }
    return { body: inlineBody, mimeType };
  }

  if (worker.type !== "codex" || typeof content.uri !== "string" || !path.isAbsolute(content.uri)) {
    throw new WorkerEntryContentError("Generated image data is unavailable.", 404);
  }

  try {
    if (content.type === "resource_link") {
      // The persisted entry authorizes this exact local resource; callers can
      // only select an entry id, never supply a filesystem path. Screenshots
      // commonly live in /tmp, outside Codex's generated_images directory.
      const body = await readLocalImage(await fs.realpath(content.uri));
      if (!matchesImageSignature(body, mimeType)) {
        throw new WorkerEntryContentError("Linked content is not a supported image.", 415);
      }
      return { body, mimeType };
    }
    return {
      body: await readCodexGeneratedImage(worker.cwd, content.uri),
      mimeType,
    };
  } catch (error) {
    if (error instanceof WorkerEntryContentError) {
      throw error;
    }
    const code = (error as NodeJS.ErrnoException).code;
    throw new WorkerEntryContentError(
      code === "ENOENT" ? "Generated image file no longer exists." : `Generated image could not be read: ${error instanceof Error ? error.message : String(error)}`,
      code === "ENOENT" ? 404 : 500,
    );
  }
}
