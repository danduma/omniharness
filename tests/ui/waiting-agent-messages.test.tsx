import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { QueuedMessageDrawer } from "@/components/home/QueuedMessageDrawer";
import { WaitingAgentMessages } from "@/components/home/WaitingAgentMessages";
import type { QueuedConversationMessageRecord } from "@/interface/home/types";
import { formatPeerMessageEnvelope } from "@/lib/agent-communication";

const base = {
  runId: "run-1", action: "queue", status: "pending",
  createdAt: "2026-12-22T18:47:28.000Z", updatedAt: "2026-12-22T18:47:28.000Z",
} as const;
const messages: QueuedConversationMessageRecord[] = [
  { ...base, id: "user", content: "Also check the footer" },
  {
    ...base,
    id: "peer",
    content: formatPeerMessageEnvelope({ fromConversation: "peer-run", fromTitle: "Competitor map", body: "Is the phone free?" }),
    peerSender: { conversationId: "peer-run", title: "Competitor map" },
  },
];
const noop = () => {};

test("another agent's message stays out of the user's queue and is shown under its sender", () => {
  Object.assign(globalThis, { React });
  const drawer = renderToStaticMarkup(React.createElement(QueuedMessageDrawer, {
    messages, cancellingMessageIds: new Set<string>(), interruptingMessageIds: new Set<string>(), themeMode: "night",
    onEdit: noop, onInterruptSendNow: noop, onCancel: noop,
  }));
  expect(drawer).toContain("Also check the footer");
  expect(drawer).not.toContain("Is the phone free?");

  const waiting = renderToStaticMarkup(React.createElement(WaitingAgentMessages, {
    messages, cancellingMessageIds: new Set<string>(), interruptingMessageIds: new Set<string>(),
    onSendNow: noop, onDismiss: noop,
  }));
  expect(waiting).toContain("Waiting message from Competitor map");
  expect(waiting).toContain("Is the phone free?");
  expect(waiting).toContain("Send message from Competitor map now");
  expect(waiting).toContain("Dismiss message from Competitor map");
  expect(waiting).not.toContain("peer-message");
  expect(waiting).not.toContain("Also check the footer");
  expect(waiting).not.toContain("Edit queued message");
});
