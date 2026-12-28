import type { WorkerPreferencePatch } from "@/server/conversations/send-message";

/**
 * The composer's worker choice as sent with a message. A missing field keeps
 * what the conversation already uses; a present but empty one resets it.
 */
export function readWorkerPreferencePatch(body: Record<string, unknown> | null | undefined): WorkerPreferencePatch {
  const has = (key: string) => Boolean(body) && Object.prototype.hasOwnProperty.call(body, key);
  const readString = (key: string) => {
    if (!has(key)) return undefined;
    const raw = body?.[key];
    const value = typeof raw === "string" ? raw.trim() : "";
    return value ? { operation: "set" as const, value } : { operation: "reset" as const };
  };
  const patch: WorkerPreferencePatch = {
    workerType: readString("preferredWorkerType"),
    model: readString("preferredWorkerModel"),
    effort: readString("preferredWorkerEffort"),
    accountId: readString("preferredWorkerAccountId"),
    permissionMode: readString("preferredWorkerPermissionMode"),
  };
  if (has("allowedWorkerTypes")) {
    const allowed = body?.allowedWorkerTypes;
    patch.allowedWorkerTypes = Array.isArray(allowed) || typeof allowed === "string"
      ? { operation: "set", value: allowed }
      : { operation: "reset" };
  }
  return patch;
}
