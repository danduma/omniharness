import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceModelStore } from "@/server/voice/model-store";
import type { VoiceModel } from "@/server/voice/models";

const content = randomBytes(1_000);
const model = (sha256 = createHash("sha256").update(content).digest("hex")): VoiceModel => ({
  id: "parakeet-v3", repository: "a/b", revision: "0123456789abcdef", maxChunkSeconds: 10, config: { tokens: "model.bin" },
  files: [{ name: "model.bin", bytes: content.length, sha256 }],
});
let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omni-voice-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const store = (request: typeof fetch, entry = model()) =>
  new VoiceModelStore({ root, models: { "parakeet-v3": entry }, fetch: request, baseUrl: "https://models.test", retryDelayMs: 1 });
/** Sends the first bytes, then drops the connection. */
const dropsAfter = (bytes: number) => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new Uint8Array(content.subarray(0, bytes))); },
  pull(controller) { controller.error(new Error("reset")); },
}));

describe("VoiceModelStore", () => {
  it("downloads a pinned revision and puts it in place once checked", async () => {
    const request = vi.fn(async (_url: unknown) => new Response(content));
    const models = store(request as typeof fetch);
    expect(models.list()).toMatchObject([{ installed: false, downloadedBytes: null }]);
    await Promise.all([models.download("parakeet-v3"), models.download("parakeet-v3")]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toBe("https://models.test/a/b/resolve/0123456789abcdef/model.bin");
    expect(models.list()).toMatchObject([{ installed: true, downloadedBytes: null, failure: null }]);
    expect(readFileSync(path.join(models.directory("parakeet-v3"), "model.bin")).equals(content)).toBe(true);
  });

  it("continues where a dropped connection left off", async () => {
    const request = vi.fn()
      .mockImplementationOnce(async () => dropsAfter(400))
      .mockImplementationOnce(async () => new Response(content.subarray(400), { status: 206 }));
    const models = store(request);
    await models.download("parakeet-v3");
    expect(request.mock.calls[1][1].headers).toEqual({ range: "bytes=400-" });
    expect(models.isInstalled("parakeet-v3")).toBe(true);
  });

  it("starts the file over when the server ignores the range", async () => {
    const request = vi.fn().mockImplementationOnce(async () => dropsAfter(400)).mockImplementationOnce(async () => new Response(content));
    const models = store(request);
    await models.download("parakeet-v3");
    expect(readFileSync(path.join(models.directory("parakeet-v3"), "model.bin")).equals(content)).toBe(true);
  });

  it("never installs a damaged file, and leaves nothing behind", async () => {
    const models = store(async () => new Response(content), model("0".repeat(64)));
    await models.download("parakeet-v3");
    expect(models.list()).toMatchObject([{ installed: false, failure: "corrupt" }]);
    expect(readdirSync(root)).toEqual([]);
  });

  it("gives up on a server that stays unreachable, and can try again", async () => {
    const request = vi.fn(async (): Promise<Response> => { throw new TypeError("fetch failed"); });
    const models = store(request);
    await models.download("parakeet-v3");
    expect(models.list()).toMatchObject([{ failure: "network" }]);
    request.mockImplementation(async () => new Response(content));
    await models.download("parakeet-v3");
    expect(models.list()).toMatchObject([{ installed: true, failure: null }]);
  });

  it("cancels without calling it a failure, and deletes", async () => {
    const models = store(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
      },
    })));
    const download = models.download("parakeet-v3");
    await vi.waitFor(() => expect(models.list()[0].downloadedBytes).toBe(10));
    await models.cancel("parakeet-v3");
    await download;
    expect(models.list()).toMatchObject([{ installed: false, downloadedBytes: null, failure: null }]);
    const complete = store(async () => new Response(content));
    await complete.download("parakeet-v3");
    await complete.remove("parakeet-v3");
    expect(readdirSync(root)).toEqual([]);
  });
});
