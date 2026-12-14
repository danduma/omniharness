import type { ClientSideConnection } from "@agentclientprotocol/sdk";
import { splitAntigravityModel } from "@/shared/antigravity-model";
import { getAppDataPath } from "@/server/app-root";
import { t } from "@/lib/i18n-core";
import { emitNamedEvent } from "@/server/events/named-events";
import { RuntimeHttpError } from "./types";

/**
 * Google Antigravity ships a headless CLI, `agy`, whose `acp` subcommand is a
 * native ACP stdio server (https://antigravity.google/docs/cli/acp.md).
 *
 * `agy acp` takes no `--model` or `--mode` flag. The model is a session config
 * option, and permission requests arrive over ACP, so OmniHarness enforces
 * full access itself by auto-approving them (the same path OpenCode uses).
 * That keeps the mode switchable mid-session, which a process-wide
 * `--dangerously-skip-permissions` flag would not.
 */
export const ANTIGRAVITY_COMMAND = "agy";

export function buildAntigravityArgs() {
  return ["acp", "--add-dir", getAppDataPath("attachments")];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * The docs name the picker "Model" but not its config id, so accept either the
 * conventional `model` id or the ACP `model` category.
 */
export function findAntigravityModelOption(options: unknown[]): Record<string, unknown> | null {
  const records = options.map(asRecord).filter((option): option is Record<string, unknown> => option !== null);
  return records.find((option) => typeof option.id === "string" && option.id.toLowerCase() === "model")
    ?? records.find((option) => option.category === "model")
    ?? null;
}

/**
 * `agy models` lists ids that fold the thinking level into the name
 * (`gemini-4-neon-xhigh`), but `agy acp` splits a selection into a base `model`
 * value and a separate `thought_level` option. Read both back as the listed id.
 */
export function readAntigravityModel(options: unknown[], requestedModel?: string | null): string | null {
  const model = findAntigravityModelOption(options)?.currentValue;
  if (typeof model !== "string" || !model) return null;
  const records = options.map(asRecord).filter((option): option is Record<string, unknown> => option !== null);
  const level = records.find((option) => option.id === "thought_level" || option.category === "thought_level")?.currentValue;
  const combined = typeof level === "string" && level ? `${model}-${level}` : model;
  if (requestedModel && (model === requestedModel || combined === requestedModel)) return requestedModel;
  return combined;
}

/** An explicit Antigravity selection must be confirmed before any prompt is sent. */
export async function selectAntigravityModel(input: {
  connection: ClientSideConnection;
  sessionId: string;
  workerId: string;
  requestedModel: string;
  configOptions: unknown[];
}): Promise<unknown[]> {
  const { connection, sessionId, workerId, requestedModel } = input;
  try {
    const option = findAntigravityModelOption(input.configOptions);
    const configId = typeof option?.id === "string" ? option.id : null;
    if (!option || !configId) {
      throw new RuntimeHttpError(409, t("runtime.antigravity.modelUnconfirmed", { model: requestedModel }));
    }
    if (readAntigravityModel(input.configOptions, requestedModel) === requestedModel) {
      emitNamedEvent({ kind: "worker.model_kept", workerId, requestedModel, selectedModel: requestedModel, reason: "requested" });
      return input.configOptions;
    }
    const result = await connection.setSessionConfigOption({ sessionId, configId, value: requestedModel });
    if (!Array.isArray(result.configOptions)) {
      throw new RuntimeHttpError(409, t("runtime.antigravity.modelUnconfirmed", { model: requestedModel }));
    }
    const reported = readAntigravityModel(result.configOptions, requestedModel);
    if (reported !== requestedModel) {
      throw new RuntimeHttpError(409, t("runtime.antigravity.modelMismatch", {
        requested: requestedModel,
        reported: reported ?? t("runtime.model.noneReported"),
      }));
    }
    emitNamedEvent({ kind: "worker.model_pinned", workerId, requestedModel, selectedModel: requestedModel, reason: "requested" });
    return result.configOptions;
  } catch (error) {
    const message = error instanceof RuntimeHttpError
      ? error.message
      : t("runtime.antigravity.modelSelectionFailed", { model: requestedModel });
    emitNamedEvent({ kind: "worker.model_pin_failed", workerId, requestedModel, selectedModel: requestedModel,
      reason: error instanceof Error ? error.message : String(error) });
    emitNamedEvent({ kind: "error.surfaced", code: "worker.configuration.rejected", workerId, surface: "toast", message });
    throw new RuntimeHttpError(409, message);
  }
}

const MODEL_SLUG = /^[a-z0-9][a-z0-9._:/-]*$/i;

/**
 * `agy models` lists "every model identifier available to your account"; its
 * exact layout is undocumented, so accept JSON or one identifier per line and
 * ignore headings, bullets and trailing descriptions.
 */
export function parseAntigravityModels(output: string): Array<{ value: string; label: string }> {
  const text = output.replace(/\u001b\[[0-9;]*m/g, "").trim();
  const seen = new Set<string>();
  const models: Array<{ value: string; label: string }> = [];
  const add = (value: unknown, label?: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || !MODEL_SLUG.test(trimmed) || !/[a-z]/i.test(trimmed) || !/[-/.]/.test(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    models.push({ value: trimmed, label: typeof label === "string" && label.trim() ? label.trim() : trimmed });
  };

  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      const parsedRecord = asRecord(parsed);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsedRecord?.models) ? parsedRecord.models : [];
      for (const entry of list) {
        const record = asRecord(entry);
        if (record) add(record.id ?? record.value ?? record.name, record.displayName ?? record.label ?? record.name);
        else add(entry);
      }
      return models;
    } catch {
      // Fall through to line parsing.
    }
  }

  for (const line of text.split(/\r?\n/)) {
    const token = line.trim().replace(/^[-*•]\s*/, "").split(/\s+/)[0]?.replace(/[,:]$/, "");
    add(token, line.trim().split(/\t+/)[1]);
  }
  return models;
}

export function groupAntigravityModels(output: string) {
  const grouped = new Map<string, { value: string; label: string; efforts: string[] }>();
  for (const { value, label } of parseAntigravityModels(output)) {
    const { model, effort } = splitAntigravityModel(value);
    const entry = grouped.get(model) ?? {
      value: model,
      label: label === value ? model : label.replace(/\s*\((low|medium|high|xhigh)\)$/i, ""),
      efforts: [],
    };
    if (effort) entry.efforts.push(effort);
    grouped.set(model, entry);
  }
  return [...grouped.values()];
}
