import { StateManager } from "@/lib/state-manager";
import type { RuntimeAPIs } from "@/runtime-api/types";
import type { LiveVoiceEvent, LiveVoiceTiming } from "@/shared/voice";
import { monitorCallAudio } from "./live-audio-timing";
import { openMicrophone } from "./recorder";
import { voiceManager, voiceProblem, type VoiceManager, type VoiceProblem } from "./VoiceManager";

const ICE_WAIT_MS = 2_000;
const POLL_FAILURES_ALLOWED = 5;

export type LiveVoiceState = {
  phase: "idle" | "connecting" | "live";
  /** The conversation the call belongs to; null until the first request of a new one. */
  runId: string | null;
  muted: boolean;
  caption: { role: "user" | "assistant"; text: string } | null;
  /** `working` from a delivered request until the agent answers. */
  progress: "delegating" | "working" | "undelivered" | "partial_answer" | null;
  problem: VoiceProblem | null;
  /** False on runners that can only call into an existing conversation. */
  startsConversations: boolean;
};

/** The audio side of a call: microphone in, ChatGPT's voice out. */
export interface VoicePeer {
  offer: string;
  accept(answer: string): Promise<void>;
  setMuted(muted: boolean): void;
  close(): void;
}

/** Creates a conversation from a spoken request, as if it had been typed and sent. */
export type StartVoiceConversation = (text: string) => { runId: string; started: Promise<boolean> };

type Connection = {
  scope: string;
  api: RuntimeAPIs["voice"];
  startsConversations: boolean;
  /** Null while another conversation is open; the last one given on the new-session screen stays in use. */
  startConversation: StartVoiceConversation | null;
};

const initialState = (startsConversations: boolean): LiveVoiceState => ({ startsConversations, phase: "idle", runId: null, muted: false, caption: null, progress: null, problem: null });

type TimingListener = (timing: LiveVoiceTiming) => void;

