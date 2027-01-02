import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { shouldTerminalScrollToLatest, Terminal } from "@/components/Terminal";
import type { WorkerEntry } from "@/server/workers/entries-types";

test("unified stream renders entries in seq order when timestamps arrive out of order", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "initial-user-message",
      seq: 1,
      type: "user_input",
      text: "Initial request",
      timestamp: "2026-05-16T23:57:55.797Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "worker-message",
      seq: 2,
      type: "message",
      text: "Worker activity",
      timestamp: "2026-05-16T23:56:39.106Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));

  expect(html.indexOf("Initial request")).toBeLessThan(html.indexOf("Worker activity"));
});

test("unified stream displays the initial user message before lifecycle and thinking indicators", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "initial-user-message",
      seq: 1,
      type: "user_input",
      text: "Convert the crowded mobile bottom bar into a menu",
      timestamp: "2026-05-17T01:14:27.000Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "agent-activity",
      seq: 2,
      type: "message",
      text: "Agent activity started",
      timestamp: "2026-05-17T01:14:27.792Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showPendingAssistantIndicator: true,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text.indexOf("Convert the crowded mobile bottom bar into a menu")).toBe(0);
  expect(text.indexOf("Convert the crowded mobile bottom bar into a menu")).toBeLessThan(text.indexOf("Agent activity started"));
  expect(text.indexOf("Convert the crowded mobile bottom bar into a menu")).toBeLessThan(text.indexOf("Thinking"));
});

test("pending assistant animation preserves spaces between words", () => {
  Object.assign(globalThis, { React });

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries: [],
    showPendingAssistantIndicator: true,
    pendingAssistantStatus: "connecting",
    showTextSizeControl: false,
  }));

  const [, label, letters] = html.match(/<span class="sr-only">([^<]*)<\/span><span aria-hidden="true">(.*)/) ?? [];
  expect(label).toBe("Connecting to CLI...");
  expect(letters.replace(/<[^>]*>/g, "")).toMatch(/^Connecting to CLI\.\.\./);
  expect(letters.match(/animate-pulse/g)).toHaveLength("ConnectingtoCLI...".length);
});

test("native conversation terminal starts at meaningful output without chasing pending space", () => {
  expect(shouldTerminalScrollToLatest({
    variant: "native",
    isFirstRenderedActivity: true,
    latestActivityKind: "pending_assistant",
  })).toBe(false);

  expect(shouldTerminalScrollToLatest({
    variant: "native",
    isFirstRenderedActivity: false,
    latestActivityKind: "pending_assistant",
  })).toBe(false);

  expect(shouldTerminalScrollToLatest({
    variant: "native",
    isFirstRenderedActivity: true,
    latestActivityKind: "user_message",
  })).toBe(false);

  expect(shouldTerminalScrollToLatest({
    variant: "native",
    isFirstRenderedActivity: true,
    latestActivityKind: "message",
  })).toBe(true);

  expect(shouldTerminalScrollToLatest({
    variant: "native",
    isFirstRenderedActivity: false,
    latestActivityKind: "message",
  })).toBe(true);

  expect(shouldTerminalScrollToLatest({
    variant: "terminal",
    isFirstRenderedActivity: true,
    latestActivityKind: "pending_assistant",
  })).toBe(true);
});

test("unified stream falls back to direct user messages when stale entries lack user_input", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "worker-spawned",
      seq: 1,
      type: "lifecycle",
      text: "Worker spawned (gemini)",
      timestamp: "2026-05-17T00:44:20.200Z",
      authorRole: "system",
    },
    {
      id: "agent-activity",
      seq: 2,
      type: "message",
      text: "Looking for the top bar branch label.",
      timestamp: "2026-05-17T00:45:03.708Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    allowUserMessageFallback: true,
    userMessages: [{
      id: "opening-message",
      content: "stop showing the branch in the top bar!!",
      createdAt: "2026-05-17T00:44:20.000Z",
      attachments: [],
    }],
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text.indexOf("stop showing the branch in the top bar!!")).toBe(0);
  expect(text.indexOf("stop showing the branch in the top bar!!")).toBeLessThan(text.indexOf("Looking for the top bar branch label."));
});

