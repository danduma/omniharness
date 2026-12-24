import { parseAgentPeerSender } from "@/shared/agent-peers";
import { normalizeChatAttachments } from "@/lib/chat-attachments";
import type { queuedConversationMessages } from "@/server/db/schema";

export type BusyMessageAction = "queue" | "steer";
export type QueuedConversationMessageStatus = "pending" | "delivering" | "delivered" | "cancelled" | "failed";

type QueuedConversationMessageRecord = typeof queuedConversationMessages.$inferSelect;

export function serializeQueuedConversationMessage(record: QueuedConversationMessageRecord) {
  return {
    id: record.id,
    runId: record.runId,
    targetWorkerId: record.targetWorkerId,
    action: record.action as BusyMessageAction,
    content: record.content,
    peerSender: parseAgentPeerSender(record.peerSenderJson),
    status: record.status as QueuedConversationMessageStatus,
    lastError: record.lastError,
    attachments: normalizeChatAttachments(record.attachmentsJson ? JSON.parse(record.attachmentsJson) : []),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    deliveredAt: record.deliveredAt?.toISOString() ?? null,
  };
}

/**
 * Only `pending` rows are queued. A `delivering` row is on its way to the
 * worker: listing it as queued offered the user an edit that could no longer
 * work. Its id is still reported, so the sending client knows the message was
 * accepted even when the response to its request is slow or lost. A dispatch
 * that fails goes back to `pending` and reappears in the queue.
 */
export function splitQueuedMessagesForSnapshot(records: QueuedConversationMessageRecord[]) {
  return {
    queuedMessages: records.filter((record) => record.status === "pending").map(serializeQueuedConversationMessage),
    deliveringMessageIds: records.filter((record) => record.status === "delivering").map((record) => record.id),
  };
}
