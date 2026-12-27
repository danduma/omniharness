import { eq } from "drizzle-orm";
import { db } from "@/server/db";
import { settings } from "@/server/db/schema";
import { emitNamedEvent } from "@/server/events/named-events";
import {
  DEFAULT_VOICE_ENGINE,
  isVoiceEngineId,
  VOICE_ENGINE_SETTING,
  VOICE_SAMPLE_RATE,
  type LiveVoiceStart,
  type VoiceAction,
  type VoiceEngineId,
  type VoiceSnapshot,
} from "@/shared/voice";
import { readRecording } from "./audio";
import { ChatGptTranscriber } from "./chatgpt";
import { openCodexClient, type OpenCodexClient } from "./codex-client";
import { openVoiceConversation, type VoiceConversation } from "./conversation";
import { asVoiceError, VoiceError } from "./failure";
import { LiveVoiceCall } from "./live-call";
import { LocalTranscriber } from "./local-transcriber";
import { VoiceModelStore } from "./model-store";

// Background refresh interval for voice settings.
const SIGN_IN_CHECK_MS = 60_000;
// Long enough for the client to read how a call ended.
const FORGET_CALL_AFTER_MS = 60_000;

export async function readVoiceEngine(): Promise<VoiceEngineId> {
  const row = await db.select().from(settings).where(eq(settings.key, VOICE_ENGINE_SETTING)).get();
  return isVoiceEngineId(row?.value) ? row.value : DEFAULT_VOICE_ENGINE;
}

async function saveVoiceEngine(engine: VoiceEngineId) {
  const updatedAt = new Date();
  await db.insert(settings).values({ key: VOICE_ENGINE_SETTING, value: engine, updatedAt })
    .onConflictDoUpdate({ target: settings.key, set: { value: engine, updatedAt } });
}

export type VoiceServiceOptions = {
  store?: VoiceModelStore;
  local?: LocalTranscriber;
  chatgpt?: ChatGptTranscriber;
  openClient?: OpenCodexClient;
  openConversation?: (runId: string, startedByVoice?: boolean) => Promise<VoiceConversation | null>;
  readEngine?: () => Promise<VoiceEngineId>;
  saveEngine?: (engine: VoiceEngineId) => Promise<void>;
};

export class VoiceService {
  private readonly store: VoiceModelStore;
  private readonly local: LocalTranscriber;
  private readonly chatgpt: ChatGptTranscriber;
  private readonly openClient: OpenCodexClient;
  private readonly openConversation: NonNullable<VoiceServiceOptions["openConversation"]>;
  private readonly readEngine: () => Promise<VoiceEngineId>;
  private readonly saveEngine: (engine: VoiceEngineId) => Promise<void>;
  private readonly calls = new Map<string, LiveVoiceCall>();
  private signedIn: boolean | null = null;
  private signInCheckedAt = 0;
  private signInCheck: Promise<void> | null = null;

  constructor(options: VoiceServiceOptions = {}) {
    this.openClient = options.openClient ?? openCodexClient;
    this.store = options.store ?? new VoiceModelStore();
    this.local = options.local ?? new LocalTranscriber(this.store);
    this.chatgpt = options.chatgpt ?? new ChatGptTranscriber(this.openClient);
    this.openConversation = options.openConversation ?? openVoiceConversation;
    this.readEngine = options.readEngine ?? readVoiceEngine;
    this.saveEngine = options.saveEngine ?? saveVoiceEngine;
  }

  async snapshot(): Promise<VoiceSnapshot> {
    const engine = await this.readEngine();
    // Only wait for Codex when a stale answer would block the microphone.
    if (engine === "chatgpt" && this.signedIn === false) await this.checkSignIn(true);
    else void this.checkSignIn();
    return {
      engine,
      ready: engine === "chatgpt" ? this.signedIn !== false : this.store.isInstalled(engine),
      chatgptSignedIn: this.signedIn,
      models: this.store.list(),
    };
  }

  /** Downloads carry on after this returns; the snapshot shows how far they are. */
  async act(action: VoiceAction) {
    switch (action.action) {
      case "select":
        await this.saveEngine(action.engine);
        emitNamedEvent({ kind: "voice.engine_selected", engine: action.engine });
        return;
      case "download":
        void this.store.download(action.model);
        return;
      case "cancel_download":
        await this.store.cancel(action.model);
        return;
      case "remove":
        await this.local.release(action.model);
        await this.store.remove(action.model);
    }
  }

  /** Gets the chosen local model into memory while the person is still speaking. */
  async prepare() {
    const engine = await this.readEngine();
    if (engine !== "chatgpt") this.local.prepare(engine);
  }

  async transcribe(recording: Uint8Array<ArrayBuffer>): Promise<string> {
    const engine = await this.readEngine();
    const startedAt = Date.now();
    try {
      const samples = readRecording(recording);
      const text = samples.length === 0 ? ""
        : engine === "chatgpt" ? await this.chatgpt.transcribe(recording) : await this.local.transcribe(engine, samples);
      emitNamedEvent({ kind: "voice.transcribed", engine, audioMs: Math.round(samples.length / VOICE_SAMPLE_RATE * 1000), tookMs: Date.now() - startedAt });
      return text;
    } catch (error) {
      const failure = asVoiceError(error);
      if (failure.failure === "signed_out") this.signedIn = false;
      emitNamedEvent({ kind: "voice.transcription_failed", engine, failure: failure.failure, reason: failure.message });
      throw failure;
    }
  }

  /** One call at a time: starting another ends the one before. */
  async startCall({ conversationId, sdp, busyAction }: LiveVoiceStart) {
    const conversation = conversationId === null ? null : await this.openConversation(conversationId);
    if (conversationId !== null && !conversation) throw new VoiceError("unsupported", "This conversation can't take voice calls.");
    await Promise.all([...this.calls.values()].map((call) => call.end("replaced")));
    const call = new LiveVoiceCall(conversationId, conversation, busyAction, this.openClient, (runId) => this.openConversation(runId, true), (ended) => {
      setTimeout(() => this.calls.delete(ended.id), FORGET_CALL_AFTER_MS).unref();
    });
    this.calls.set(call.id, call);
    return { callId: call.id, sdp: await call.start(sdp) };
  }

  call(id: string) {
    return this.calls.get(id) ?? null;
  }

  async stop() {
    await Promise.all([this.store.stop(), ...[...this.calls.values()].map((call) => call.end("stopped"))]);
    this.local.unload();
  }

  private checkSignIn(force = false) {
    if (this.signInCheck) return this.signInCheck;
    if (!force && Date.now() - this.signInCheckedAt < SIGN_IN_CHECK_MS) return;
    this.signInCheckedAt = Date.now();
    this.signInCheck = this.chatgpt.isSignedIn().then(
      (signedIn) => {
        this.signInCheck = null;
        this.signedIn = signedIn;
      },
      (error) => {
        this.signInCheck = null;
        this.signedIn = null;
        emitNamedEvent({ kind: "voice.sign_in_check_failed", reason: asVoiceError(error).message });
      },
    );
    return this.signInCheck;
  }
}

let service: VoiceService | null = null;

export function getVoiceService() {
  return service ??= new VoiceService();
}

export async function stopVoiceService() {
  const current = service;
  service = null;
  await current?.stop();
}
