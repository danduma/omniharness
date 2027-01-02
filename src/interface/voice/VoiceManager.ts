import { StateManager } from "@/lib/state-manager";
import type { RuntimeAPIs } from "@/runtime-api/types";
import { VOICE_MAX_RECORDING_SECONDS, type VoiceAction, type VoiceFailure, type VoiceSnapshot } from "@/shared/voice";
import { MicrophoneError, startRecording, type MicrophoneFailure, type Recording } from "./recorder";

const TICK_MS = 100;
const BUSY_POLL_MS = 1_000;
const IDLE_POLL_MS = 30_000;
/** Pauses between tries of a transcription: about two minutes of a bad connection. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
export const VOICE_RETRIES = RETRY_DELAYS_MS.length;

export type VoiceProblem = VoiceFailure | MicrophoneFailure | "nothing_heard" | "unreachable";

/** Send was pressed during dictation: what to do with the message once the text is in it. */
export type SendAfterDictation = {
  /** The conversation or new session it was pressed in. */
  target: string;
  choice: "steer" | "queue" | "alternate" | null;
};

export type VoiceState = {
  /** Whether the server being viewed has voice at all. */
  supported: boolean;
  /** The name of the server that transcribes, when it isn't the one being viewed. */
  elsewhere: string | null;
  /** Null until loaded, and for servers without voice. */
  snapshot: VoiceSnapshot | null;
  settingsProblem: VoiceProblem | null;
  /** The window that asks how to transcribe before the first recording. */
  setupOpen: boolean;
  phase: "idle" | "starting" | "recording" | "transcribing";
  seconds: number;
  level: number;
  send: (SendAfterDictation & { ready: boolean }) | null;
  /** Which automatic retry of the transcription this is; 0 on the first try. */
  retries: number;
  problem: VoiceProblem | null;
  /** A recording that couldn't be transcribed is kept for another try. */
  canRetry: boolean;
};

type Connection = {
  /** The server being viewed, whose conversations the text is for. */
  viewing: string;
  /** The server that transcribes. */
  scope: string;
  elsewhere: string | null;
  supported: boolean;
  api: RuntimeAPIs["voice"];
};

const initialState = (supported = false, elsewhere: string | null = null): VoiceState => ({
  supported, elsewhere,
  snapshot: null, settingsProblem: null, setupOpen: false, phase: "idle", seconds: 0, level: 0, send: null, retries: 0, problem: null, canRetry: false,
});

/** Names what went wrong from the error a request or the microphone gave. */
export function voiceProblem(error: unknown): VoiceProblem {
  if (error instanceof MicrophoneError) return error.failure;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return "unreachable";
  const name = code.startsWith("voice.") ? code.slice("voice.".length) : "";
  const known: VoiceProblem[] = ["network", "disk_full", "corrupt", "permission", "not_installed", "unsupported", "signed_out", "codex_missing", "limit"];
  return known.find((problem) => problem === name) ?? "failed";
}

/** Whether the same recording may well go through later: no answer, or one that isn't about the request itself. */
function isPassing(error: unknown) {
  const problem = voiceProblem(error);
  if (problem === "unreachable" || problem === "network") return true;
  const { code } = error as { code: string };
  return problem === "failed" && !/^runtime\.(http_4\d\d|redirect_refused)$/.test(code);
}

/** Speech to text: the server's engines, and the recording being made for the composer. */
export class VoiceManager extends StateManager<VoiceState> {
  private connection: Connection | null = null;
  private recording: Recording | null = null;
  private kept: Blob | null = null;
  private onText: ((text: string) => void) | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private poll: ReturnType<typeof setTimeout> | null = null;
  private watchers = 0;
  /** Counts up whenever earlier work stops mattering: another server, a cancelled recording. */
  private attempt = 0;

  constructor(private readonly record: () => Promise<Recording> = startRecording) {
    super(initialState());
  }

  /** Safe to call while rendering: a new server's state replaces the old one without notifying. */
  configure(connection: Connection) {
    const previous = this.connection;
    const moved = previous?.viewing !== connection.viewing;
    const changed = moved || previous?.scope !== connection.scope || previous.supported !== connection.supported;
    // What is being dictated stays with the server it began with; a later render switches over.
    if (changed && !moved && (this.getSnapshot().phase !== "idle" || this.kept)) return;
    this.connection = connection;
    if (!changed) {
      this.setKey("elsewhere", connection.elsewhere, false);
      return;
    }
    this.discard();
    this.update(initialState(connection.supported, connection.elsewhere), false);
  }

  /** Keeps the snapshot current while something shows it. */
  watch(): () => void {
    this.watchers += 1;
    void this.refresh();
    return () => {
      this.watchers -= 1;
      if (this.watchers === 0 && this.poll) clearTimeout(this.poll);
    };
  }

  async refresh() {
    if (!this.connection?.supported) return;
    await this.exchange((api) => api.load());
  }

  act(action: VoiceAction) {
    return this.exchange((api) => api.act(action));
  }

  setSetupOpen(setupOpen: boolean) {
    this.setKey("setupOpen", setupOpen);
  }

