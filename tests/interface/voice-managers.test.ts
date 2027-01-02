import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeAPIs } from "@/runtime-api/types";
import { insertDictation } from "@/interface/voice/insert-dictation";
import { LiveVoiceManager } from "@/interface/voice/LiveVoiceManager";
import { MicrophoneError } from "@/interface/voice/recorder";
import { VOICE_RETRIES, VoiceManager } from "@/interface/voice/VoiceManager";
import type { LiveVoiceEvent, VoiceSnapshot } from "@/shared/voice";

type Api = RuntimeAPIs["voice"];
const snapshot = (patch: Partial<VoiceSnapshot> = {}): VoiceSnapshot => ({ engine: "parakeet-v3", ready: true, chatgptSignedIn: true, models: [], ...patch });
const wav = new Blob(["wav"]);

function dictation(options: { ready?: boolean; record?: () => Promise<never> } = {}) {
  const recording = { level: () => 0.5, finish: vi.fn(async () => wav), cancel: vi.fn() };
  const api = {
    load: vi.fn(async () => snapshot({ ready: options.ready ?? true })),
    transcribe: vi.fn(async (audio: Blob | null) => ({ text: audio ? "Hello" : "" })),
  };
  const manager = new VoiceManager(options.record ?? (async () => recording));
  const connection = { viewing: "a", scope: "a", elsewhere: null, supported: true, api: api as unknown as Api };
  manager.configure(connection);
  return { manager, connection, api, recording, onText: vi.fn() };
}

/** Lets every pause between tries pass at once. */
async function throughRetries(work: Promise<void>) {
  await vi.runOnlyPendingTimersAsync();
  for (let index = 0; index < VOICE_RETRIES; index += 1) await vi.advanceTimersByTimeAsync(30_000);
  await work;
}

