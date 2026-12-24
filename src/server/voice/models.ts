import type { VoiceModelId } from "@/shared/voice";

type ModelFile = { name: string; bytes: number; sha256: string };

export type VoiceModel = {
  id: VoiceModelId;
  /** Hugging Face repository and the exact revision the checksums belong to. */
  repository: string;
  revision: string;
  files: ModelFile[];
  /** Longest piece the model handles well in one go. */
  maxChunkSeconds: number;
  /** sherpa-onnx `modelConfig` with file names relative to the model's folder. */
  config: { tokens: string } & Record<string, unknown>;
};

export const VOICE_MODELS: Record<VoiceModelId, VoiceModel> = {
  "parakeet-v3": {
    id: "parakeet-v3",
    repository: "csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    revision: "47ae16ffe8296c615b38407145d645adf5f9e8c0",
    files: [
      { name: "tokens.txt", bytes: 93_939, sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d" },
      { name: "joiner.int8.onnx", bytes: 6_355_277, sha256: "cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98" },
      { name: "decoder.int8.onnx", bytes: 11_845_274, sha256: "0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5" },
      { name: "encoder.int8.onnx", bytes: 653_312_901, sha256: "269c3819b33395c9a85b68afa6378d76cb52ccb2f38cb9e657285c23e0a1ebe8" },
    ],
    maxChunkSeconds: 60,
    config: {
      tokens: "tokens.txt",
      transducer: { encoder: "encoder.int8.onnx", decoder: "decoder.int8.onnx", joiner: "joiner.int8.onnx" },
      modelType: "nemo_transducer",
    },
  },
  "sense-voice": {
    id: "sense-voice",
    repository: "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    revision: "2365baeacb507f821a0c8120fcee3d484dba7a07",
    files: [
      { name: "tokens.txt", bytes: 315_894, sha256: "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc" },
      { name: "model.int8.onnx", bytes: 239_233_841, sha256: "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51" },
    ],
    maxChunkSeconds: 28,
    config: {
      tokens: "tokens.txt",
      senseVoice: { model: "model.int8.onnx", language: "auto", useInverseTextNormalization: 1 },
    },
  },
  "whisper-turbo": {
    id: "whisper-turbo",
    repository: "csukuangfj/sherpa-onnx-whisper-turbo",
    revision: "2ca6ff69fc878651b770880507669577ac41c2ff",
    files: [
      { name: "turbo-tokens.txt", bytes: 816_730, sha256: "b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126" },
      { name: "turbo-decoder.int8.onnx", bytes: 361_080_764, sha256: "20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547" },
      { name: "turbo-encoder.int8.onnx", bytes: 674_716_297, sha256: "b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b" },
    ],
    // Whisper only ever looks at 30 seconds.
    maxChunkSeconds: 28,
    config: {
      tokens: "turbo-tokens.txt",
      whisper: { encoder: "turbo-encoder.int8.onnx", decoder: "turbo-decoder.int8.onnx", task: "transcribe" },
    },
  },
};

export function modelBytes(model: Pick<VoiceModel, "files">) {
  return model.files.reduce((total, file) => total + file.bytes, 0);
}
