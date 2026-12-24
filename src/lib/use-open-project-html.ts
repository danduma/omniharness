import { useCallback } from "react";
import { useOptionalRunnerRegistryContext } from "@/interface/runners/RunnerRegistryProvider";
import { useRuntimeAPIs } from "@/runtime-api/provider";
import {
  buildProjectHtmlBrowserUrl,
  buildProjectVideoBrowserUrl,
  isHtmlProjectFile,
  type ProjectFileReference,
} from "./project-file-links";

import { isVideoPath } from "./file-media";

export function useActiveRunnerOrigin() {
  const context = useOptionalRunnerRegistryContext();
  return useCallback(() => {
    const snapshot = context?.profileStore.getSnapshot();
    const profile = snapshot?.profiles.find((item) => item.id === snapshot.activeRunnerId);
    return profile?.baseUrl ?? window.location.origin;
  }, [context]);
}

export function useProjectFileBrowserUrl() {
  const getOrigin = useActiveRunnerOrigin();
  return useCallback((reference: ProjectFileReference, download = false) => {
    const origin = getOrigin();
    return isVideoPath(reference.relativePath)
      ? buildProjectVideoBrowserUrl(reference, origin, download)
      : buildProjectHtmlBrowserUrl(reference, origin);
  }, [getOrigin]);
}

/**
 * Absolute URL of an HTML page inside a site preview, which serves the page's
 * whole site folder so its stylesheets, scripts and images load. Falls back to
 * the single-file URL when the runner predates site previews.
 */
export function useProjectSitePreviewUrl() {
  const getUrl = useProjectFileBrowserUrl();
  const getOrigin = useActiveRunnerOrigin();
  const runtimeApis = useRuntimeAPIs();
  return useCallback(async (reference: ProjectFileReference) => {
    try {
      const { path } = await runtimeApis.files.sitePreview({ root: reference.root, file: reference.relativePath });
      return new URL(path, getOrigin()).toString();
    } catch {
      return getUrl(reference);
    }
  }, [getOrigin, getUrl, runtimeApis]);
}

export function useOpenProjectHtml() {
  const getUrl = useProjectFileBrowserUrl();
  const getSitePreviewUrl = useProjectSitePreviewUrl();
  const runtimeApis = useRuntimeAPIs();
  return useCallback((reference: ProjectFileReference, download = false) => {
    const native = runtimeApis.native;
    const open = (url: string) => {
      if (native) {
        void native.openExternal({ url });
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    };
    if (download || !isHtmlProjectFile(reference)) {
      open(getUrl(reference, download));
      return;
    }
    // Browsers only allow a popup during the click itself, so open the tab now
    // and point it at the preview once the runner has issued one.
    const pending = native ? null : window.open("about:blank", "_blank");
    if (pending) pending.opener = null;
    void getSitePreviewUrl(reference).then((url) => {
      if (pending && !pending.closed) {
        pending.location.href = url;
      } else if (!pending) {
        open(url);
      }
    });
  }, [getSitePreviewUrl, getUrl, runtimeApis]);
}
