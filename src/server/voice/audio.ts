import { VOICE_MAX_RECORDING_SECONDS, VOICE_SAMPLE_RATE } from "@/shared/voice";
import { VoiceError } from "./failure";

/** Reads the one format clients send: 16 kHz mono 16-bit PCM WAV. */
export function readRecording(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => (at + 4 <= bytes.length ? String.fromCharCode(...bytes.subarray(at, at + 4)) : "");
  const invalid = () => new VoiceError("unsupported", "The recording must be 16 kHz mono 16-bit WAV.");
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw invalid();
  let formatOk = false;
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (tag(at) === "fmt " && body + 16 <= bytes.length) {
      formatOk = view.getUint16(body, true) === 1 && view.getUint16(body + 2, true) === 1
        && view.getUint32(body + 4, true) === VOICE_SAMPLE_RATE && view.getUint16(body + 14, true) === 16;
    } else if (tag(at) === "data") {
      if (!formatOk) throw invalid();
      const count = Math.floor(Math.min(size, bytes.length - body) / 2);
      // A second of slack: the client stops on a timer.
      if (count > (VOICE_MAX_RECORDING_SECONDS + 1) * VOICE_SAMPLE_RATE) throw new VoiceError("limit", "The recording is too long.");
      const samples = new Float32Array(count);
      for (let index = 0; index < count; index += 1) samples[index] = view.getInt16(body + index * 2, true) / 32768;
      return samples;
    }
    at = body + size + (size % 2);
  }
  throw invalid();
}

const FRAME = VOICE_SAMPLE_RATE / 10;

/** Cuts long recordings at the quietest moment near each limit, so words stay whole. */
export function splitAtPauses(samples: Float32Array, maxSeconds: number): Float32Array[] {
  const limit = maxSeconds * VOICE_SAMPLE_RATE;
  const pieces: Float32Array[] = [];
  let start = 0;
  while (samples.length - start > limit) {
    let cut = start + limit;
    let quietest = Infinity;
    for (let at = start + limit - FRAME; at >= start + Math.floor(limit * 0.6); at -= FRAME) {
      let energy = 0;
      for (let index = at; index < at + FRAME; index += 1) energy += samples[index] * samples[index];
      if (energy < quietest) {
        quietest = energy;
        cut = at + FRAME / 2;
      }
    }
    pieces.push(samples.subarray(start, cut));
    start = cut;
  }
  pieces.push(samples.subarray(start));
  return pieces;
}

const UNSPACED = /[\u3040-\u30ff\u3400-\u9fff\uff00-\uffef\u3000-\u303f]$/;

export function joinPieces(texts: string[]) {
  return texts.map((text) => text.trim()).filter(Boolean)
    .reduce((joined, text) => (!joined || UNSPACED.test(joined) ? joined + text : `${joined} ${text}`), "");
}
