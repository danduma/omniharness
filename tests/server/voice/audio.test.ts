import { describe, expect, it } from "vitest";
import { encodeWav } from "@/interface/voice/recorder";
import { joinPieces, readRecording, splitAtPauses } from "@/server/voice/audio";

const wav = async (samples: Float32Array) => new Uint8Array(await encodeWav(samples).arrayBuffer());

describe("voice recordings", () => {
  it("reads what the client records", async () => {
    const samples = readRecording(await wav(new Float32Array([0, 0.5, -0.5, 2])));
    expect([...samples].map((sample) => Math.round(sample * 10) / 10)).toEqual([0, 0.5, -0.5, 1]);
  });

  it.each([
    ["another sample rate", (bytes: Uint8Array) => new DataView(bytes.buffer).setUint32(24, 44_100, true)],
    ["stereo", (bytes: Uint8Array) => new DataView(bytes.buffer).setUint16(22, 2, true)],
    ["something else", (bytes: Uint8Array) => bytes.fill(0)],
  ])("refuses %s", async (_name, change) => {
    const bytes = await wav(new Float32Array(100));
    change(bytes);
    expect(() => readRecording(bytes)).toThrow(expect.objectContaining({ failure: "unsupported" }));
    expect(() => readRecording(bytes.slice(0, 20))).toThrow();
  });

  it("refuses recordings over ten minutes", async () => {
    const bytes = await wav(new Float32Array(16_000 * 602));
    expect(() => readRecording(bytes)).toThrow(expect.objectContaining({ failure: "limit" }));
  });

  it("cuts long recordings in a pause and loses nothing", () => {
    const samples = new Float32Array(16_000 * 25).fill(0.5);
    samples.fill(0, 16_000 * 8, 16_000 * 8.5);
    const pieces = splitAtPauses(samples, 10);
    expect(pieces[0].length / 16_000).toBeGreaterThan(8);
    expect(pieces[0].length / 16_000).toBeLessThan(8.5);
    expect(pieces.every((piece) => piece.length <= 16_000 * 10)).toBe(true);
    expect(pieces.reduce((total, piece) => total + piece.length, 0)).toBe(samples.length);
  });

  it("joins pieces with spaces only where the language uses them", () => {
    expect(joinPieces([" Hello there. ", "", "Next."])).toBe("Hello there. Next.");
    expect(joinPieces(["你好。", "再见。"])).toBe("你好。再见。");
  });
});
