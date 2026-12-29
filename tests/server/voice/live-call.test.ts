import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getNamedEventsSince } from "@/server/events/named-events";
import type { CodexNotification } from "@/server/voice/codex-client";
import { latestAnswer, type SpokenTurn } from "@/server/voice/conversation";
import { readSpokenRequest, speakable } from "@/server/voice/live-call";
import { VoiceService } from "@/server/voice/service";
import type { VoiceModelStore } from "@/server/voice/model-store";
import type { LiveVoiceEvent } from "@/shared/voice";
import type { WorkerEntry } from "@/shared/worker-entries";

const delegation = (text: string) => ({ type: "userMessage", content: [{ type: "text", text: `<realtime_delegation>\n  <input>${text}</input>\n</realtime_delegation>` }] });

function setup(options: { signedIn?: boolean; refuse?: string } = {}) {
  const listeners: Array<(notification: CodexNotification) => void> = [];
  const exits: Array<() => void> = [];
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const notify = (method: string, params: Record<string, unknown> = {}) => listeners.forEach((listener) => listener({ method, params: { threadId: "t1", ...params } }));
  const client = {
    request: vi.fn(async (method: string, params: unknown): Promise<Record<string, unknown>> => {
      requests.push({ method, params: params as Record<string, unknown> });
      if (method === "getAuthStatus") return { authMethod: options.signedIn === false ? null : "chatgpt" };
      if (method === "thread/start") return { thread: { id: "t1" } };
      if (method === "thread/realtime/start") queueMicrotask(() => (options.refuse ? notify("thread/realtime/error", { message: options.refuse }) : notify("thread/realtime/sdp", { sdp: "answer" })));
      return {};
    }),
    onNotification: (listener: (notification: CodexNotification) => void) => void listeners.push(listener),
    onExit: (listener: () => void) => void exits.push(listener),
    close: vi.fn(),
  };
  let answer: (turn: SpokenTurn) => void = () => {};
  const send = vi.fn(async (_text: string, _busy: string) => {});
  const openConversation = vi.fn(async (runId: string, _startedByVoice?: boolean) => (runId === "missing" ? null : {
    agent: "Claude Code", title: "Login", lastAnswer: { key: "old", text: "Earlier answer." }, send,
    watch: async (onAnswer: (turn: SpokenTurn) => void) => { answer = onAnswer; },
  }));
  const service = new VoiceService({
    store: { stop: async () => {}, list: () => [] } as unknown as VoiceModelStore,
    openClient: async () => client,
    openConversation,
  });
  const start = (conversationId: string | null = "run") => service.startCall({ conversationId, sdp: "v=0", busyAction: "queue" });
  const sent = (method: string) => requests.filter((request) => request.method === method).map((request) => request.params);
  return { service, client, start, notify, sent, send, openConversation, exit: () => exits.forEach((listener) => listener()), answer: (turn: SpokenTurn) => answer(turn) };
}

const types = (events: LiveVoiceEvent[]) => events.map((event) => event.type);
let running: VoiceService[] = [];
beforeEach(() => { running = []; });
afterEach(() => Promise.all(running.map((service) => service.stop())));