test("unified stream hides worker status lifecycle noise from the terminal", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "status-1",
      seq: 1,
      type: "lifecycle",
      text: "Worker status: idle → working",
      timestamp: "2026-05-17T00:44:20.200Z",
      authorRole: "system",
      raw: { eventType: "worker.status", prev: "idle", next: "working" },
    },
    {
      id: "status-2",
      seq: 2,
      type: "lifecycle",
      text: "Worker reached terminal status: cancelled",
      timestamp: "2026-05-17T00:44:21.200Z",
      authorRole: "system",
      raw: { eventType: "worker.terminal", status: "cancelled" },
    },
    {
      id: "worker-message",
      seq: 3,
      type: "message",
      text: "Actual worker output",
      timestamp: "2026-05-17T00:45:03.708Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("Actual worker output");
  expect(text).not.toContain("Worker status:");
  expect(text).not.toContain("Worker reached terminal status:");
});

test("unified stream hides worker spawned lifecycle noise from direct output", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "initial-user-message",
      seq: 1,
      type: "user_input",
      text: "Explain supervisor tools.",
      timestamp: "2026-05-19T14:32:31.654Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "worker-spawned",
      seq: 2,
      type: "lifecycle",
      text: "Worker spawned (gemini)",
      timestamp: "2026-05-19T14:32:31.728Z",
      authorRole: "system",
      raw: { eventType: "worker.spawned", workerType: "gemini" },
    },
    {
      id: "worker-message",
      seq: 3,
      type: "message",
      text: "Supervisor tools spawn and coordinate workers.",
      timestamp: "2026-05-19T14:32:34.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("Explain supervisor tools.");
  expect(text).toContain("Supervisor tools spawn and coordinate workers.");
  expect(text).not.toContain("Worker spawned");
});

test("unified stream hides arbitrary lifecycle entries from direct output", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "initial-user-message",
      seq: 1,
      type: "user_input",
      text: "Explain supervisor tools.",
      timestamp: "2026-05-19T14:32:31.654Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "reattach-lifecycle",
      seq: 2,
      type: "lifecycle",
      text: "Worker reattached after restart",
      timestamp: "2026-05-19T14:32:32.000Z",
      authorRole: "system",
      raw: { eventType: "worker.reattached" },
    },
    {
      id: "worker-message",
      seq: 3,
      type: "message",
      text: "Supervisor tools spawn and coordinate workers.",
      timestamp: "2026-05-19T14:32:34.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("Explain supervisor tools.");
  expect(text).toContain("Supervisor tools spawn and coordinate workers.");
  expect(text).not.toContain("Worker reattached after restart");
});

test("unified stream loading shows fallback user messages without inventing assistant activity", () => {
  Object.assign(globalThis, { React });

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries: [],
    allowUserMessageFallback: true,
    userMessages: [
      {
        id: "first-user-message",
        content: "first prompt",
        createdAt: "2026-05-17T00:43:48.044Z",
        attachments: [],
      },
      {
        id: "second-user-message",
        content: "second prompt",
        createdAt: "2026-05-17T01:08:20.000Z",
        attachments: [],
      },
    ],
    isLoading: true,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("first prompt");
  expect(text).toContain("second prompt");
  expect(text).not.toContain("Thinking...");
});

test("unified stream dedupes fallback user messages already present in entries", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "first-user-message",
      seq: 1,
      type: "user_input",
      text: "first prompt",
      timestamp: "2026-05-17T00:43:48.044Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "middle-agent-message",
      seq: 2,
      type: "message",
      text: "middle agent work",
      timestamp: "2026-05-17T00:43:50.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    allowUserMessageFallback: true,
    userMessages: [
      {
        id: "first-user-message",
        content: "first prompt",
        createdAt: "2026-05-17T00:43:48.044Z",
        attachments: [],
      },
      {
        id: "second-user-message",
        content: "second prompt",
        createdAt: "2026-05-17T01:08:20.000Z",
        attachments: [],
      },
    ],
    isLoading: true,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("first prompt");
  expect(text).toContain("middle agent work");
  expect(text).toContain("second prompt");
  expect(text.match(/first prompt/g)).toHaveLength(1);
});

