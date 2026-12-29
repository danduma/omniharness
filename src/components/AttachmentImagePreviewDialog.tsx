"use client";

import { useCallback, useRef, type KeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import { attachmentImagePreviewManager } from "@/components/component-state-managers";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { formatBytes } from "@/lib/chat-attachments";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { t, useI18nSnapshot } from "@/lib/i18n";

const arrowButton = "absolute top-1/2 z-10 hidden h-12 w-12 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white shadow-lg shadow-black/25 backdrop-blur-md transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 disabled:opacity-35 sm:inline-flex";

export function AttachmentImagePreviewDialog() {
  useI18nSnapshot();
  const { images, index } = useManagerSnapshot(attachmentImagePreviewManager);
  const preview = images[index];
  const stripRef = useRef<HTMLDivElement | null>(null);
  // Opens on the tapped image; from then on the strip's position decides which one is current.
  const mountStrip = useCallback((strip: HTMLDivElement | null) => {
    stripRef.current = strip;
    if (strip) strip.scrollLeft = attachmentImagePreviewManager.getSnapshot().index * strip.clientWidth;
  }, []);
  const goTo = (next: number) => {
    const strip = stripRef.current;
    if (!strip || next < 0 || next >= images.length) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    strip.scrollTo({ left: next * strip.clientWidth, behavior: reduceMotion ? "auto" : "smooth" });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (images.length < 2 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    goTo(index + (event.key === "ArrowRight" ? 1 : -1));
  };

  return (
    <Dialog
      open={Boolean(preview)}
      onOpenChange={(open) => {
        if (!open) {
          attachmentImagePreviewManager.close();
        }
      }}
    >
      <DialogContent
        showCloseButton={false}
        onKeyDown={handleKeyDown}
        className="left-0 top-0 h-dvh w-screen max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none border-0 bg-[oklch(0.13_0.006_250)] p-0 text-[oklch(0.95_0.006_250)] ring-0 sm:max-w-none"
      >
        {preview ? (
          <>
            <DialogTitle className="sr-only">{preview.name}</DialogTitle>
            <div className="absolute right-[calc(1rem+env(safe-area-inset-right,0px))] top-[calc(1rem+env(safe-area-inset-top,0px))] z-10 flex items-center gap-3 sm:right-[calc(1.5rem+env(safe-area-inset-right,0px))] sm:top-[calc(1.5rem+env(safe-area-inset-top,0px))]">
              <a
                href={preview.url}
                download={preview.name}
                aria-label={`Download ${preview.name}`}
                title={`Download ${preview.name}`}
                className="inline-flex h-12 w-12 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white shadow-lg shadow-black/25 backdrop-blur-md transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                <Download className="h-6 w-6" />
              </a>
              <button
                type="button"
                aria-label={t("attachment.preview.closeAria")}
                title="Close"
                onClick={attachmentImagePreviewManager.close}
                className="inline-flex h-12 w-12 items-center justify-center rounded-full border border-white/20 bg-white/15 text-white shadow-lg shadow-black/25 backdrop-blur-md transition-colors hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70"
              >
                <X className="h-7 w-7" />
              </button>
            </div>
            <div
              ref={mountStrip}
              data-image-viewer-strip="true"
              onScroll={(event) => {
                const { scrollLeft, clientWidth } = event.currentTarget;
                if (clientWidth > 0) {
                  attachmentImagePreviewManager.select(Math.min(images.length - 1, Math.max(0, Math.round(scrollLeft / clientWidth))));
                }
              }}
              className="flex h-full w-full min-w-0 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain [scrollbar-width:none]"
            >
              {images.map((image) => (
                <div key={image.url} className="relative h-full w-full shrink-0 snap-center snap-always">
                  <img
                    src={image.url}
                    alt={image.name}
                    className="absolute inset-0 h-full w-full object-contain p-4 pt-20 sm:p-8 sm:pt-24"
                  />
                </div>
              ))}
            </div>
            {images.length > 1 ? (
              <>
                <div
                  aria-live="polite"
                  className="absolute left-[calc(1rem+env(safe-area-inset-left,0px))] top-[calc(1rem+env(safe-area-inset-top,0px))] z-10 inline-flex h-12 items-center rounded-full border border-white/20 bg-white/15 px-4 text-sm font-medium tabular-nums text-white shadow-lg shadow-black/25 backdrop-blur-md sm:left-[calc(1.5rem+env(safe-area-inset-left,0px))] sm:top-[calc(1.5rem+env(safe-area-inset-top,0px))]"
                >
                  {t("terminal.images.position", { number: index + 1, count: images.length })}
                </div>
                <button type="button" onClick={() => goTo(index - 1)} disabled={index === 0} aria-label={t("terminal.images.previous")} title={t("terminal.images.previous")} className={`${arrowButton} left-6`}>
                  <ChevronLeft className="h-6 w-6" />
                </button>
                <button type="button" onClick={() => goTo(index + 1)} disabled={index === images.length - 1} aria-label={t("terminal.images.next")} title={t("terminal.images.next")} className={`${arrowButton} right-6`}>
                  <ChevronRight className="h-6 w-6" />
                </button>
              </>
            ) : null}
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 to-transparent px-5 pb-5 pt-16 text-sm text-white/90 sm:px-8 sm:pb-7">
              <div className="max-w-[min(52rem,calc(100vw-2.5rem))] truncate font-medium">{preview.name}</div>
              <div className="mt-1 text-xs text-white/60">{formatBytes(preview.size)}</div>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
