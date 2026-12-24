import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readdir, rename, rm, stat, statfs } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { emitNamedEvent } from "@/server/events/named-events";
import type { VoiceFailure, VoiceModelId, VoiceModelInfo } from "@/shared/voice";
import { asVoiceError, VoiceError } from "./failure";
import { modelBytes, VOICE_MODELS, type VoiceModel } from "./models";

const ATTEMPTS_PER_FILE = 5;
const STALL_TIMEOUT_MS = 60_000;
// Space to leave free, so a model never fills the disk the agents work on.
const SPARE_BYTES = 500 * 1024 * 1024;
// A partial download nobody has written to for this long was left by a crash.
const ABANDONED_AFTER_MS = 24 * 60 * 60_000;

type Download = { controller: AbortController; received: number; done: Promise<void> };

export type ModelStoreOptions = {
  root?: string;
  baseUrl?: string;
  models?: Partial<Record<VoiceModelId, VoiceModel>>;
  fetch?: typeof fetch;
  retryDelayMs?: number;
};

/** Speech models on this computer, shared by every runner of this OS user. */
export class VoiceModelStore {
  private readonly root: string;
  private readonly baseUrl: string;
  private readonly models: Partial<Record<VoiceModelId, VoiceModel>>;
  private readonly fetch: typeof fetch;
  private readonly retryDelayMs: number;
  private readonly downloads = new Map<VoiceModelId, Download>();
  private readonly failures = new Map<VoiceModelId, VoiceFailure>();

  constructor(options: ModelStoreOptions = {}) {
    this.root = options.root
      ?? (process.env.OMNIHARNESS_VOICE_MODELS_DIR?.trim() || path.join(os.homedir(), ".omniharness", "voice-models"));
    this.baseUrl = options.baseUrl ?? (process.env.OMNIHARNESS_VOICE_MODELS_URL?.trim() || "https://huggingface.co");
    this.models = options.models ?? VOICE_MODELS;
    this.fetch = options.fetch ?? fetch;
    this.retryDelayMs = options.retryDelayMs ?? 2_000;
  }

  list(): VoiceModelInfo[] {
    return Object.values(this.models).map((model) => ({
      id: model.id,
      sizeBytes: modelBytes(model),
      installed: this.isInstalled(model.id),
      downloadedBytes: this.downloads.get(model.id)?.received ?? null,
      failure: this.failures.get(model.id) ?? null,
    }));
  }

  get(id: VoiceModelId): VoiceModel {
    const model = this.models[id];
    if (!model) throw new VoiceError("unsupported", `Unknown speech model: ${id}`);
    return model;
  }

  /** The folder only gets this name once every file in it has been checked. */
  directory(id: VoiceModelId) {
    return path.join(this.root, `${id}-${this.get(id).revision.slice(0, 12)}`);
  }

  isInstalled(id: VoiceModelId) {
    return existsSync(this.directory(id));
  }

  /** Resolves when the download ends, however it ends; `list()` says how. */
  download(id: VoiceModelId): Promise<void> {
    const running = this.downloads.get(id);
    if (running) return running.done;
    if (this.isInstalled(id)) return Promise.resolve();
    const model = this.get(id);
    this.failures.delete(id);
    const download: Download = { controller: new AbortController(), received: 0, done: Promise.resolve() };
    this.downloads.set(id, download);
    emitNamedEvent({ kind: "voice.model_download_started", model: id, bytes: modelBytes(model) });
    download.done = this.run(model, download).finally(() => { this.downloads.delete(id); });
    return download.done;
  }

  async cancel(id: VoiceModelId) {
    const download = this.downloads.get(id);
    download?.controller.abort();
    await download?.done;
  }

  async remove(id: VoiceModelId) {
    await this.cancel(id);
    this.failures.delete(id);
    await rm(this.directory(id), { recursive: true, force: true });
    emitNamedEvent({ kind: "voice.model_removed", model: id });
  }

