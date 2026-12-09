import { randomBytes } from "crypto";
import fs from "fs";
import path from "path";
import { isPathInside, ProjectFileAccessError, resolveProjectFilePath } from "@/server/fs/files";

/**
 * Static site previews.
 *
 * A single HTML file served on its own loses every relative stylesheet, script
 * and image next to it. A preview instead serves a whole site folder under
 * `/api/preview/<token>/…`, so relative URLs resolve the way they do on the
 * deployed site. The unguessable token is the capability: a new browser tab or
 * an iframe can load the page and its assets without a bearer header, which a
 * remote runner opened in a separate tab could not otherwise supply.
 *
 * Tokens live in memory; a runner restart expires every preview.
 */

export const SITE_PREVIEW_PATH_PREFIX = "/api/preview/";
const SITE_PREVIEW_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const SITE_PREVIEW_MAX_ENTRIES = 200;
const SITE_PREVIEW_MAX_FILE_BYTES = 64 * 1024 * 1024;
/** Folder names that conventionally hold a deployable site; the nearest one above the page becomes the web root. */
const SITE_ROOT_DIRECTORY_NAMES = new Set(["dist", "build", "out", "public", "_site", "www", "site", "static"]);

type SitePreviewEntry = {
  token: string;
  siteRoot: string;
  lastUsedAt: number;
};

const entriesByToken = new Map<string, SitePreviewEntry>();

function now() {
  return Date.now();
}

function pruneExpired(at: number) {
  for (const [token, entry] of entriesByToken) {
    if (at - entry.lastUsedAt > SITE_PREVIEW_IDLE_TTL_MS) entriesByToken.delete(token);
  }
  while (entriesByToken.size > SITE_PREVIEW_MAX_ENTRIES) {
    let oldest: SitePreviewEntry | null = null;
    for (const entry of entriesByToken.values()) {
      if (!oldest || entry.lastUsedAt < oldest.lastUsedAt) oldest = entry;
    }
    if (!oldest) break;
    entriesByToken.delete(oldest.token);
  }
}

