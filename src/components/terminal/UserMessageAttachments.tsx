"use client";

import { attachmentImagePreviewManager } from "@/components/component-state-managers";
import { useAttachmentUrls } from "@/interface/attachments/AttachmentUrlManager";
import { formatBytes, type ChatAttachment } from "@/lib/chat-attachments";
import { t, useI18nSnapshot } from "@/lib/i18n";

/** Several images side by side, to swipe through instead of scrolling past. */
function ImageStrip({ images }: { images: Array<{ id: string; url: string; name: string; size: number }> }) {
  useI18nSnapshot();
  const loaded = images.filter((image) => image.url);
  return (
    <div
      data-image-strip="true"
      // The padding leaves room for the focus ring, which this box would clip.
      className="-mx-1 flex snap-x scroll-px-1 gap-2 overflow-x-auto overscroll-x-contain p-1 [scrollbar-width:thin]"
    >
      {images.map((image) => image.url ? (
        <button
          type="button"
          key={image.id}
          onClick={() => attachmentImagePreviewManager.open(image, loaded)}
          className="shrink-0 snap-start overflow-hidden rounded-xl border border-border/60 bg-[#e9e9e9] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-white/10 dark:bg-black/15"
          title={t("attachment.preview.openAria", { attachment: image.name })}
          aria-label={t("attachment.preview.openAria", { attachment: image.name })}
        >
          <img src={image.url} alt="" className="h-56 w-auto min-w-20 max-w-64 object-cover" />
        </button>
      ) : (
        <div key={image.id} className="h-56 w-28 shrink-0 animate-pulse rounded-xl bg-[#e9e9e9] motion-reduce:animate-none dark:bg-black/15" />
      ))}
    </div>
  );
}

export function UserMessageAttachments({ attachments }: { attachments: ChatAttachment[] }) {
  const attachmentUrl = useAttachmentUrls(attachments);
  if (attachments.length === 0) {
    return null;
  }

  const images = attachments.filter((attachment) => attachment.kind === "image");
  const showStrip = images.length > 1;
  const listed = showStrip ? attachments.filter((attachment) => attachment.kind !== "image") : attachments;

  return (
    <div className="mt-3 flex flex-col gap-2">
      {showStrip ? (
        <ImageStrip images={images.map((image) => ({ id: image.id, url: attachmentUrl(image), name: image.name, size: image.size }))} />
      ) : null}
      {listed.length > 0 ? <div className="flex flex-wrap gap-2">
      {listed.map((attachment) => {
        const url = attachmentUrl(attachment);
        return attachment.kind === "image" && url ? (
          <button
            type="button"
            key={attachment.id}
            onClick={() => attachmentImagePreviewManager.open({
              url,
              name: attachment.name,
              size: attachment.size,
            })}
            className="group/attachment inline-flex max-w-full items-center gap-2 overflow-hidden rounded-xl border border-border/60 bg-[#e9e9e9] p-1.5 pr-3 text-xs dark:border-white/10 dark:bg-black/15"
            title={`Preview ${attachment.name}`}
            aria-label={`Preview ${attachment.name}`}
          >
            <img
              src={url}
              alt={attachment.name}
              width={72}
              height={72}
              className="h-[72px] w-[72px] rounded-lg object-cover transition-transform group-hover/attachment:scale-105"
            />
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-medium">{attachment.name}</span>
              <span className="opacity-60">{formatBytes(attachment.size)}</span>
            </span>
          </button>
        ) : (
          <div
            key={attachment.id}
            className="inline-flex max-w-full items-center gap-2 rounded-full border border-border/60 bg-[#e9e9e9] px-3 py-1.5 text-xs dark:border-white/10 dark:bg-black/15"
          >
            <span className="truncate">{attachment.name}</span>
            <span className="shrink-0 opacity-60">{formatBytes(attachment.size)}</span>
          </div>
        );
      })}
      </div> : null}
    </div>
  );
}