export async function openVoicePeer(onLost: () => void, report: TimingListener): Promise<VoicePeer> {
  const microphone = await openMicrophone();
  const peer = new RTCPeerConnection();
  const speaker = new Audio();
  let monitor: ReturnType<typeof monitorCallAudio> | undefined;
  const close = () => {
    monitor?.close();
    peer.close();
    microphone.getTracks().forEach((track) => track.stop());
    speaker.srcObject = null;
  };
  try {
    speaker.autoplay = true;
    peer.addEventListener("track", (event) => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      speaker.srcObject = stream;
      monitor?.listen(stream);
    });
    peer.addEventListener("connectionstatechange", () => { if (peer.connectionState === "failed") onLost(); });
    microphone.getTracks().forEach((track) => peer.addTrack(track, microphone));
    // ChatGPT expects its events channel in the offer.
    const events = peer.createDataChannel("oai-events", { ordered: true });
    try {
      monitor = monitorCallAudio(microphone, events, report);
    } catch {
      // WebRTC can still run when Web Audio is unavailable.
    }
    await peer.setLocalDescription(await peer.createOffer());
    if (peer.iceGatheringState !== "complete") {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ICE_WAIT_MS);
        peer.addEventListener("icegatheringstatechange", () => {
          if (peer.iceGatheringState !== "complete") return;
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return {
      offer: peer.localDescription?.sdp ?? "",
      accept: (sdp) => peer.setRemoteDescription({ type: "answer", sdp }),
      setMuted: (muted) => microphone.getAudioTracks().forEach((track) => { track.enabled = !muted; }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/** A spoken conversation with the agent of one conversation. */
export class LiveVoiceManager extends StateManager<LiveVoiceState> {
  private connection: Connection | null = null;
  private peer: VoicePeer | null = null;
  private callId: string | null = null;
  private polling: AbortController | null = null;
  private attempt = 0;
  private readonly transcripts = { user: "", assistant: "" };

  constructor(
    private readonly openPeer: (onLost: () => void, report: TimingListener) => Promise<VoicePeer> = openVoicePeer,
    private readonly retryDelayMs = 1_000,
    private readonly dictation: VoiceManager = voiceManager,
  ) {
    super(initialState(false));
  }

  /** Safe to call while rendering. Moving to another server hangs up. */
  configure(connection: Connection) {
    const changed = this.connection !== null && this.connection.scope !== connection.scope;
    if (changed) {
      this.release();
      this.update(initialState(connection.startsConversations), false);
    }
    this.setKey("startsConversations", connection.startsConversations, false);
    this.connection = { ...connection, startConversation: connection.startConversation ?? (changed ? null : this.connection?.startConversation ?? null) };
  }

  /** Without a conversation, the first thing asked for starts one. */
  async start(runId: string | null, busyAction: "steer" | "queue") {
    if (this.getSnapshot().phase !== "idle" || !this.connection) return;
    const dictation = this.dictation.getSnapshot();
    if (dictation.phase !== "idle") return;
    // Keep an unsent recording available to retry once the call ends.
    if (dictation.problem && !dictation.canRetry) this.dictation.cancel();
    const { api } = this.connection;
    const attempt = ++this.attempt;
    this.update({ ...initialState(this.connection.startsConversations), phase: "connecting", runId });
    try {
      const peer = await this.openPeer(
        () => { if (attempt === this.attempt) this.finish("network"); },
        timing => {
          if (attempt !== this.attempt || !this.callId) return;
          void api.reportCallTiming({ callId: this.callId, timing }).catch(() => {});
        },
      );
      if (attempt !== this.attempt) return peer.close();
      this.peer = peer;
      const { callId, sdp } = await api.startCall({ conversationId: runId, sdp: peer.offer, busyAction });
      if (attempt !== this.attempt) {
        // Hung up while it was connecting.
        void api.endCall({ callId }).catch(() => {});
        return;
      }
      this.callId = callId;
      await peer.accept(sdp);
      if (attempt !== this.attempt) return;
      this.setKey("phase", "live");
      void this.follow(api, callId, attempt);
    } catch (error) {
      if (attempt === this.attempt) this.finish(voiceProblem(error));
    }
  }

  toggleMute() {
    const muted = !this.getSnapshot().muted;
    this.peer?.setMuted(muted);
    this.setKey("muted", muted);
  }

  hangUp() {
    this.finish(null);
  }

  dismissProblem() {
    this.setKey("problem", null);
  }

  private async follow(api: Connection["api"], callId: string, attempt: number) {
    const polling = this.polling = new AbortController();
    let after = 0;
    let failures = 0;
    while (attempt === this.attempt) {
      try {
        const { events } = await api.callEvents({ callId, after }, { signal: polling.signal });
        failures = 0;
        for (const event of events) {
          if (attempt !== this.attempt) return;
          after = event.seq;
          this.apply(event);
        }
      } catch (error) {
        if (attempt !== this.attempt) return;
        failures += 1;
        if (failures > POLL_FAILURES_ALLOWED || (error as { code?: unknown } | null)?.code === "voice.call_not_found") {
          this.finish(voiceProblem(error));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      }
    }
  }

  private apply(event: LiveVoiceEvent) {
    switch (event.type) {
      case "caption":
        this.transcripts[event.role] += event.delta;
        this.setKey("caption", { role: event.role, text: this.transcripts[event.role] });
        return;
      case "caption_done":
        this.transcripts[event.role] = "";
        // A final user transcript often arrives after the reply has begun.
        if (event.text && !this.transcripts[event.role === "user" ? "assistant" : "user"]) {
          this.setKey("caption", { role: event.role, text: event.text });
        }
        return;
      case "start_conversation":
        void this.startConversation(event.text);
        return;
      case "delegating":
        this.setKey("progress", "delegating");
        return;
      case "request":
        this.setKey("progress", event.delivered ? "working" : "undelivered");
        return;
      case "answer":
        this.setKey("progress", event.partial ? "partial_answer" : null);
        return;
      case "ended":
        this.callId = null;
        this.finish(event.reason === "failed" ? "failed" : null);
    }
  }

  private async startConversation(text: string) {
    const { attempt, callId, connection } = this;
    if (!connection || !callId) return;
    let conversationId: string | null = null;
    try {
      const created = connection.startConversation?.(text);
      if (created) {
        this.setKey("runId", created.runId);
        if (await created.started) conversationId = created.runId;
      }
    } catch {
      // A rejected creation must also settle the server's pending handoff.
      conversationId = null;
    }
    if (attempt !== this.attempt) return;
    this.setKey("runId", conversationId);
    await connection.api.attachCall({ callId, conversationId }).catch(() => {});
  }

  private finish(problem: VoiceProblem | null) {
    this.release();
    this.update({ ...initialState(this.getSnapshot().startsConversations), problem });
  }

  private release() {
    this.attempt += 1;
    this.transcripts.user = this.transcripts.assistant = "";
    this.polling?.abort();
    this.polling = null;
    this.peer?.close();
    this.peer = null;
    // Best effort: the server also ends calls nobody follows any more.
    if (this.callId) void this.connection?.api.endCall({ callId: this.callId }).catch(() => {});
    this.callId = null;
  }
}

export const liveVoiceManager = new LiveVoiceManager();
