import type { VoiceProblem } from "@/interface/voice/VoiceManager";
import { t } from "@/lib/i18n";
import type { VoiceEngineId } from "@/shared/voice";

/** Product names, the same in every language. */
export const VOICE_ENGINE_NAMES: Record<VoiceEngineId, string> = {
  "parakeet-v3": "Parakeet v3",
  "sense-voice": "SenseVoice",
  "whisper-turbo": "Whisper large v3 turbo",
  chatgpt: "ChatGPT",
};

export function problemText(problem: VoiceProblem) {
  return t(`voice.problem.${problem}`);
}