test("unified stream dedupes fallback user messages when stream ids differ", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "stream-generated-user-input-id",
      seq: 1,
      type: "user_input",
      text: "same prompt",
      timestamp: "2026-05-17T00:43:48.044Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "agent-message",
      seq: 2,
      type: "message",
      text: "worker answer",
      timestamp: "2026-05-17T00:43:50.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    allowUserMessageFallback: true,
    userMessages: [
      {
        id: "database-message-id",
        content: "same prompt",
        createdAt: "2026-05-17T00:43:48.500Z",
        attachments: [],
      },
    ],
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text).toContain("same prompt");
  expect(text).toContain("worker answer");
  expect(text.match(/same prompt/g)).toHaveLength(1);
});

test("multi-worker transcript orders entries by timestamp (seq is per-worker)", () => {
  Object.assign(globalThis, { React });

  // Cross-worker scenario from run 2182b07381c8: worker-2 produced
  // older content (seq 200) but worker-3's first entry (seq 1) is
  // chronologically later. Without the multi-worker branch, the FE
  // would render worker-3's seq 1 first.
  const entries = [
    {
      id: "w3-first",
      seq: 1,
      type: "message" as const,
      text: "Worker-3 first response",
      timestamp: "2026-05-24T18:58:21.000Z",
      workerId: "run-worker-3",
    },
    {
      id: "w2-late",
      seq: 200,
      type: "message" as const,
      text: "Worker-2 final response",
      timestamp: "2026-05-24T17:00:00.000Z",
      workerId: "run-worker-2",
    },
    {
      id: "w3-user",
      seq: 23,
      type: "user_input" as const,
      text: "you did?",
      timestamp: "2026-05-24T17:43:44.000Z",
      authorRole: "user" as const,
      workerId: "run-worker-3",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries: entries as unknown as WorkerEntry[],
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  const w2Idx = text.indexOf("Worker-2 final response");
  const userIdx = text.indexOf("you did?");
  const w3Idx = text.indexOf("Worker-3 first response");

  expect(w2Idx).toBeGreaterThanOrEqual(0);
  expect(userIdx).toBeGreaterThanOrEqual(0);
  expect(w3Idx).toBeGreaterThanOrEqual(0);
  expect(w2Idx).toBeLessThan(userIdx);
  expect(userIdx).toBeLessThan(w3Idx);
});

test("unified stream resolves message-fragment-run seqs and falls back to timestamp when one is null", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "msg-first",
      seq: 10,
      type: "message",
      text: "Fragment",
      timestamp: "2026-05-17T01:00:00.000Z",
    },
    {
      id: "msg-last",
      seq: 11,
      type: "message",
      text: " one",
      timestamp: "2026-05-17T01:00:01.000Z",
    },
    {
      id: "user-input-steer",
      seq: 15,
      type: "user_input",
      text: "Steer action",
      timestamp: "2026-05-17T01:00:10.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  expect(text.indexOf("Fragment one")).toBeLessThan(text.indexOf("Steer action"));
});

test("unified stream orders revised message by its first seen seq number so it does not shift positions", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "assistant-msg",
      seq: 1,
      type: "message",
      text: "Assistant response",
      timestamp: "2026-07-01T18:45:00.000Z",
    },
    {
      id: "user-msg",
      seq: 2,
      type: "user_input",
      text: "User option",
      timestamp: "2026-07-01T18:46:00.000Z",
    },
    {
      id: "assistant-msg",
      seq: 3,
      type: "message",
      text: "Assistant response (revised)",
      timestamp: "2026-07-01T18:47:00.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));
  const text = html.replace(/<[^>]+>/g, "");

  // Assistant response should remain at the top (its first seen seq 1 is before user msg seq 2)
  expect(text.indexOf("Assistant response")).toBeLessThan(text.indexOf("User option"));
});

