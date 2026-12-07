import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { t } from "@/lib/i18n-core";
import { emitNamedEvent } from "@/server/events/named-events";
import { RuntimeHttpError } from "./types";

function modelOption(options: unknown[]) {
  return options.find((option): option is Record<string, unknown> =>
    Boolean(option && typeof option === "object" && (option as Record<string, unknown>).id === "model"));
}

/** An explicit OpenCode selection must be confirmed before any prompt is sent. */
export async function selectOpenCodeModel(input: {
  connection: ClientSideConnection;
  sessionId: string;
  workerId: string;
  requestedModel: string;
  configOptions: unknown[];
}): Promise<unknown[]> {
  const { connection, sessionId, workerId, requestedModel } = input;
  try {
    const option = modelOption(input.configOptions);
    if (!option) {
      throw new RuntimeHttpError(409, t("runtime.opencode.modelUnconfirmed", { model: requestedModel }));
    }
    if (option.currentValue === requestedModel) {
      emitNamedEvent({ kind: "worker.model_kept", workerId, requestedModel, selectedModel: requestedModel, reason: "requested" });
      return input.configOptions;
    }
    const result = await connection.setSessionConfigOption({ sessionId, configId: "model", value: requestedModel });
    if (!Array.isArray(result.configOptions)) {
      throw new RuntimeHttpError(409, t("runtime.opencode.modelUnconfirmed", { model: requestedModel }));
    }
    const reported = modelOption(result.configOptions)?.currentValue;
    if (reported !== requestedModel) {
      throw new RuntimeHttpError(409, t("runtime.opencode.modelMismatch", {
        requested: requestedModel,
        reported: typeof reported === "string" ? reported : t("runtime.model.noneReported"),
      }));
    }
    emitNamedEvent({ kind: "worker.model_pinned", workerId, requestedModel, selectedModel: requestedModel, reason: "requested" });
    return result.configOptions;
  } catch (error) {
    const message = error instanceof RuntimeHttpError
      ? error.message
      : t("runtime.opencode.modelSelectionFailed", { model: requestedModel });
    emitNamedEvent({ kind: "worker.model_pin_failed", workerId, requestedModel, selectedModel: requestedModel,
      reason: error instanceof Error ? error.message : String(error) });
    emitNamedEvent({ kind: "error.surfaced", code: "worker.configuration.rejected", workerId, surface: "toast", message });
    throw new RuntimeHttpError(409, message);
  }
}