  async start(onText: (text: string) => void) {
    if (this.getSnapshot().phase !== "idle" || !this.connection) return;
    const attempt = ++this.attempt;
    const { api } = this.connection;
    this.kept = null;
    this.onText = onText;
    this.patch({ phase: "starting", send: null, retries: 0, problem: null, canRetry: false, seconds: 0, level: 0 });
    // The microphone never waits for the server, which may be slow or away.
    const opening = this.record();
    void this.checkReady(attempt);
    // Only a head start: the transcription itself reports what's wrong.
    void api.transcribe(null).catch(() => {});
    try {
      const recording = await opening;
      if (attempt !== this.attempt) {
        recording.cancel();
        return;
      }
      this.recording = recording;
    } catch (error) {
      if (attempt === this.attempt) this.patch({ phase: "idle", problem: voiceProblem(error) });
      return;
    }
    const startedAt = Date.now();
    this.patch({ phase: "recording" });
    this.ticker = setInterval(() => {
      const seconds = Math.floor((Date.now() - startedAt) / 1000);
      this.patch({ seconds, level: this.recording?.level() ?? 0 });
      if (seconds >= VOICE_MAX_RECORDING_SECONDS) void this.finish();
    }, TICK_MS);
  }

  /** Asks for a setup when nothing can transcribe. Checked every time: the engine may have been changed or deleted elsewhere. */
  private async checkReady(attempt: number) {
    await this.refresh();
    const { snapshot, settingsProblem, phase, seconds } = this.getSnapshot();
    if (attempt !== this.attempt || phase === "idle" || settingsProblem || snapshot?.ready !== false) return;
    // After a slow answer something has been said already: keep it for after the setup.
    if (phase === "starting" || (phase === "recording" && seconds === 0)) this.cancel();
    else void this.finish();
    this.setSetupOpen(true);
  }

  async finish() {
    const { recording, attempt } = this;
    if (!recording || this.getSnapshot().phase !== "recording") return;
    this.stopTicker();
    this.recording = null;
    this.patch({ phase: "transcribing", level: 0 });
    try {
      const audio = await recording.finish();
      if (attempt !== this.attempt) return;
      this.kept = audio;
      await this.transcribe();
    } catch (error) {
      if (attempt === this.attempt) this.patch({ phase: "idle", send: null, problem: voiceProblem(error) });
    }
  }

  /** Ends the recording and has the composer send the message as soon as the text is in it. */
  finishAndSend(send: SendAfterDictation) {
    const { phase } = this.getSnapshot();
    if (phase !== "recording" && phase !== "transcribing") return;
    this.setKey("send", { ...send, ready: false });
    void this.finish();
  }

  /** The send that is due, once. */
  takeSend(): SendAfterDictation | null {
    const { send } = this.getSnapshot();
    if (!send?.ready) return null;
    this.setKey("send", null);
    return send;
  }

  async retry() {
    if (!this.kept || this.getSnapshot().phase !== "idle") return;
    this.patch({ phase: "transcribing", retries: 0, problem: null, canRetry: false });
    await this.transcribe();
  }

  /** Throws the recording away, whether it is being made, transcribed or waiting for another try. */
  cancel() {
    this.discard();
    this.patch({ phase: "idle", send: null, retries: 0, problem: null, canRetry: false, level: 0, seconds: 0 });
  }

  private async transcribe() {
    const { attempt, connection, kept } = this;
    if (!connection || !kept) return;
    for (let retries = 0; ; retries += 1) {
      try {
        const { text } = await connection.api.transcribe(kept);
        if (attempt !== this.attempt) return;
        this.kept = null;
        if (text) this.onText?.(text);
        this.patch(({ send }) => ({ phase: "idle", retries: 0, problem: text ? null : "nothing_heard", send: text && send ? { ...send, ready: true } : null }));
        return;
      } catch (error) {
        if (attempt !== this.attempt) return;
        if (retries === VOICE_RETRIES || !isPassing(error)) {
          this.patch({ phase: "idle", send: null, retries: 0, problem: voiceProblem(error), canRetry: true });
          return;
        }
        this.setKey("retries", retries + 1);
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[retries]));
        if (attempt !== this.attempt) return;
      }
    }
  }

  private discard() {
    this.attempt += 1;
    this.stopTicker();
    this.recording?.cancel();
    this.recording = null;
    this.kept = null;
  }

  private stopTicker() {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  private async exchange(run: (api: Connection["api"]) => Promise<VoiceSnapshot>) {
    const { connection } = this;
    if (!connection) return;
    try {
      const snapshot = await run(connection.api);
      if (this.connection?.scope === connection.scope) this.patch({ snapshot, settingsProblem: null });
    } catch (error) {
      if (this.connection?.scope === connection.scope) this.setKey("settingsProblem", voiceProblem(error));
    } finally {
      this.schedule();
    }
  }

  private schedule() {
    if (this.poll) clearTimeout(this.poll);
    if (this.watchers === 0) return;
    const { snapshot } = this.getSnapshot();
    const busy = snapshot && (snapshot.chatgptSignedIn === null || snapshot.models.some((model) => model.downloadedBytes !== null));
    this.poll = setTimeout(() => void this.refresh(), busy ? BUSY_POLL_MS : IDLE_POLL_MS);
  }
}

export const voiceManager = new VoiceManager();
