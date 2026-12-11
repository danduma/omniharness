import { t } from "@/lib/i18n-core";
import { isRetiredWorkerType } from "@/shared/worker-types";
import { RuntimeHttpError } from "@/server/agent-runtime/types";
import { emitNamedEvent } from "@/server/events/named-events";

/** Refuse removed providers before any process or conversation state is created. */
export function refuseRetiredWorker(
  type: string,
  operation: "create" | "start" | "prewarm",
  subject: { workerId?: string; runId?: string },
) {
  if (!isRetiredWorkerType(type)) return;
  const message = t("runtime.gemini.retired");
  emitNamedEvent({ kind: "runtime.worker_type_refused", ...subject, workerType: type, operation, reason: "retired" });
  emitNamedEvent({ kind: "error.surfaced", code: "worker.configuration.rejected", ...subject, surface: "toast", message });
  throw new RuntimeHttpError(400, message);
}