/** Nearest ancestor of the page (inside the project) named like a site folder, else the project root. */
export function findSiteRoot(projectRoot: string, canonicalFile: string) {
  const realRoot = fs.realpathSync(projectRoot);
  let directory = path.dirname(canonicalFile);
  while (isPathInside(realRoot, directory) && directory !== realRoot) {
    if (SITE_ROOT_DIRECTORY_NAMES.has(path.basename(directory).toLowerCase())) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return realRoot;
}

export type SitePreview = {
  token: string;
  siteRoot: string;
  /** Root-relative URL of the requested page on the runner, e.g. `/api/preview/<token>/challenge/index.html`. */
  path: string;
};

export function createSitePreview(projectRoot: string, file: string): SitePreview {
  if (!/\.html?$/i.test(file)) {
    throw new ProjectFileAccessError(400, "filesystem.invalid_file_request", "Site preview requires an HTML file.");
  }
  const { canonicalPath } = resolveProjectFilePath(projectRoot, file);
  if (!fs.statSync(canonicalPath).isFile()) {
    throw new ProjectFileAccessError(400, "filesystem.invalid_file_request", "Project path is not a file.");
  }
  const siteRoot = findSiteRoot(projectRoot, canonicalPath);
  const at = now();
  pruneExpired(at);
  let entry = [...entriesByToken.values()].find((candidate) => candidate.siteRoot === siteRoot) ?? null;
  if (entry) {
    entry.lastUsedAt = at;
  } else {
    entry = { token: randomBytes(24).toString("base64url"), siteRoot, lastUsedAt: at };
    entriesByToken.set(entry.token, entry);
  }
  const pagePath = path.relative(siteRoot, canonicalPath).split(path.sep).map(encodeURIComponent).join("/");
  return { token: entry.token, siteRoot, path: `${SITE_PREVIEW_PATH_PREFIX}${entry.token}/${pagePath}` };
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
};

export function sitePreviewContentType(filePath: string) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Root-relative URLs (`/challenge/how/`) point at the runner's root, not the
 * site's. Rewrite the static ones in HTML attributes and CSS `url()` so they
 * stay inside the preview; URLs built at runtime by scripts are left alone.
 */
export function rewriteRootRelativeUrls(text: string, kind: "html" | "css", prefix: string) {
  const css = (value: string) => value.replace(
    /url\(\s*(["']?)\/(?!\/)/gi,
    (_match, quote: string) => `url(${quote}${prefix}`,
  );
  if (kind === "css") return css(text);
  return css(text.replace(
    /(\s(?:href|src|action|poster|data)\s*=\s*)(["'])\/(?!\/)/gi,
    (_match, attribute: string, quote: string) => `${attribute}${quote}${prefix}`,
  ));
}

function previewHeaders(contentType: string) {
  const headers: Record<string, string> = {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // The page runs in an opaque (sandboxed) origin, so module scripts and
    // fetches back to its own assets are cross-origin requests.
    "access-control-allow-origin": "*",
  };
  if (contentType.startsWith("text/html")) {
    // No allow-same-origin: agent-written scripts must not reach OmniHarness
    // APIs or cookies on this origin.
    headers["content-security-policy"] = "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
  }
  return headers;
}

/** Relative Location, so the redirect survives a tunnel or proxy that rewrites the host. */
function redirectResponse(location: string) {
  return new Response(null, { status: 308, headers: { location, "cache-control": "no-store" } });
}

function textResponse(status: number, message: string) {
  return new Response(message, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

export type SitePreviewOutcome =
  | { kind: "served"; response: Response }
  | { kind: "expired"; response: Response }
  | { kind: "not_found"; response: Response };

/** Serve one request under `/api/preview/<token>/…`. */
export function serveSitePreviewRequest(request: Request): SitePreviewOutcome {
  const url = new URL(request.url);
  const rest = url.pathname.slice(SITE_PREVIEW_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const entry = entriesByToken.get(token);
  const at = now();
  if (!entry || at - entry.lastUsedAt > SITE_PREVIEW_IDLE_TTL_MS) {
    if (entry) entriesByToken.delete(token);
    return {
      kind: "expired",
      response: textResponse(404, "This preview has expired. Open the page again from OmniHarness."),
    };
  }
  entry.lastUsedAt = at;
  const prefix = `${SITE_PREVIEW_PATH_PREFIX}${token}/`;
  if (slash === -1) {
    return { kind: "served", response: redirectResponse(`${prefix}${url.search}`) };
  }

  const notFound = (): SitePreviewOutcome => ({ kind: "not_found", response: textResponse(404, "Not found.") });
  let segments: string[];
  try {
    segments = rest.slice(slash + 1).split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    return notFound();
  }
  // Hidden files and folders (.env, .git) stay private even inside the site root.
  if (segments.some((segment) => segment.startsWith(".") || segment.includes("\0") || segment.includes("/") || segment.includes("\\"))) {
    return notFound();
  }

  let target: string;
  try {
    target = resolveProjectFilePath(entry.siteRoot, segments.join("/")).canonicalPath;
  } catch {
    return notFound();
  }
  let stat = fs.statSync(target);
  if (stat.isDirectory()) {
    if (!url.pathname.endsWith("/")) {
      return { kind: "served", response: redirectResponse(`${url.pathname}/${url.search}`) };
    }
    const index = ["index.html", "index.htm"].map((name) => path.join(target, name)).find((candidate) => fs.existsSync(candidate));
    if (!index) return notFound();
    try {
      target = resolveProjectFilePath(entry.siteRoot, path.relative(entry.siteRoot, index)).canonicalPath;
    } catch {
      return notFound();
    }
    stat = fs.statSync(target);
  }
  if (!stat.isFile()) return notFound();
  if (stat.size > SITE_PREVIEW_MAX_FILE_BYTES) return { kind: "not_found", response: textResponse(413, "File is too large to preview.") };

  const contentType = sitePreviewContentType(target);
  const headers = previewHeaders(contentType);
  if (request.method === "HEAD") return { kind: "served", response: new Response(null, { headers }) };
  const bytes = fs.readFileSync(target);
  const rewriteKind = contentType.startsWith("text/html") ? "html" : contentType.startsWith("text/css") ? "css" : null;
  const body = rewriteKind
    ? rewriteRootRelativeUrls(bytes.toString("utf8"), rewriteKind, prefix)
    : new Uint8Array(bytes);
  return { kind: "served", response: new Response(body, { headers }) };
}

/** Test-only: forget every preview token. */
export function resetSitePreviewsForTests() {
  entriesByToken.clear();
}
