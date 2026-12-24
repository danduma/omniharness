import { ArrowUp, LoaderCircle, Pencil, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { QueuedConversationMessageRecord } from "@/interface/home/types";
import { t, useI18nSnapshot } from "@/lib/i18n";

export function QueuedMessageDrawer({
  messages,
  cancellingMessageIds,
  interruptingMessageIds,
  themeMode,
  onEdit,
  onInterruptSendNow,
  onCancel,
}: {
  messages: QueuedConversationMessageRecord[];
  cancellingMessageIds: Set<string>;
  interruptingMessageIds: Set<string>;
  themeMode: "day" | "night";
  onEdit: (message: QueuedConversationMessageRecord) => void;
  onInterruptSendNow: (messageId: string) => void;
  onCancel: (messageId: string) => void;
}) {
  useI18nSnapshot();
  // Other agents' messages are not the user's queue; WaitingAgentMessages shows those.
  const visibleMessages = messages.filter((message) => (
    !message.peerSender && (message.status === "pending" || message.status === "delivering")
  ));
  if (visibleMessages.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        "mx-auto -mb-2 w-[calc(100%-2rem)] max-w-[44rem] overflow-hidden rounded-t-2xl border px-2.5 pb-3 pt-2 shadow-[0_18px_48px_-30px_rgba(24,24,27,0.34)]",
        themeMode === "night"
          ? "border-border/50 bg-muted/80 dark:bg-[#282828]"
          : "border-[#dededb] bg-[#f3f3f0]",
      )}
    >
      <div className="mb-1.5 text-xs font-semibold text-muted-foreground">
        {t("queued.message.drawerTitle")}
      </div>
      <div className="max-h-32 space-y-1 overflow-y-auto">
        {visibleMessages.map((message) => {
          const isCancelling = cancellingMessageIds.has(message.id);
          const isInterrupting = interruptingMessageIds.has(message.id);
          const isDelivering = message.status === "delivering";
          return (
            <div
              key={message.id}
              className={cn(
                "flex min-h-8 items-center gap-1.5 rounded-md border px-2 py-1.5",
                themeMode === "night"
                  ? "border-border/40 bg-background/35"
                  : "border-[#e3e3df] bg-[#fbfbf8]",
              )}
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] leading-4 text-foreground">
                  {message.content || `${message.attachments?.length ?? 0} attachment${message.attachments?.length === 1 ? "" : "s"}`}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={isCancelling || isDelivering}
                  onClick={() => onEdit(message)}
                  className="h-6 w-6 rounded-full text-muted-foreground hover:text-foreground"
                  aria-label={t("queued.message.editAria")}
                  title={t("queued.message.editAria")}
                >
                  {isCancelling ? <LoaderCircle className="h-3 w-3 animate-spin" /> : <Pencil className="h-3 w-3" />}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={isCancelling || isInterrupting || isDelivering}
                  onClick={() => onInterruptSendNow(message.id)}
                  className="h-6 w-6 rounded-full text-muted-foreground hover:text-foreground"
                  aria-label={t("queued.message.interruptSendAria")}
                  title={t("queued.message.interruptSendTitle")}
                >
                  {isInterrupting || isDelivering ? (
                    <LoaderCircle className="h-[14px] w-[14px] animate-spin" />
                  ) : (
                    <ArrowUp className="h-[17px] w-[17px]" />
                  )}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={isCancelling}
                  onClick={() => onCancel(message.id)}
                  className="h-6 w-6 rounded-full text-muted-foreground hover:text-foreground"
                  aria-label={t("queued.message.cancelAria")}
                  title={t("queued.message.cancelAria")}
                >
                  <X className="h-3 w-3" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
