import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OmniHttpHandler } from "@/runtime/http/registry";

const mocks = vi.hoisted(() => ({
  session: vi.fn(async (_request: Request, _options: unknown): Promise<{ response: Response | null }> => ({ response: null })),
  service: { snapshot: vi.fn(async () => ({ engine: "parakeet-v3" })), act: vi.fn(async () => {}), prepare: vi.fn(async () => {}), transcribe: vi.fn(async (_audio: Uint8Array) => "Hello"), startCall: vi.fn(async () => ({ callId: "c", sdp: "a" })), call: vi.fn() },
}));
vi.mock("@/server/auth/guards", () => ({ requireApiSession: mocks.session }));
vi.mock("@/server/voice/service", () => ({ getVoiceService: () => mocks.service }));

import { VoiceError } from "@/server/voice/failure";
import { handleVoiceCallRequest, handleVoiceCallsRequest, handleVoiceRequest, handleVoiceTranscriptionRequest } from "@/runtime/http/routes/voice";

const context = { params: { id: "c" } } as unknown as Parameters<OmniHttpHandler>[1];
const post = (handler: OmniHttpHandler, body: BodyInit) => handler(new Request("http://localhost/api/voice", { method: "POST", body }), context);
const recording = (part?: Blob) => { const form = new FormData(); if (part) form.append("audio", part, "a.wav"); else form.append("prepare", "true"); return form; };
beforeEach(() => { vi.clearAllMocks(); });

describe("/api/voice", () => {
  it("needs a session everywhere", async () => {
    for (const handler of [handleVoiceRequest, handleVoiceTranscriptionRequest, handleVoiceCallsRequest, handleVoiceCallRequest]) {
      mocks.session.mockResolvedValueOnce({ response: new Response(null, { status: 401 }) });
      expect((await post(handler, "{}")).status).toBe(401);
    }
    expect(mocks.service.act).not.toHaveBeenCalled();
  });

  it.each([null, { action: "download", model: "../x" }, { action: "select", engine: "x" }, { action: "nope" }])("refuses %j", async (body) => {
    expect((await post(handleVoiceRequest, JSON.stringify(body))).status).toBe(400);
  });

  it("runs an action and answers with the new state", async () => {
    const response = await post(handleVoiceRequest, JSON.stringify({ action: "select", engine: "chatgpt" }));
    expect(await response.json()).toEqual({ engine: "parakeet-v3" });
    expect(mocks.service.act).toHaveBeenCalledWith({ action: "select", engine: "chatgpt" });
  });

  it("transcribes a recording, or only gets ready without one", async () => {
    expect(await (await post(handleVoiceTranscriptionRequest, recording(new Blob([new Uint8Array(5)])))).json()).toEqual({ text: "Hello" });
    expect(mocks.service.transcribe.mock.calls[0][0]).toHaveLength(5);
    await post(handleVoiceTranscriptionRequest, recording());
    expect(mocks.service.prepare).toHaveBeenCalledTimes(1);
    expect((await post(handleVoiceTranscriptionRequest, recording(new Blob([new Uint8Array(21 * 1024 * 1024)])))).status).toBe(413);
  });

  it("names the failure", async () => {
    mocks.service.transcribe.mockRejectedValueOnce(new VoiceError("not_installed", "x"));
    const response = await post(handleVoiceTranscriptionRequest, recording(new Blob(["x"])));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "voice.not_installed" } });
  });

  it("only accepts bounded browser audio timings and never forwards content", async () => {
    const call = { recordTiming: vi.fn(), conversationStarted: vi.fn() };
    const report = async (timing: unknown) => {
      mocks.service.call.mockReturnValueOnce(call);
      return (await post(handleVoiceCallRequest, JSON.stringify({ timing }))).status;
    };
    expect(await report({ stage: "input_quiet", agoMs: 125, text: "private" })).toBe(200);
    expect(await report({ stage: "playback_started", agoMs: 0 })).toBe(200);
    expect(await report({ stage: "delivered", agoMs: 10 })).toBe(400);
    expect(await report({ stage: "playback_started", agoMs: -1 })).toBe(400);
    expect(call.recordTiming.mock.calls).toEqual([[{ stage: "input_quiet", agoMs: 125 }], [{ stage: "playback_started", agoMs: 0 }]]);
    expect(call.conversationStarted).not.toHaveBeenCalled();
  });

  it("checks a call before starting it, and reports one that has ended", async () => {
    expect((await post(handleVoiceCallsRequest, JSON.stringify({ conversationId: "r", sdp: "nope" }))).status).toBe(400);
    expect((await post(handleVoiceCallsRequest, JSON.stringify({ conversationId: "r", sdp: "v=0" }))).status).toBe(200);
    expect(mocks.service.startCall).toHaveBeenCalledWith({ conversationId: "r", sdp: "v=0", busyAction: "steer" });
    expect((await post(handleVoiceCallsRequest, JSON.stringify({ sdp: "v=0" }))).status).toBe(400);
    expect((await post(handleVoiceCallsRequest, JSON.stringify({ conversationId: null, sdp: "v=0" }))).status).toBe(200);
    expect((await handleVoiceCallRequest(new Request("http://localhost/api/voice/calls/c?after=0"), context)).status).toBe(404);
  });
});
