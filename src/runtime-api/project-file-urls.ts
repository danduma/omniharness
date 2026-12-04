import { buildRuntimeQuery } from "@/runtime-api/request";

/** Absolute URL of the project-file endpoint on a runner, for links the browser opens directly. */
export function buildProjectFileUrl(
  origin: string,
  params: Record<string, string | null | undefined>,
) {
  return new URL(`/api/fs/files${buildRuntimeQuery(params)}`, origin).toString();
}
