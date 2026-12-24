import type { VoiceFailure } from "@/shared/voice";

export class VoiceError extends Error {
  constructor(readonly failure: VoiceFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "VoiceError";
  }
}

const CODE_FAILURES: Record<string, VoiceFailure> = {
  ENOSPC: "disk_full",
  EDQUOT: "disk_full",
  EACCES: "permission",
  EPERM: "permission",
  EROFS: "permission",
};

/** Names a failure from what the system reported; `fallback` is what is left when it says nothing useful. */
export function asVoiceError(error: unknown, fallback: VoiceFailure = "failed"): VoiceError {
  if (error instanceof VoiceError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const failure = (typeof code === "string" && CODE_FAILURES[code]) || fallback;
  return new VoiceError(failure, error instanceof Error ? error.message : String(error), { cause: error });
}
