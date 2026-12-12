/**
 * Ordinary messages go straight to the CLI. Keep transport notices here so
 * the title guard can recognize them when a provider echoes a prompt.
 */
export const TRANSCRIPT_REPLAY_NOTICE =
  "OmniHarness restored context from the saved conversation transcript.";

export const STEER_NOTICE =
  "OmniHarness interrupted the previous turn to deliver this message.";

export const INTERRUPTED_DIRECT_TURN_PROMPT =
  "Your previous turn was interrupted by an OmniHarness restart. Please continue where you left off.";

export const QUOTA_RESUME_PROMPT =
  "The quota wait has ended. Please continue where you left off.";

export const HARNESS_PROMPT_PREAMBLES: readonly string[] = [
  STEER_NOTICE,
  TRANSCRIPT_REPLAY_NOTICE,
  INTERRUPTED_DIRECT_TURN_PROMPT,
  QUOTA_RESUME_PROMPT,
  // Older sessions can still report titles derived from these retired prompts.
  "OmniHarness direct-control instruction:",
  "OmniHarness steer notice:",
  "You are continuing an OmniHarness direct-control worker turn after the provider ACP session could not be resumed.",
];
