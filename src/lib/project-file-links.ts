import { isImagePath, isVideoPath } from "./file-media";
import { buildProjectFileUrl } from "@/runtime-api/project-file-urls";

export type ProjectFileReference = {
  root: string;
  relativePath: string;
  line?: number;
  column?: number;
};

export function buildProjectFileFullPath({ root, relativePath }: Pick<ProjectFileReference, "root" | "relativePath">) {
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const trimmedRoot = root.replace(/[\\/]+$/, "");
  const trimmedRelativePath = relativePath
    .replace(/^[\\/]+/, "")
    .replace(separator === "\\" ? /\//g : /\\/g, separator);

  return `${trimmedRoot || separator}${trimmedRoot ? separator : ""}${trimmedRelativePath}`;
}

const LOCALHOST_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function decodePathSegments(value: string) {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (encoded) => {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  });
}

function normalizePath(value: string) {
  return decodePathSegments(value)
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

function trimReference(value: string) {
  return value.trim().replace(/[)\].,;]+$/, "");
}

function extractCandidatePath(value: string): string | null {
  const trimmed = trimReference(value);
  if (!trimmed) {
    return null;
  }

  try {
    const url = new URL(trimmed);
    if (url.protocol === "file:" && (!url.hostname || LOCALHOST_NAMES.has(url.hostname))) return url.pathname;
    if (!["http:", "https:"].includes(url.protocol) || !LOCALHOST_NAMES.has(url.hostname)) {
      return null;
    }
    return url.pathname;
  } catch {
    return trimmed;
  }
}

function stripLineColumn(value: string) {
  const match = value.match(/^(.*?):(\d+)(?::(\d+))?$/);
  if (!match) {
    return { pathPart: value };
  }

  return {
    pathPart: match[1],
    line: Number(match[2]),
    column: match[3] ? Number(match[3]) : undefined,
  };
}

const MARKDOWN_EXTENSION = /\.(md|mdx|markdown)$/i;

function isSafeRelativeProjectPath(value: string, source: "text" | "link") {
  if (
    !value
    || /^[/#?]/.test(value)
    || /^[a-z][a-z0-9+.-]*:/i.test(value)
    || value.includes("\0")
    || /[\r\n]/.test(value)
    || (source === "text" && /\s/.test(value))
  ) {
    return false;
  }

  const normalized = value.replace(/^\.\//, "");
  return Boolean(
    normalized
    && (
      normalized.includes("/")
      || /\.html?$/i.test(normalized)
      || isImagePath(normalized)
      || isVideoPath(normalized)
      || (source === "link" && MARKDOWN_EXTENSION.test(normalized))
    )
    && !normalized.startsWith("../")
    && normalized !== ".."
    && !normalized.includes("/../")
    && !normalized.endsWith("/..")
  );
}

export function parseProjectFileReference(
  value: string,
  projectRoot: string | null | undefined,
  source: "text" | "link" = "text",
): ProjectFileReference | null {
  const root = normalizePath(projectRoot ?? "");
  if (!root) {
    return null;
  }

  const candidate = extractCandidatePath(value);
  if (!candidate) {
    return null;
  }

  const { pathPart, line, column } = stripLineColumn(normalizePath(candidate));
  if (isSafeRelativeProjectPath(pathPart, source)) {
    return {
      root,
      relativePath: pathPart.replace(/^\.\//, ""),
      ...(line ? { line } : {}),
      ...(column ? { column } : {}),
    };
  }

  if (pathPart !== root && !pathPart.startsWith(`${root}/`)) {
    return null;
  }

  const relativePath = pathPart.slice(root.length).replace(/^\/+/, "");
  if (!relativePath || relativePath.includes("\0") || relativePath.split("/").includes("..")) {
    return null;
  }

  return {
    root,
    relativePath,
    ...(line ? { line } : {}),
    ...(column ? { column } : {}),
  };
}

/** Agents may save screenshots and Markdown documents outside the project. The runner enforces its allowed roots. */
export function parseAbsoluteFileLink(href: string, isImage: boolean): ProjectFileReference | null {
  if (!href.startsWith("/") || /[?#]/.test(href)) return null;
  const path = decodePathSegments(href);
  if (path.includes("//") || path.includes("\\") || path.includes("\0")) return null;
  if (path.split("/").includes("..") || /[\r\n]/.test(path)) return null;
  const supported = isImage ? isImagePath(path) : MARKDOWN_EXTENSION.test(path);
  if (!supported) return null;
  const separator = path.lastIndexOf("/");
  return { root: path.slice(0, separator) || "/", relativePath: path.slice(separator + 1) };
}

export function isHtmlProjectFile(reference: Pick<ProjectFileReference, "relativePath">) {
  return /\.html?$/i.test(reference.relativePath);
}

export function buildProjectHtmlBrowserUrl(reference: ProjectFileReference, origin: string) {
  return buildProjectFileUrl(origin, { root: reference.root, file: reference.relativePath, browser: "1" });
}

export function buildProjectVideoBrowserUrl(reference: ProjectFileReference, origin: string, download = false) {
  return buildProjectFileUrl(origin, { root: reference.root, file: reference.relativePath, video: "1", ...(download ? { download: "1" } : {}) });
}
