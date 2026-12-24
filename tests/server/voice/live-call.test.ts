import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  const service = new VoiceService({
    store: { stop: async () => {}, list: () => [] } as unknown as VoiceModelStore,
    openClient: async () => client,
    openConversation: async (runId) => (runId === "missing" ? null : {
      agent: "Claude Code", title: "Login", lastAnswer: { key: "old", text: "Earlier answer." }, send,
      watch: async (onAnswer) => { answer = onAnswer; },
    }),
  });
  const start = (conversationId = "run") => service.startCall({ conversationId, sdp: "v=0", busyAction: "queue" });
  const sent = (method: string) => requests.filter((request) => request.method === method).map((request) => request.params);
  return { service, client, start, notify, sent, send, exit: () => exits.forEach((listener) => listener()), answer: (turn: SpokenTurn) => answer(turn) };
}

const types = (events: LiveVoiceEvent[]) => events.map((event) => event.type);
let running: VoiceService[] = [];
beforeEach(() => { running = []; });
afterEach(() => Promise.all(running.map((service) => service.stop())));

describe("live voice call", () => {
  it("gives spoken requests to the conversation's agent and stops Codex from acting on them", async () => {
    const call = setup();
    running.push(call.service);
    const { callId, sdp } = await call.start();
    expect(sdp).toBe("answer");
    expect(call.sent("thread/start")[0]).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [] });
    expect(call.sent("thread/realtime/start")[0]).toMatchObject({ clientManagedHandoffs: true, initialItems: [{ text: "Earlier answer." }] });
    call.notify("item/started", { turnId: "turn1", item: delegation("Fix a &lt; b") });
    call.notify("item/started", { turnId: "turn2", threadId: "other", item: delegation("Not ours") });
    await vi.waitFor(async () => expect(types(await call.service.call(callId)!.eventsAfter(0))).toEqual(["request"]));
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
    expect(await call.service.call(callId)!.eventsAfter(0)).toMatchObject([{ type: "request", delivered: false }]);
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
  });
});
