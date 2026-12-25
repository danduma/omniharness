import { ArrowDownLeft, ArrowUp, LoaderCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { QueuedConversationMessageRecord } from "@/interface/home/types";
import { parsePeerMessageEnvelope } from "@/lib/agent-communication";
import { t, useI18nSnapshot } from "@/lib/i18n";

/** Messages other agent sessions sent here that this agent has not received yet. */
export function WaitingAgentMessages({
  messages,
  cancellingMessageIds,
  interruptingMessageIds,
  onSendNow,
  onDismiss,
}: {
  messages: QueuedConversationMessageRecord[];
  cancellingMessageIds: Set<string>;
  interruptingMessageIds: Set<string>;
  onSendNow: (messageId: string) => void;
  onDismiss: (messageId: string) => void;
}) {
  useI18nSnapshot();
  const waiting = messages.filter((message) => message.peerSender && message.status === "pending");
  if (waiting.length === 0) {
    return null;
  }

  return (
    <div data-waiting-agent-messages="true" className="mx-auto mb-2 max-h-32 w-[calc(100%-2rem)] max-w-[44rem] space-y-1 overflow-y-auto">
      {waiting.map((message) => {
        const peer = message.peerSender?.title
          ?? message.peerSender?.agent
          ?? t("conversation.agentCommunication.unknownAgent");
        const isCancelling = cancellingMessageIds.has(message.id);
        const isSending = interruptingMessageIds.has(message.id);
        const body = parsePeerMessageEnvelope(message.content)?.body ?? message.content;
        return (
          <div key={message.id} className="flex items-center gap-2 rounded-xl border border-border bg-muted px-3 py-1.5">
            <ArrowDownLeft className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1 text-[12px] leading-4">
              <div className="truncate font-medium text-muted-foreground">{t("queued.message.peerWaiting", { peer })}</div>
              <div className="truncate text-foreground" title={body}>{body}</div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isCancelling || isSending}
              onClick={() => onSendNow(message.id)}
              className="h-6 w-6 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              aria-label={t("queued.message.peerSendNowAria", { peer })}
              title={t("queued.message.peerSendNowTitle")}
            >
              {isSending ? <LoaderCircle className="h-[14px] w-[14px] animate-spin" /> : <ArrowUp className="h-[17px] w-[17px]" />}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={isCancelling || isSending}
              onClick={() => onDismiss(message.id)}
              className="h-6 w-6 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
              aria-label={t("queued.message.peerDismissAria", { peer })}
              title={t("queued.message.peerDismissAria", { peer })}
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
        );
      })}
    </div>
  );
}
