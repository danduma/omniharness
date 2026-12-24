import { StateManager } from "@/lib/state-manager";
import type { RuntimeAPIs } from "@/runtime-api/types";
import type { LiveVoiceEvent } from "@/shared/voice";
import { openMicrophone } from "./recorder";
import { voiceProblem, type VoiceProblem } from "./VoiceManager";

const ICE_WAIT_MS = 2_000;
const POLL_FAILURES_ALLOWED = 5;

export type LiveVoiceState = {
  phase: "idle" | "connecting" | "live";
  /** The conversation the call belongs to. */
  runId: string | null;
  muted: boolean;
  caption: { role: "user" | "assistant"; text: string } | null;
  /** `working` from a delivered request until the agent answers. */
  progress: "working" | "undelivered" | "partial_answer" | null;
  problem: VoiceProblem | null;
};

/** The audio side of a call: microphone in, ChatGPT's voice out. */
export interface VoicePeer {
  offer: string;
  accept(answer: string): Promise<void>;
  setMuted(muted: boolean): void;
  close(): void;
}

type Connection = { scope: string; api: RuntimeAPIs["voice"] };

const initialState = (): LiveVoiceState => ({ phase: "idle", runId: null, muted: false, caption: null, progress: null, problem: null });

export async function openVoicePeer(onLost: () => void): Promise<VoicePeer> {
  const microphone = await openMicrophone();
  const peer = new RTCPeerConnection();
  const speaker = new Audio();
  const close = () => {
    peer.close();
    microphone.getTracks().forEach((track) => track.stop());
    speaker.srcObject = null;
  };
  try {
    speaker.autoplay = true;
    peer.addEventListener("track", (event) => { speaker.srcObject = event.streams[0] ?? new MediaStream([event.track]); });
    peer.addEventListener("connectionstatechange", () => { if (peer.connectionState === "failed") onLost(); });
    microphone.getTracks().forEach((track) => peer.addTrack(track, microphone));
    // ChatGPT expects its events channel in the offer.
    peer.createDataChannel("oai-events", { ordered: true });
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

  constructor(
    private readonly openPeer: (onLost: () => void) => Promise<VoicePeer> = openVoicePeer,
    private readonly retryDelayMs = 1_000,
  ) {
    super(initialState());
  }

  /** Safe to call while rendering. Moving to another server hangs up. */
  configure(connection: Connection) {
    const changed = this.connection !== null && this.connection.scope !== connection.scope;
    if (changed) {
      this.release();
      this.update(initialState(), false);
    }
    this.connection = connection;
  }

  async start(runId: string, busyAction: "steer" | "queue") {
    if (this.getSnapshot().phase !== "idle" || !this.connection) return;
    const { api } = this.connection;
    const attempt = ++this.attempt;
    this.update({ ...initialState(), phase: "connecting", runId });
    try {
      const peer = await this.openPeer(() => { if (attempt === this.attempt) this.finish("network"); });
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
        this.setKey("caption", (caption) => ({ role: event.role, text: (caption?.role === event.role ? caption.text : "") + event.delta }));
        return;
      case "caption_done":
        if (event.text) this.setKey("caption", { role: event.role, text: event.text });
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

  private finish(problem: VoiceProblem | null) {
    this.release();
    this.update({ ...initialState(), problem });
  }

  private release() {
    this.attempt += 1;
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