test("a rewound message renders once, at its re-delivery, not back where it was first sent", () => {
  Object.assign(globalThis, { React });

  // What an edit leaves behind: the original delivery and everything the
  // abandoned attempt produced still sit on the first worker's stream, and the
  // edited message is re-delivered on a second worker. Both copies carry the
  // same entry id, so the transcript used to render the message twice — once
  // above the output it had already been rewound past.
  const entries: WorkerEntry[] = [
    {
      id: "edited-message",
      seq: 695,
      type: "user_input",
      text: "when I reload it opens the same video",
      timestamp: "2026-07-25T09:36:34.136Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "discarded-answer",
      seq: 700,
      type: "message",
      text: "Answer from the discarded attempt",
      timestamp: "2026-07-25T09:36:40.000Z",
    },
    {
      id: "edited-message",
      seq: 2,
      type: "user_input",
      text: "when I reload it opens the same video",
      timestamp: "2026-07-25T10:06:43.720Z",
      authorRole: "user",
      attachments: [],
    },
    {
      id: "new-answer",
      seq: 3,
      type: "message",
      text: "Answer after the edit",
      timestamp: "2026-07-25T10:06:50.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    showTextSizeControl: false,
  }));

  const occurrences = html.split("when I reload it opens the same video").length - 1;
  expect(occurrences).toBe(1);
  expect(html.indexOf("when I reload it opens the same video")).toBeLessThan(html.indexOf("Answer after the edit"));
});

test("renders edited user message content immediately before the replacement worker writes its new stream entry", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "edited-msg-1",
      seq: 119,
      type: "user_input",
      text: "Can you connect to my email",
      timestamp: "2026-12-26T06:22:29.048Z",
      authorRole: "user",
      attachments: [],
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    userMessages: [
      {
        id: "edited-msg-1",
        content: "But do apps get access to the user's data?",
        editedFromMessageId: "edited-msg-1",
        createdAt: "2026-12-26T06:22:29.000Z",
      },
    ],
    showTextSizeControl: false,
  }));

  expect(html).toContain("But do apps get access to the user&#x27;s data?");
  expect(html).not.toContain("Can you connect to my email");
});

test("ordering does not flip from seq to timestamp when the transcript page arrives", () => {
  Object.assign(globalThis, { React });

  // Live-stream entries carry no workerId, so a multi-worker conversation used
  // to look single-worker on cold load and sort by seq — then re-sort by
  // timestamp once the transcript landed. `multiWorkerOrdering` states the
  // answer up front, so both paints agree.
  const liveEntries: WorkerEntry[] = [
    {
      id: "old-worker-answer",
      seq: 900,
      type: "message",
      text: "earlier worker output",
      timestamp: "2026-07-25T09:00:00.000Z",
    },
    {
      id: "new-worker-answer",
      seq: 2,
      type: "message",
      text: "later worker output",
      timestamp: "2026-07-25T10:00:00.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries: liveEntries,
    multiWorkerOrdering: true,
    showTextSizeControl: false,
  }));

  expect(html.indexOf("earlier worker output")).toBeLessThan(html.indexOf("later worker output"));
});

test("single-worker conversations still order by seq", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "thinking-backdated",
      seq: 1,
      type: "message",
      text: "written first",
      timestamp: "2026-07-25T10:00:05.000Z",
    },
    {
      id: "second",
      seq: 2,
      type: "message",
      text: "written second",
      timestamp: "2026-07-25T10:00:01.000Z",
    },
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    multiWorkerOrdering: false,
    showTextSizeControl: false,
  }));

  expect(html.indexOf("written first")).toBeLessThan(html.indexOf("written second"));
});

test("a re-delivered user message sits with the answer it produced, not its original send time", () => {
  Object.assign(globalThis, { React });

  const entries: WorkerEntry[] = [
    {
      id: "older-answer",
      seq: 1,
      type: "message",
      text: "answer from before the rewind",
      timestamp: "2026-07-25T09:40:00.000Z",
      workerId: "run-worker-1",
    } as WorkerEntry,
    {
      id: "redelivered",
      seq: 2,
      type: "user_input",
      text: "the edited question",
      timestamp: "2026-07-25T10:06:43.000Z",
      authorRole: "user",
      attachments: [],
      workerId: "run-worker-2",
    } as WorkerEntry,
  ];

  const html = renderToStaticMarkup(React.createElement(Terminal, {
    entries,
    multiWorkerOrdering: true,
    // The database still carries the pre-edit createdAt for this message.
    userMessages: [{ id: "redelivered", content: "the edited question", createdAt: "2026-07-25T09:36:34.136Z" }],
    showTextSizeControl: false,
  }));

  expect(html.indexOf("answer from before the rewind")).toBeLessThan(html.indexOf("the edited question"));
});
