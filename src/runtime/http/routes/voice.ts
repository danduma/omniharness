import { errorResponse } from "@/server/api-errors";
import { requireApiSession } from "@/server/auth/guards";
import { VoiceError } from "@/server/voice/failure";
import { getVoiceService } from "@/server/voice/service";
import type { OmniHttpHandler } from "@/runtime/http/registry";
import { LIVE_AUDIO_STAGES, isVoiceEngineId, isVoiceModelId, type LiveVoiceStart, type VoiceAction, type VoiceFailure } from "@/shared/voice";

const NO_STORE = { "cache-control": "no-store" };
// Ten minutes of 16 kHz 16-bit audio is 19 MB.
const MAX_RECORDING_BYTES = 20 * 1024 * 1024;
// Offers are a few kilobytes.
const MAX_SDP_CHARS = 64 * 1024;

const STATUS: Partial<Record<VoiceFailure, number>> = { not_installed: 409, signed_out: 409, codex_missing: 409, unsupported: 400, limit: 429 };

function failed(error: unknown, action: string) {
  if (error instanceof VoiceError) {
    return Response.json({ error: { code: `voice.${error.failure}`, message: error.message } }, { status: STATUS[error.failure] ?? 502, headers: NO_STORE });
  }
  return errorResponse(error, { status: 500, source: "Voice", action });
}

function refused(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status, headers: NO_STORE });
}

function readAction(body: unknown): VoiceAction | null {
  const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
  if (input.action === "select") return isVoiceEngineId(input.engine) ? { action: "select", engine: input.engine } : null;
  if (input.action === "download" || input.action === "cancel_download" || input.action === "remove") {
    return isVoiceModelId(input.model) ? { action: input.action, model: input.model } : null;
  }
  return null;
}

/** Null means there is none; undefined that the body doesn't say. */
function readConversationId(input: Record<string, unknown>) {
  if (input.conversationId === null) return null;
  return typeof input.conversationId === "string" && input.conversationId.trim() ? input.conversationId.trim() : undefined;
}

function readStart(body: unknown): LiveVoiceStart | null {
  const input = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const conversationId = readConversationId(input);
  if (conversationId === undefined) return null;
  if (typeof input.sdp !== "string" || !input.sdp.startsWith("v=0") || input.sdp.length > MAX_SDP_CHARS) return null;
  return { conversationId, sdp: input.sdp, busyAction: input.busyAction === "queue" ? "queue" : "steer" };
}

/** GET /api/voice → engine, models and downloads. POST runs one VoiceAction. */
export const handleVoiceRequest: OmniHttpHandler = async (request) => {
  const action = request.method === "GET" ? "Load voice settings" : "Change voice settings";
  try {
    const auth = await requireApiSession(request, { source: "Voice", action, enforceSameOrigin: request.method === "POST" });
    if (auth.response) return auth.response;
    const service = getVoiceService();
    if (request.method === "POST") {
      const change = readAction(await request.json().catch(() => null));
      if (!change) return refused(400, "voice.invalid_action", "Unknown voice action.");
      await service.act(change);
    }
    return Response.json(await service.snapshot(), { headers: NO_STORE });
  } catch (error) {
    return failed(error, action);
  }
};

/** POST /api/voice/transcriptions: a WAV in `audio` → { text }. Without one, only warms up the engine. */
export const handleVoiceTranscriptionRequest: OmniHttpHandler = async (request) => {
  const action = "Transcribe a recording";
  try {
    const auth = await requireApiSession(request, { source: "Voice", action, enforceSameOrigin: true });
    if (auth.response) return auth.response;
    if (Number(request.headers.get("content-length") ?? 0) > MAX_RECORDING_BYTES + 4_096) return refused(413, "voice.limit", "The recording is too long.");
    const audio = (await request.formData().catch(() => null))?.get("audio");
    if (!(audio instanceof File)) {
      await getVoiceService().prepare();
      return Response.json({ text: "" }, { headers: NO_STORE });
    }
    if (audio.size > MAX_RECORDING_BYTES) return refused(413, "voice.limit", "The recording is too long.");
    return Response.json({ text: await getVoiceService().transcribe(new Uint8Array(await audio.arrayBuffer())) }, { headers: NO_STORE });
  } catch (error) {
    return failed(error, action);
  }
};

/** POST /api/voice/calls: a WebRTC offer → { callId, sdp }. */
export const handleVoiceCallsRequest: OmniHttpHandler = async (request) => {
  const action = "Start a voice call";
  try {
    const auth = await requireApiSession(request, { source: "Voice", action, enforceSameOrigin: true });
    if (auth.response) return auth.response;
    const start = readStart(await request.json().catch(() => null));
    if (!start) return refused(400, "voice.invalid_call", "The voice call request is incomplete.");
    return Response.json(await getVoiceService().startCall(start), { headers: NO_STORE });
  } catch (error) {
    return failed(error, action);
  }
};

/**
 * GET /api/voice/calls/:id?after=seq waits for events. DELETE hangs up. POST
 * { conversationId } answers `start_conversation`; null means it failed. POST { timing } reports a WebRTC audio boundary.
 */
export const handleVoiceCallRequest: OmniHttpHandler = async (request, context) => {
  const action = request.method === "GET" ? "Follow a voice call" : request.method === "POST" ? "Update a voice call" : "End a voice call";
  try {
    const auth = await requireApiSession(request, { source: "Voice", action, enforceSameOrigin: request.method !== "GET" });
    if (auth.response) return auth.response;
    const call = getVoiceService().call(context.params?.id ?? "");
    if (!call) return refused(404, "voice.call_not_found", "This voice call has ended.");
    if (request.method === "POST") {
      const body: unknown = await request.json().catch(() => null);
      if (body && typeof body === "object" && "timing" in body) {
        const timing = body.timing as { stage?: unknown; agoMs?: unknown } | null;
        const stage = LIVE_AUDIO_STAGES.find(value => value === timing?.stage);
        if (!stage || !timing
          || typeof timing.agoMs !== "number" || !Number.isInteger(timing.agoMs) || timing.agoMs < 0 || timing.agoMs > 60_000) {
          return refused(400, "voice.invalid_call", "Invalid voice timing.");
        }
        call.recordTiming({ stage, agoMs: timing.agoMs });
        return Response.json({ ok: true }, { headers: NO_STORE });
      }
      const conversationId = body && typeof body === "object" ? readConversationId(body as Record<string, unknown>) : undefined;
      if (conversationId === undefined) return refused(400, "voice.invalid_call", "The voice call request is incomplete.");
      await call.conversationStarted(conversationId);
      return Response.json({ ok: true }, { headers: NO_STORE });
    }
    if (request.method === "DELETE") {
      await call.end("stopped");
      return Response.json({ ok: true }, { headers: NO_STORE });
    }
    const after = Number.parseInt(new URL(request.url).searchParams.get("after") ?? "0", 10);
    return Response.json({ events: await call.eventsAfter(Number.isFinite(after) ? after : 0, request.signal) }, { headers: NO_STORE });
  } catch (error) {
    return failed(error, action);
  }
};
