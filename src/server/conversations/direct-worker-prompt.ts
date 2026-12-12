import { STEER_NOTICE } from "@/server/conversations/harness-prompt-preambles";

// Only cancel-and-replace steering introduces an interruption in the CLI.
export function buildSteerWorkerPrompt(userMessage: string) {
  return `${STEER_NOTICE}\n\n${userMessage}`;
}
