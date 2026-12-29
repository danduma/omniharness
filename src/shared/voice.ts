/** Setting that holds the transcription engine people picked. */
export const VOICE_ENGINE_SETTING = "VOICE_TRANSCRIPTION_ENGINE";

/** Speech models OmniHarness can download and run on the runner's computer. */
export const VOICE_MODEL_IDS = ["parakeet-v3", "sense-voice", "whisper-turbo"] as const;

export type VoiceModelId = typeof VOICE_MODEL_IDS[number];

/** What turns speech into text: a local model, or ChatGPT through the Codex sign-in. */
export type VoiceEngineId = VoiceModelId | "chatgpt";

export const DEFAULT_VOICE_ENGINE: VoiceEngineId = "parakeet-v3";

export function isVoiceModelId(value: unknown): value is VoiceModelId {
  return typeof value === "string" && (VOICE_MODEL_IDS as readonly string[]).includes(value);
}

export function isVoiceEngineId(value: unknown): value is VoiceEngineId {
  return value === "chatgpt" || isVoiceModelId(value);
}

/** Why something didn't work. The interface owns the wording. */
export type VoiceFailure =
  | "network"
  | "disk_full"
  | "corrupt"
  | "permission"
  | "not_installed"
  | "unsupported"
  | "signed_out"
  | "codex_missing"
  | "limit"
  | "failed";

export type VoiceModelInfo = {
  id: VoiceModelId;
  sizeBytes: number;
  installed: boolean;
  /** Set while downloading. */
  downloadedBytes: number | null;
  failure: VoiceFailure | null;
};

export type VoiceSnapshot = {
  engine: VoiceEngineId;
  /** Whether the chosen engine can transcribe now, or why it can't. */
  ready: boolean;
  /** Null until the Codex sign-in has been looked up. */
  chatgptSignedIn: boolean | null;
  models: VoiceModelInfo[];
};

export type VoiceAction =
  | { action: "select"; engine: VoiceEngineId }
  | { action: "download"; model: VoiceModelId }
  | { action: "cancel_download"; model: VoiceModelId }
  | { action: "remove"; model: VoiceModelId };

/** Recordings are 16 kHz mono 16-bit WAV: what every engine takes. */
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_MAX_RECORDING_SECONDS = 10 * 60;

export type LiveVoiceEndReason = "stopped" | "replaced" | "abandoned" | "closed" | "failed";

/** Browser estimates relative to the report time, without client/server clock synchronization. */
export const LIVE_AUDIO_STAGES = ["input_quiet", "local_cue", "playback_started"] as const;
export type LiveVoiceTiming = { stage: typeof LIVE_AUDIO_STAGES[number]; agoMs: number };

export type LiveVoiceEvent = { seq: number } & (
  | { type: "caption"; role: "user" | "assistant"; delta: string }
  | { type: "caption_done"; role: "user" | "assistant"; text: string }
  | { type: "delegating" }
  /** The first request of a call without a conversation: the client creates one for it and reports back. */
  | { type: "start_conversation"; text: string }
  /** A spoken request reached the conversation, or couldn't. */
  | { type: "request"; text: string; delivered: boolean }
  /** The agent finished; `partial` means only the start of its answer is read aloud. */
  | { type: "answer"; partial: boolean }
  | { type: "ended"; reason: LiveVoiceEndReason; detail?: string }
);

/** Without a conversation, the first spoken request starts one. */
export type LiveVoiceStart = { conversationId: string | null; sdp: string; busyAction: "steer" | "queue" };