describe("dictation", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("records, transcribes and hands over the text", async () => {
    const { manager, onText } = dictation();
    await manager.start(onText);
    expect(manager.getSnapshot().phase).toBe("recording");
    await manager.finish();
    expect(onText).toHaveBeenCalledWith("Hello");
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", problem: null });
  });

  it("asks for a model instead of recording when none is ready", async () => {
    const { manager, onText } = dictation({ ready: false });
    await manager.start(onText);
    await vi.waitFor(() => expect(manager.getSnapshot()).toMatchObject({ phase: "idle", setupOpen: true, problem: null }));
  });

  it("records at once, whether the server is slow or away", async () => {
    for (const load of [() => new Promise<never>(() => {}), async () => { throw new TypeError("offline"); }]) {
      const { manager, api, onText } = dictation();
      api.load.mockImplementation(load);
      await manager.start(onText);
      expect(manager.getSnapshot()).toMatchObject({ phase: "recording", problem: null });
      await manager.finish();
      expect(onText).toHaveBeenCalledWith("Hello");
    }
  });

  it("keeps what was said when the server is slow to say that nothing can transcribe", async () => {
    vi.useFakeTimers();
    const { manager, api, recording, onText } = dictation();
    let answer: (value: VoiceSnapshot) => void = () => {};
    api.load.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await manager.start(onText);
    await vi.advanceTimersByTimeAsync(3_000);
    api.transcribe.mockRejectedValueOnce({ code: "voice.not_installed" });
    answer(snapshot({ ready: false }));
    await vi.advanceTimersByTimeAsync(0);
    expect(recording.cancel).not.toHaveBeenCalled();
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", setupOpen: true, problem: "not_installed", canRetry: true });
    await manager.retry();
    expect(onText).toHaveBeenCalledWith("Hello");
  });

  it("explains a blocked microphone", async () => {
    const { manager, onText } = dictation({ record: async () => { throw new MicrophoneError("denied"); } });
    await manager.start(onText);
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", problem: "denied", canRetry: false });
  });

  it("keeps trying on a bad connection, then sends as asked", async () => {
    vi.useFakeTimers();
    const { manager, api, recording, onText } = dictation();
    await manager.start(onText);
    for (const error of [new TypeError("offline"), { code: "voice.network" }, { code: "runtime.http_502" }, { code: "voice.failed" }, new TypeError("offline")]) {
      api.transcribe.mockRejectedValueOnce(error);
    }
    manager.finishAndSend({ target: "run", choice: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.getSnapshot()).toMatchObject({ phase: "transcribing", retries: 1, problem: null });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onText).toHaveBeenCalledTimes(1);
    expect(recording.finish).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", retries: 0, problem: null });
    expect(manager.takeSend()).toMatchObject({ target: "run" });
  });

  it.each([["voice.signed_out", "signed_out"], ["voice.limit", "limit"], ["runtime.http_401", "failed"]])("doesn't repeat a request refused with %s", async (code, problem) => {
    const { manager, api, onText } = dictation();
    await manager.start(onText);
    api.transcribe.mockClear();
    api.transcribe.mockRejectedValueOnce({ code });
    await manager.finish();
    expect(api.transcribe).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", problem, canRetry: true });
  });

  it("stops trying once cancelled", async () => {
    vi.useFakeTimers();
    const { manager, api, onText } = dictation();
    await manager.start(onText);
    api.transcribe.mockClear();
    api.transcribe.mockRejectedValue(new TypeError("offline"));
    const finishing = manager.finish();
    await vi.advanceTimersByTimeAsync(0);
    manager.cancel();
    await throughRetries(finishing);
    expect(api.transcribe).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", retries: 0, problem: null });
  });

  it("keeps a recording that couldn't be transcribed after every try", async () => {
    vi.useFakeTimers();
    const { manager, api, recording, onText } = dictation();
    await manager.start(onText);
    api.transcribe.mockClear();
    api.transcribe.mockRejectedValue(new TypeError("offline"));
    await throughRetries(manager.finish());
    expect(api.transcribe).toHaveBeenCalledTimes(1 + VOICE_RETRIES);
    expect(manager.getSnapshot()).toMatchObject({ problem: "unreachable", canRetry: true });
    api.transcribe.mockResolvedValue({ text: "Hello" });
    await manager.retry();
    expect(onText).toHaveBeenCalledWith("Hello");
    expect(recording.finish).toHaveBeenCalledTimes(1);
  });

  it("sends once when asked to while recording, after the text is in", async () => {
    const { manager, onText } = dictation();
    const send = { target: "run", choice: null };
    manager.finishAndSend(send);
    expect(manager.getSnapshot().send).toBeNull();
    await manager.start(onText);
    manager.finishAndSend(send);
    expect(manager.getSnapshot()).toMatchObject({ phase: "transcribing", send: { ready: false } });
    expect(manager.takeSend()).toBeNull();
    await vi.waitFor(() => expect(manager.getSnapshot().phase).toBe("idle"));
    expect(onText).toHaveBeenCalledWith("Hello");
    expect(manager.takeSend()).toMatchObject(send);
    expect(manager.takeSend()).toBeNull();
  });

  it.each([
    ["nothing was said", async () => ({ text: "" })],
    ["the text couldn't be made", async () => { throw { code: "voice.signed_out" }; }],
  ])("doesn't send when %s", async (_case, answer) => {
    const { manager, api, onText } = dictation();
    await manager.start(onText);
    api.transcribe.mockImplementationOnce(answer);
    manager.finishAndSend({ target: "run", choice: null });
    await vi.waitFor(() => expect(manager.getSnapshot().phase).toBe("idle"));
    expect(manager.getSnapshot().send).toBeNull();
    expect(manager.takeSend()).toBeNull();
  });

  it("drops the text of a cancelled recording, and releases the microphone on another server", async () => {
    const { manager, api, recording, onText } = dictation();
    await manager.start(onText);
    let answer: (value: { text: string }) => void = () => {};
    api.transcribe.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const finishing = manager.finish();
    await vi.waitFor(() => expect(api.transcribe).toHaveBeenCalledTimes(2));
    manager.cancel();
    answer({ text: "Too late" });
    await finishing;
    expect(onText).not.toHaveBeenCalled();
    await manager.start(onText);
    manager.configure({ viewing: "b", scope: "b", elsewhere: null, supported: true, api: api as unknown as Api });
    expect(recording.cancel).toHaveBeenCalled();
    expect(manager.getSnapshot()).toMatchObject({ phase: "idle", snapshot: null });
  });

  it("finishes a recording where it began before another server takes over transcribing", async () => {
    const { manager, connection, api, recording, onText } = dictation();
    const other = { load: vi.fn(async () => snapshot()), transcribe: vi.fn(async () => ({ text: "Other" })) };
    const next = { ...connection, scope: "serving", elsewhere: "MiniMax", api: other as unknown as Api };
    await manager.start(onText);
    manager.configure(next);
    expect(recording.cancel).not.toHaveBeenCalled();
    await manager.finish();
    expect(onText).toHaveBeenLastCalledWith("Hello");
    manager.configure(next);
    expect(manager.getSnapshot().elsewhere).toBe("MiniMax");
    api.transcribe.mockClear();
    await manager.start(onText);
    await manager.finish();
    expect(onText).toHaveBeenLastCalledWith("Other");
    expect(api.transcribe).not.toHaveBeenCalled();
  });

  it.each([
    ["", 0, "Hi", "Hi", 2],
    ["Fix this", 8, "now", "Fix this now", 12],
    ["Fix  please", 4, "it", "Fix it please", 6],
    ["Fix .", 4, "it", "Fix it.", 6],
  ])("inserts into %j at %i", (draft, cursor, text, command, commandCursor) => {
    expect(insertDictation(draft, cursor, text)).toEqual({ command, commandCursor });
  });
});

