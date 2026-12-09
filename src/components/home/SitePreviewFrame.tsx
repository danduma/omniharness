"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, LoaderCircle, Monitor, RefreshCw, Smartphone, Tablet } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  fileViewerPanelManager,
  SITE_PREVIEW_WIDTH_PX,
  type SitePreviewWidth,
} from "@/components/component-state-managers";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSelector } from "@/lib/use-manager-snapshot";
import { useOpenProjectHtml, useProjectSitePreviewUrl } from "@/lib/use-open-project-html";
import { cn } from "@/lib/utils";

const WIDTH_OPTIONS: Array<{ width: SitePreviewWidth; icon: typeof Monitor; labelKey: string }> = [
  { width: "fill", icon: Monitor, labelKey: "fileViewer.sitePreview.fill" },
  { width: "tablet", icon: Tablet, labelKey: "fileViewer.sitePreview.tablet" },
  { width: "phone", icon: Smartphone, labelKey: "fileViewer.sitePreview.phone" },
];

/** An HTML page rendered live in the side panel, with its whole site folder served alongside it. */
export function SitePreviewFrame({
  runnerId,
  root,
  relativePath,
  documentKey,
}: {
  runnerId: string;
  root: string;
  relativePath: string;
  documentKey: string;
}) {
  useI18nSnapshot();
  const getSitePreviewUrl = useProjectSitePreviewUrl();
  const openInBrowser = useOpenProjectHtml();
  const width = useManagerSelector(fileViewerPanelManager, (state) => state.sitePreviewWidth);
  const reloadNonce = useManagerSelector(fileViewerPanelManager, (state) => state.sitePreviewReloadByKey[documentKey] ?? 0);
  const reference = { root, relativePath };
  const urlQuery = useQuery({
    queryKey: ["site-preview-url", runnerId, root, relativePath],
    queryFn: () => getSitePreviewUrl(reference),
    staleTime: Infinity,
    retry: false,
  });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b px-2 py-1" role="toolbar" aria-label={t("fileViewer.sitePreview.widthLabel")}>
        {WIDTH_OPTIONS.map(({ width: option, icon: Icon, labelKey }) => (
          <Button
            key={option}
            size="icon"
            variant={width === option ? "secondary" : "ghost"}
            className="h-7 w-7"
            aria-pressed={width === option}
            aria-label={t(labelKey)}
            title={t(labelKey)}
            onClick={() => fileViewerPanelManager.setSitePreviewWidth(option)}
          >
            <Icon className="h-4 w-4" />
          </Button>
        ))}
        <Button
          size="icon"
          variant="ghost"
          className="ml-auto h-7 w-7"
          aria-label={t("fileViewer.sitePreview.reload")}
          title={t("fileViewer.sitePreview.reload")}
          onClick={() => fileViewerPanelManager.reloadSitePreview(documentKey)}
        >
          <RefreshCw className="h-4 w-4" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="h-7 w-7"
          aria-label={t("projectFile.menu.openInBrowser")}
          title={t("projectFile.menu.openInBrowser")}
          onClick={() => openInBrowser(reference)}
        >
          <ExternalLink className="h-4 w-4" />
        </Button>
      </div>
      {urlQuery.data ? (
        <div className={cn("min-h-0 flex-1 overflow-auto bg-muted/30 [scrollbar-width:thin]", width !== "fill" && "p-2")}>
          <iframe
            key={reloadNonce}
            src={urlQuery.data}
            title={t("fileViewer.sitePreview.frameTitle", { path: relativePath })}
            sandbox="allow-scripts allow-forms allow-popups allow-modals"
            referrerPolicy="no-referrer"
            className={cn("block h-full border-0 bg-white", width === "fill" ? "w-full" : "mx-auto shadow-sm")}
            style={width === "fill" ? undefined : { width: SITE_PREVIEW_WIDTH_PX[width], minWidth: SITE_PREVIEW_WIDTH_PX[width] }}
          />
        </div>
      ) : urlQuery.isError ? (
        <div role="alert" className="m-3 flex items-center gap-2 text-sm text-destructive">
          <AlertTriangle className="h-4 w-4" />
          {t("fileViewer.sitePreview.failed")}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
          <LoaderCircle className="mr-2 h-4 w-4 animate-spin" />
          {t("fileViewer.loading")}
        </div>
      )}
    </div>
  );
}
