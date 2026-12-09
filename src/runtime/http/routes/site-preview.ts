import { requireApiSession } from "@/server/auth/guards";
import { emitNamedEvent } from "@/server/events/named-events";
import { ProjectFileAccessError } from "@/server/fs/files";
import { createSitePreview, serveSitePreviewRequest } from "@/server/fs/site-preview";
import type { OmniHttpHandler } from "@/runtime/http/registry";
import { projectFileError, projectFileErrorResponse, resolveAllowedProjectRoot } from "./filesystem";

/** POST /api/fs/site-preview { root, file } → { path } of the page inside a token-scoped site preview. */
export const handleCreateSitePreviewRequest: OmniHttpHandler = async (request) => {
  const auth = await requireApiSession(request, {
    source: "Filesystem",
    action: "Preview site",
  });
  if (auth.response) return auth.response;

  let root: string | null = null;
  let file: string | null = null;
  try {
    const body: unknown = await request.json();
    if (body && typeof body === "object") {
      if ("root" in body && typeof body.root === "string") root = body.root;
      if ("file" in body && typeof body.file === "string") file = body.file;
    }
    if (!root || !file) {
      throw new ProjectFileAccessError(400, "filesystem.invalid_file_request", "A project root and file path are required.");
    }
    const projectRoot = resolveAllowedProjectRoot(root);
    const preview = createSitePreview(projectRoot, file);
    emitNamedEvent({ kind: "filesystem.site_preview_created", root: projectRoot, path: file, siteRoot: preview.siteRoot });
    return Response.json({ path: preview.path }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const failure = projectFileError(error);
    emitNamedEvent({ kind: "filesystem.site_preview_failed", root, path: file, reason: failure.code });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "filesystem.site_preview_failed",
      message: failure.message,
      surface: "log",
      path: file ?? root ?? undefined,
    });
    return projectFileErrorResponse(failure);
  }
};

/** GET /api/preview/<token>/<path…>: public, the token is the capability. */
export const handleSitePreviewRequest: OmniHttpHandler = (request) => {
  const outcome = serveSitePreviewRequest(request);
  if (outcome.kind === "expired") emitNamedEvent({ kind: "filesystem.site_preview_expired" });
  return outcome.response;
};