  async stop() {
    await Promise.all([...this.downloads.keys()].map((id) => this.cancel(id)));
  }

  private async run(model: VoiceModel, download: Download) {
    const staging = path.join(this.root, `.download-${model.id}-${randomUUID()}`);
    try {
      await mkdir(staging, { recursive: true });
      await this.removeAbandoned();
      const disk = await statfs(this.root);
      if (disk.bavail * disk.bsize < modelBytes(model) + SPARE_BYTES) {
        throw new VoiceError("disk_full", "Not enough free disk space for this speech model.");
      }
      for (const file of model.files) {
        const url = `${this.baseUrl}/${model.repository}/resolve/${model.revision}/${file.name}`;
        await this.fetchFile(url, path.join(staging, file.name), file, download);
      }
      download.controller.signal.throwIfAborted();
      // Another runner may have finished the same model first; its copy is as good.
      await rename(staging, this.directory(model.id)).catch((error) => {
        if (!this.isInstalled(model.id)) throw error;
      });
      emitNamedEvent({ kind: "voice.model_download_completed", model: model.id });
    } catch (error) {
      if (download.controller.signal.aborted) {
        emitNamedEvent({ kind: "voice.model_download_cancelled", model: model.id });
        return;
      }
      const failure = asVoiceError(error, "network");
      this.failures.set(model.id, failure.failure);
      emitNamedEvent({ kind: "voice.model_download_failed", model: model.id, failure: failure.failure, reason: failure.message });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /** Continues from where the connection dropped rather than starting hundreds of megabytes again. */
  private async fetchFile(url: string, target: string, file: VoiceModel["files"][number], download: Download) {
    const { signal } = download.controller;
    const handle = await open(target, "wx");
    try {
      let hash = createHash("sha256");
      let written = 0;
      for (let attempt = 1; written < file.bytes; attempt += 1) {
        const stall = new AbortController();
        let timer = setTimeout(() => stall.abort(new Error("The download stalled.")), STALL_TIMEOUT_MS);
        try {
          const response = await this.fetch(url, {
            headers: written ? { range: `bytes=${written}-` } : {},
            signal: AbortSignal.any([signal, stall.signal]),
          });
          if (!response.ok || !response.body) throw new Error(`The download server answered ${response.status}.`);
          if (written && response.status !== 206) {
            // The server ignored the range, so the file starts over.
            download.received -= written;
            written = 0;
            hash = createHash("sha256");
            await handle.truncate(0);
          }
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            clearTimeout(timer);
            timer = setTimeout(() => stall.abort(new Error("The download stalled.")), STALL_TIMEOUT_MS);
            if (written + chunk.length > file.bytes) throw new VoiceError("corrupt", `${file.name} is larger than expected.`);
            await handle.write(chunk, 0, chunk.length, written);
            hash.update(chunk);
            written += chunk.length;
            download.received += chunk.length;
          }
          if (written < file.bytes) throw new Error("The connection closed early.");
        } catch (error) {
          signal.throwIfAborted();
          const known = asVoiceError(error, "network");
          if (known.failure !== "network" || attempt >= ATTEMPTS_PER_FILE) throw known;
          await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * attempt));
          signal.throwIfAborted();
        } finally {
          clearTimeout(timer);
        }
      }
      if (hash.digest("hex") !== file.sha256) throw new VoiceError("corrupt", `${file.name} does not match its checksum.`);
    } finally {
      await handle.close();
    }
  }

  private async removeAbandoned() {
    for (const name of await readdir(this.root)) {
      if (!name.startsWith(".download-")) continue;
      const directory = path.join(this.root, name);
      const files = await readdir(directory).catch(() => []);
      const times = await Promise.all([directory, ...files.map((file) => path.join(directory, file))]
        .map((entry) => stat(entry).then((info) => info.mtimeMs, () => Date.now())));
      if (Date.now() - Math.max(...times) > ABANDONED_AFTER_MS) await rm(directory, { recursive: true, force: true });
    }
  }
}
