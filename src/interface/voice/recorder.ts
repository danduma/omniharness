import { VOICE_SAMPLE_RATE } from "@/shared/voice";

/** Reasons the microphone can't be used, before anything is sent anywhere. */
export type MicrophoneFailure = "insecure" | "denied" | "no_microphone";

export class MicrophoneError extends Error {
  constructor(readonly failure: MicrophoneFailure) {
    super(failure);
  }
}

export async function openMicrophone(): Promise<MediaStream> {
  // Browsers hide the microphone from pages that aren't on HTTPS or localhost.
  if (!navigator.mediaDevices?.getUserMedia) throw new MicrophoneError("insecure");
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") throw new MicrophoneError("denied");
    if (name === "NotFoundError" || name === "NotReadableError" || name === "OverconstrainedError") throw new MicrophoneError("no_microphone");
    throw error;
  }
}

export function encodeWav(samples: Float32Array): Blob {
  const bytes = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const tag = (at: number, text: string) => { for (let index = 0; index < 4; index += 1) bytes.setUint8(at + index, text.charCodeAt(index)); };
  tag(0, "RIFF");
  bytes.setUint32(4, 36 + samples.length * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  bytes.setUint32(16, 16, true);
  bytes.setUint16(20, 1, true);
  bytes.setUint16(22, 1, true);
  bytes.setUint32(24, VOICE_SAMPLE_RATE, true);
  bytes.setUint32(28, VOICE_SAMPLE_RATE * 2, true);
  bytes.setUint16(32, 2, true);
  bytes.setUint16(34, 16, true);
  tag(36, "data");
  bytes.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => bytes.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample)) * 32767, true));
  return new Blob([bytes.buffer as ArrayBuffer], { type: "audio/wav" });
}

/** Whatever the browser recorded, as the 16 kHz mono WAV the runner takes. */
async function toWav(recording: Blob): Promise<Blob> {
  // Decoding in a context of this rate resamples on the way in.
  const decoder = new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE);
  const audio = await decoder.decodeAudioData(await recording.arrayBuffer());
  const mono = new Float32Array(audio.length);
  for (let channel = 0; channel < audio.numberOfChannels; channel += 1) {
    const samples = audio.getChannelData(channel);
    for (let index = 0; index < mono.length; index += 1) mono[index] += samples[index] / audio.numberOfChannels;
  }
  return encodeWav(mono);
}

export interface Recording {
  /** How loud it is right now, from 0 to 1. */
  level(): number;
  finish(): Promise<Blob>;
  cancel(): void;
}

export async function startRecording(): Promise<Recording> {
  const stream = await openMicrophone();
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const frame = new Float32Array(analyser.fftSize);
  const recorder = new MediaRecorder(stream);
  const chunks: Blob[] = [];
  recorder.addEventListener("dataavailable", (event) => chunks.push(event.data));
  recorder.start();
  const release = () => {
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
  };
  return {
    level() {
      analyser.getFloatTimeDomainData(frame);
      const loudness = Math.sqrt(frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length);
      return Math.min(1, loudness * 6);
    },
    async finish() {
      const stopped = new Promise((resolve) => recorder.addEventListener("stop", resolve, { once: true }));
      if (recorder.state !== "inactive") recorder.stop();
      else recorder.dispatchEvent(new Event("stop"));
      await stopped;
      release();
      return toWav(new Blob(chunks, { type: recorder.mimeType }));
    },
    cancel() {
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
  };
}