function liveCall(batches: LiveVoiceEvent[][], recording?: VoiceManager) {
  const peer = { offer: "v=0", accept: vi.fn(async () => {}), setMuted: vi.fn(), close: vi.fn() };
  let resume: () => void = () => {};
  const api = {
    startCall: vi.fn(async () => ({ callId: "c", sdp: "answer" })),
    callEvents: vi.fn(async (_input: { after: number }) => {
      if (batches.length === 0) await new Promise<void>((resolve) => { resume = resolve; });
      return { events: batches.shift() ?? [] };
    }),
    attachCall: vi.fn(async () => ({})),
    endCall: vi.fn(async () => ({})),
  };
  let lost: () => void = () => {};
  const manager = new LiveVoiceManager(async (onLost) => { lost = onLost; return peer; }, 1, recording);
  const connection = { scope: "a", api: api as unknown as Api, startsConversations: true };
  manager.configure({ ...connection, startConversation: null });
  return { manager, connection, api, peer, lose: () => lost(), more: (events: LiveVoiceEvent[]) => { batches.push(events); resume(); } };
}

describe("live voice", () => {
  it("clears stale silence on connecting, without discarding retryable dictation", async () => {
    const { manager, api, onText } = dictation();
    const call = liveCall([], manager);
    await manager.start(onText);
    api.transcribe.mockResolvedValueOnce({ text: "" });
    await manager.finish();
    expect(manager.getSnapshot().problem).toBe("nothing_heard");
    const start = call.manager.start("run", "queue");
    expect(call.manager.getSnapshot().phase).toBe("connecting");
    expect(manager.getSnapshot().problem).toBeNull();
    await start;
    call.manager.hangUp();
    expect(manager.getSnapshot().problem).toBeNull();

    await manager.start(onText);
    api.transcribe.mockRejectedValueOnce({ code: "voice.signed_out" });
    await manager.finish();
    await call.manager.start("run", "queue");
    call.manager.hangUp();
    await manager.retry();
    expect(onText).toHaveBeenCalledWith("Hello");
  });

  it("preserves overlapping captions and starts fresh on the next turn", async () => {
    const call = liveCall([[
      { seq: 1, type: "caption", role: "user", delta: "Hello" },
      { seq: 2, type: "delegating" },
      { seq: 3, type: "caption", role: "assistant", delta: "Got" },
      { seq: 4, type: "caption_done", role: "user", text: "Hello." },
      { seq: 5, type: "caption", role: "assistant", delta: " it." },
    ]]);
    await call.manager.start("run", "queue");
    await vi.waitFor(() => expect(call.manager.getSnapshot()).toMatchObject({ progress: "delegating", caption: { text: "Got it." } }));
    call.more([
      { seq: 6, type: "caption_done", role: "assistant", text: "Got it." },
      { seq: 7, type: "caption", role: "assistant", delta: "The answer" },
    ]);
    await vi.waitFor(() => expect(call.manager.getSnapshot().caption?.text).toBe("The answer"));
    call.manager.hangUp();
  });

  it("follows a call from request to answer to the end", async () => {
    const call = liveCall([[{ seq: 1, type: "caption", role: "user", delta: "Fix" }, { seq: 2, type: "caption", role: "user", delta: " it" }, { seq: 3, type: "request", text: "Fix it", delivered: true }]]);
    await call.manager.start("run", "steer");
    expect(call.peer.accept).toHaveBeenCalledWith("answer");
    await vi.waitFor(() => expect(call.manager.getSnapshot()).toMatchObject({ phase: "live", runId: "run", progress: "working", caption: { text: "Fix it" } }));
    call.more([{ seq: 4, type: "answer", partial: true }]);
    await vi.waitFor(() => expect(call.manager.getSnapshot().progress).toBe("partial_answer"));
    expect(call.api.callEvents.mock.lastCall?.[0]).toMatchObject({ after: 4 });
    call.more([{ seq: 5, type: "ended", reason: "closed" }]);
    await vi.waitFor(() => expect(call.manager.getSnapshot()).toMatchObject({ phase: "idle", problem: null }));
    expect(call.peer.close).toHaveBeenCalled();
    expect(call.api.endCall).not.toHaveBeenCalled();
  });

  it.each([[true, "new"], [false, null]])("starts a conversation for the first request (works: %s)", async (works, conversationId) => {
    const call = liveCall([]);
    const startConversation = vi.fn(() => ({ runId: "new", started: Promise.resolve(works) }));
    call.manager.configure({ ...call.connection, startConversation });
    await call.manager.start(null, "steer");
    // Opening another conversation meanwhile must not lose the new session's choices.
    call.manager.configure({ ...call.connection, startConversation: null });
    call.more([{ seq: 1, type: "start_conversation", text: "Build it" }]);
    await vi.waitFor(() => expect(call.api.attachCall).toHaveBeenCalledWith({ callId: "c", conversationId }));
    expect(startConversation).toHaveBeenCalledWith("Build it");
    expect(call.manager.getSnapshot().runId).toBe(conversationId);
  });

  it("reports rejected creation immediately and ignores a late creation after hangup", async () => {
    const call = liveCall([]);
    const late = Promise.withResolvers<boolean>();
    const startConversation = vi.fn()
      .mockImplementationOnce(() => ({ runId: "failed", started: Promise.reject(new Error("rejected")) }))
      .mockImplementationOnce(() => ({ runId: "late", started: late.promise }));
    call.manager.configure({ ...call.connection, startConversation });
    await call.manager.start(null, "steer");
    call.more([{ seq: 1, type: "start_conversation", text: "Build it" }]);
    await vi.waitFor(() => expect(call.api.attachCall).toHaveBeenCalledWith({ callId: "c", conversationId: null }));
    call.more([{ seq: 2, type: "start_conversation", text: "Try again" }]);
    await vi.waitFor(() => expect(call.manager.getSnapshot().runId).toBe("late"));
    call.manager.hangUp();
    late.resolve(true);
    await Promise.resolve();
    expect(call.api.attachCall).toHaveBeenCalledTimes(1);
  });

  it("mutes, hangs up and ignores the call from then on", async () => {
    const call = liveCall([]);
    await call.manager.start("run", "steer");
    call.manager.toggleMute();
    expect(call.peer.setMuted).toHaveBeenCalledWith(true);
    call.manager.hangUp();
    expect(call.api.endCall).toHaveBeenCalledWith({ callId: "c" });
    call.more([{ seq: 1, type: "caption", role: "user", delta: "late" }]);
    await Promise.resolve();
    expect(call.manager.getSnapshot()).toMatchObject({ phase: "idle", caption: null });
  });

  it("ends a call that was hung up while connecting", async () => {
    const call = liveCall([]);
    let connect: (value: { callId: string; sdp: string }) => void = () => {};
    call.api.startCall.mockReturnValueOnce(new Promise((resolve) => { connect = resolve; }));
    const starting = call.manager.start("run", "steer");
    await vi.waitFor(() => expect(call.api.startCall).toHaveBeenCalled());
    call.manager.hangUp();
    connect({ callId: "late", sdp: "x" });
    await starting;
    expect(call.api.endCall).toHaveBeenCalledWith({ callId: "late" });
    expect(call.manager.getSnapshot().phase).toBe("idle");
  });

  it("explains a sign-in problem and a lost connection", async () => {
    const call = liveCall([]);
    call.api.startCall.mockRejectedValueOnce({ code: "voice.signed_out", message: "" });
    await call.manager.start("run", "steer");
    expect(call.manager.getSnapshot()).toMatchObject({ phase: "idle", problem: "signed_out" });
    await call.manager.start("run", "steer");
    call.lose();
    expect(call.manager.getSnapshot()).toMatchObject({ phase: "idle", problem: "network" });
  });
});