describe("live voice call", () => {
  it("delivers the V3 handoff before the relay turn, exactly once, and records timing without text", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start();
    expect(call.sent("thread/realtime/start")[0]).toMatchObject({ delegationAckFiller: true });
    const text = "Check the login function.";
    const item = { type: "handoff_request", handoff_id: "h", input_transcript: text };
    call.notify("thread/realtime/transcript/delta", { role: "user", delta: text });
    call.notify("thread/realtime/itemAdded", { item });
    await vi.waitFor(() => expect(call.send).toHaveBeenCalledWith(text, "queue"));
    call.notify("thread/realtime/transcript/done", { role: "user", text });
    call.notify("item/started", { turnId: "relay", item: delegation(text) });
    call.notify("thread/realtime/transcript/delta", { role: "user", delta: text });
    call.notify("thread/realtime/itemAdded", { item });
    call.notify("thread/realtime/itemAdded", { item: { ...item, handoff_id: "next" } });
    await vi.waitFor(() => expect(call.send).toHaveBeenCalledTimes(2));
    expect(call.sent("turn/interrupt")).toEqual([{ threadId: "t1", turnId: "relay" }]);
    const timings = getNamedEventsSince(null).events.map(row => row.event)
      .filter(event => event.kind === "voice.turn_timing" && event.callId === callId);
    expect(timings).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "handoff", utterance: 1 }),
      expect.objectContaining({ stage: "transcript_done", utterance: 1 }),
      expect.objectContaining({ stage: "handoff", utterance: 2 }),
    ]));
    expect(JSON.stringify(timings)).not.toContain(text);
  });

  it("reads completed sentences while working and only the remaining final text", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start();
    call.answer({ key: "a", text: "The **fix** works. I am", streaming: true });
    expect(call.sent("thread/realtime/appendSpeech")).toEqual([{ threadId: "t1", text: "The fix works." }]);
    call.answer({ key: "a", text: "The **fix** works. I am testing", streaming: true });
    call.answer({ key: "a", text: "The **fix** works. I am testing" });
    await vi.waitFor(() => expect(call.sent("thread/realtime/appendSpeech").map(p => p.text)).toEqual(["The fix works.", "I am testing"]));
    expect(await call.service.call(callId)!.eventsAfter(0)).toEqual([{ seq: 1, type: "answer", partial: false }]);
  });

  it("never delegates ordinary transcript content or an unrelated realtime item", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start();
    call.notify("thread/realtime/transcript/done", { role: "user", text: "Hello" });
    call.notify("thread/realtime/itemAdded", { item: { type: "transcript", input_transcript: "Hello" } });
    call.notify("thread/realtime/itemAdded", { threadId: "other", item: { type: "handoff_request", input_transcript: "Hello" } });
    expect(call.send).not.toHaveBeenCalled();
    const live = call.service.call(callId)!;
    await live.conversationStarted("late");
    await live.end("stopped");
    const events = getNamedEventsSince(null).events.map(row => row.event);
    expect(events).toContainEqual(expect.objectContaining({ kind: "voice.attachment_ignored", callId }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "voice.turn_timing", stage: "no_handoff_observed", callId }));
  });

  it("drops buffered speech when interrupted or hung up", async () => {
    vi.useFakeTimers();
    try {
      const call = setup();
      running.push(call.service);
      const { callId } = await call.start();
      const stream = (text: string) => call.answer({ key: "a", text, streaming: true });
      stream("First.");
      stream("First. Waiting.");
      await vi.advanceTimersByTimeAsync(50);
      call.notify("thread/realtime/transcript/delta", { role: "user", delta: "Stop" });
      await vi.advanceTimersByTimeAsync(2000);
      expect(call.sent("thread/realtime/appendSpeech")).toHaveLength(1);
      stream("First. Another sentence.");
      stream("First. Another sentence. Buffered.");
      await call.service.call(callId)!.end("stopped");
      await vi.advanceTimersByTimeAsync(2000);
      expect(call.sent("thread/realtime/appendSpeech").map(p => p.text)).toEqual(["First.", "Another sentence."]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read unfinished code, table rows or revised prefixes", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start();
    call.answer({ key: "a", text: "~~~ts\nconst x = 1. ", streaming: true });
    call.answer({ key: "a", text: "| Unfinished. ", streaming: true });
    expect(call.sent("thread/realtime/appendSpeech")).toHaveLength(0);
    call.answer({ key: "a", text: "確認しました。次", streaming: true });
    call.answer({ key: "a", text: "修正しました。" });
    await vi.waitFor(async () => expect(await call.service.call(callId)!.eventsAfter(0)).toMatchObject([{ type: "answer", partial: true }]));
    expect(call.sent("thread/realtime/appendSpeech").map(p => p.text)).toEqual(["確認しました。"]);
  });

  it("gives spoken requests to the conversation's agent and stops Codex from acting on them", async () => {
    const call = setup();
    running.push(call.service);
    const { callId, sdp } = await call.start();
    expect(sdp).toBe("answer");
    expect(call.sent("thread/start")[0]).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [] });
    expect(call.sent("thread/realtime/start")[0]).toMatchObject({ clientManagedHandoffs: true, initialItems: [{ text: "Earlier answer." }] });
    call.notify("item/started", { turnId: "turn1", item: delegation("Fix a &lt; b") });
    call.notify("item/started", { turnId: "turn2", threadId: "other", item: delegation("Not ours") });
    await vi.waitFor(async () => expect(types(await call.service.call(callId)!.eventsAfter(0))).toEqual(["delegating", "request"]));
    expect(call.send.mock.calls).toEqual([["Fix a < b", "queue"]]);
    expect(call.sent("turn/interrupt")).toEqual([{ threadId: "t1", turnId: "turn1" }]);
    call.answer({ key: "new", text: "**Done.**" });
    expect(call.sent("thread/realtime/appendSpeech")).toEqual([{ threadId: "t1", text: "Done." }]);
  });

  it("says so when a request doesn't get through", async () => {
    const call = setup();
    running.push(call.service);
    call.send.mockRejectedValueOnce(new Error("gone"));
    const { callId } = await call.start();
    call.notify("item/started", { turnId: "turn1", item: delegation("Fix it") });
    await vi.waitFor(() => expect(call.sent("thread/realtime/appendSpeech")).toHaveLength(1));
    expect(await call.service.call(callId)!.eventsAfter(0)).toMatchObject([{ type: "delegating" }, { type: "request", delivered: false }]);
  });

  it("has the client start a conversation for the first request, and sends later ones there", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start(null);
    const live = call.service.call(callId)!;
    call.notify("item/started", { turnId: "turn1", item: delegation("Build it") });
    call.notify("item/started", { turnId: "turn2", item: delegation("In blue") });
    await vi.waitFor(async () => expect(await live.eventsAfter(0)).toMatchObject([{ type: "delegating" }, { type: "start_conversation", text: "Build it" }, { type: "delegating" }]));
    await live.conversationStarted("new");
    await vi.waitFor(async () => expect(types(await live.eventsAfter(0))).toEqual(["delegating", "start_conversation", "delegating", "request", "request"]));
    expect(call.openConversation.mock.calls).toEqual([["new", true]]);
    expect(call.send.mock.calls).toEqual([["In blue", "queue"]]);
    call.answer({ key: "new", text: "Built." });
    expect(call.sent("thread/realtime/appendSpeech")).toEqual([{ threadId: "t1", text: "Built." }]);
  });

  it("says so when the conversation can't be started, and tries again on the next request", async () => {
    const call = setup();
    running.push(call.service);
    const { callId } = await call.start(null);
    const live = call.service.call(callId)!;
    call.notify("item/started", { turnId: "turn1", item: delegation("Build it") });
    await live.conversationStarted(null);
    await vi.waitFor(() => expect(call.sent("thread/realtime/appendSpeech")).toHaveLength(1));
    call.notify("item/started", { turnId: "turn2", item: delegation("Build it again") });
    await vi.waitFor(async () => expect(types(await live.eventsAfter(0))).toEqual(["delegating", "start_conversation", "request", "delegating", "start_conversation"]));
    expect(call.openConversation).not.toHaveBeenCalled();
  });

  it("ignores a request ChatGPT repeats by itself, but not one the person repeats", async () => {
    const call = setup();
    running.push(call.service);
    await call.start();
    const said = (method: string) => call.notify(`thread/realtime/transcript/${method}`, { role: "user", delta: "Fix it", text: "Fix it" });
    said("delta");
    call.notify("item/started", { turnId: "turn1", item: delegation("Fix it") });
    // The end of what was said is only reported after the request.
    said("done");
    call.notify("item/started", { turnId: "turn2", item: delegation("Fix it") });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(call.send).toHaveBeenCalledTimes(1);
    expect(call.sent("turn/interrupt")).toHaveLength(2);
    said("delta");
    call.notify("item/started", { turnId: "turn3", item: delegation("Fix it") });
    await vi.waitFor(() => expect(call.send).toHaveBeenCalledTimes(2));
  });

  it.each([
    [{ signedIn: false }, "signed_out"],
    [{ refuse: "not available" }, "failed"],
  ] as const)("fails to start and closes Codex: %j", async (options, failure) => {
    const call = setup(options);
    running.push(call.service);
    await expect(call.start()).rejects.toMatchObject({ failure });
    await vi.waitFor(() => expect(call.client.close).toHaveBeenCalled());
  });

  it("refuses conversations it can't talk to", async () => {
    await expect(setup().start("missing")).rejects.toMatchObject({ failure: "unsupported" });
  });

  it("ends the earlier call, and ends when Codex stops", async () => {
    const call = setup();
    running.push(call.service);
    const first = await call.start();
    const second = await call.start();
    expect(await call.service.call(first.callId)!.eventsAfter(0)).toMatchObject([{ type: "ended", reason: "replaced" }]);
    call.exit();
    expect(await call.service.call(second.callId)!.eventsAfter(0)).toMatchObject([{ type: "ended", reason: "failed" }]);
  });

  it("hangs up when nobody follows the call any more", async () => {
    vi.useFakeTimers();
    try {
      const call = setup();
      const { callId } = await call.start();
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await call.service.call(callId)!.eventsAfter(0)).toMatchObject([{ type: "ended", reason: "abandoned" }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what gets said", () => {
  it("ignores ordinary messages", () => {
    expect(readSpokenRequest({ type: "userMessage", content: [{ type: "text", text: "hello" }] })).toBeNull();
    expect(readSpokenRequest({ type: "agentMessage", text: "<realtime_delegation>" })).toBeNull();
  });

  it("leaves out code and tables, and cuts long answers at a sentence", () => {
    expect(speakable("## Result\n- **Fixed** [the bug](x.ts)\n```ts\ncode\n```")).toEqual({ text: "Result\nFixed the bug", partial: true });
    expect(speakable("All good.")).toEqual({ text: "All good.", partial: false });
    const long = speakable("This is a sentence. ".repeat(200));
    expect(long.partial).toBe(true);
    expect(long.text.length).toBeLessThanOrEqual(1_500);
    expect(long.text.endsWith("sentence.")).toBe(true);
  });

  it("takes only the agent's words since the person last wrote", () => {
    const entry = (seq: number, type: string, text: string) => ({ id: `e${seq}`, seq, type, text, timestamp: new Date(seq * 1000).toISOString() }) as WorkerEntry;
    const entries = [entry(1, "message", "Old"), entry(2, "user_input", "Next"), entry(3, "message", "Working on it"), entry(4, "tool_call", "ls"), entry(5, "message", "Finished")];
    expect(latestAnswer(entries)).toEqual({ key: "e5", text: "Finished" });
    expect(latestAnswer(entries.slice(0, 2))).toBeNull();
    expect(latestAnswer([
      ...entries,
      { ...entry(6, "message", "Process output"), authorRole: "system" },
      { ...entry(7, "message", "Diagnostic"), diagnosticOnly: true },
      entry(8, "thought", "Thinking"),
    ])).toEqual({ key: "e5", text: "Finished" });
  });
});
