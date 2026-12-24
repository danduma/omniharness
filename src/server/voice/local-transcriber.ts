import { fork, type ChildProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VOICE_SAMPLE_RATE, type VoiceModelId } from "@/shared/voice";
import { joinPieces, splitAtPauses } from "./audio";
import { VoiceError } from "./failure";
import type { VoiceModelStore } from "./model-store";
import type { VoiceModel } from "./models";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "recognizer-process.mjs");
// A loaded model holds over a gigabyte; loading it again takes about a second.
const UNLOAD_AFTER_MS = 5 * 60_000;
const TIMEOUT_MS = 5 * 60_000;

type Reply = { type: "ready" } | { type: "result"; id: number; texts: string[] } | { type: "error"; id?: number; message: string };
type Loaded = { model: VoiceModelId; child: ChildProcess; ready: Promise<Reply> };

/** File names in a model's config become paths in its folder. */
function recognizerConfig(model: VoiceModel, directory: string) {
  const names = new Set(model.files.map((file) => file.name));
  const resolve = (value: unknown): unknown => {
    if (typeof value === "string") return names.has(value) ? path.join(directory, value) : value;
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, resolve(entry)]));
    return value;
  };
  return {
    featConfig: { sampleRate: VOICE_SAMPLE_RATE, featureDim: 80 },
    modelConfig: {
      ...resolve(model.config) as Record<string, unknown>,
      numThreads: Math.min(4, Math.max(1, Math.floor(os.cpus().length / 2))),
      provider: "cpu",
    },
  };
}

/** Transcribes with a downloaded model, one recording at a time. */
export class LocalTranscriber {
  private loaded: Loaded | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private lastId = 0;

  constructor(private readonly store: VoiceModelStore, private readonly script = SCRIPT) {}

  transcribe(id: VoiceModelId, samples: Float32Array): Promise<string> {
    const result = this.queue.then(() => this.run(id, samples));
    this.queue = result.catch(() => {});
    return result;
  }

  /** Loads the model while someone is still talking. */
  prepare(id: VoiceModelId) {
    if (!this.store.isInstalled(id)) return;
    // A model that can't load is reported by the transcription that follows.
    this.queue = this.queue.then(() => this.load(id).ready.then(() => this.scheduleUnload())).catch(() => {});
  }

  unload() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.loaded?.child.kill();
    this.loaded = null;
  }

  /** Lets go of a model's files once whatever is using them has finished. */
  release(id: VoiceModelId) {
    this.queue = this.queue.then(() => { if (this.loaded?.model === id) this.unload(); });
    return this.queue;
  }

  private async run(id: VoiceModelId, samples: Float32Array) {
    if (!this.store.isInstalled(id)) throw new VoiceError("not_installed", "The speech model isn't downloaded.");
    const { child, ready } = this.load(id);
    if (this.idle) clearTimeout(this.idle);
    try {
      await ready;
      const requestId = ++this.lastId;
      const reply = this.reply(child, (message) => message.type !== "ready" && message.id === requestId);
      child.send({
        type: "transcribe",
        id: requestId,
        sampleRate: VOICE_SAMPLE_RATE,
        pieces: splitAtPauses(samples, this.store.get(id).maxChunkSeconds),
      });
      const message = await reply;
      return message.type === "result" ? joinPieces(message.texts) : "";
    } catch (error) {
      this.unload();
      throw error;
    } finally {
      this.scheduleUnload();
    }
  }

  private load(id: VoiceModelId): Loaded {
    if (this.loaded?.model === id && this.loaded.child.connected) return this.loaded;
    this.unload();
    const child = fork(this.script, [], { serialization: "advanced", execArgv: [], stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const ready = this.reply(child, (message) => message.type === "ready" || (message.type === "error" && message.id === undefined));
    ready.catch(() => {});
    child.send({ type: "load", config: recognizerConfig(this.store.get(id), this.store.directory(id)) });
    this.loaded = { model: id, child, ready };
    return this.loaded;
  }

  private reply(child: ChildProcess, matches: (message: Reply) => boolean): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const settle = (run: () => void) => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("error", onError);
        run();
      };
      const onMessage = (message: Reply) => {
        if (!matches(message)) return;
        settle(() => (message.type === "error" ? reject(new VoiceError("failed", message.message)) : resolve(message)));
      };
      const onExit = (code: number | null) => settle(() => reject(new VoiceError("failed", `The speech model stopped (${code ?? "killed"}).`)));
      const onError = (error: Error) => settle(() => reject(new VoiceError("failed", error.message)));
      const timer = setTimeout(() => settle(() => reject(new VoiceError("failed", "The speech model took too long."))), TIMEOUT_MS);
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  private scheduleUnload() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.unload(), UNLOAD_AFTER_MS);
    this.idle.unref();
  }
}
