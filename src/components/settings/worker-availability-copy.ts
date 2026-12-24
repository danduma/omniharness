import type { WorkerAvailability } from "@/interface/home/types";
import { t } from "@/lib/i18n";

export function getWorkerSetupCommand(worker: WorkerAvailability) {
  if (!worker.availability.binary && worker.type === "antigravity") return t("settings.agents.antigravityInstallCommand");
  if (!worker.availability.binary) return worker.installation?.command ?? worker.type;
  return worker.authentication?.setupCommand ?? worker.installation?.command ?? worker.type;
}

export function hasPendingCliSetup(workers: WorkerAvailability[]): boolean {
  return workers.some((worker) => worker.type !== "gemini" && (
    worker.availability.status !== "ok"
    || worker.authentication?.status === "not_authenticated"
    || (worker.authentication?.status === "unknown" && worker.authentication.method !== "keyring" && worker.type !== "antigravity")
  ));
}

export function getWorkerAvailabilityMessage(worker: WorkerAvailability) {
  const command = getWorkerSetupCommand(worker);

  if (!worker.availability.binary) {
    return t("settings.agents.auth.notInstalled", { worker: worker.label, command });
  }

  if (worker.authentication?.status === "not_authenticated") {
    return t("settings.agents.auth.notAuthenticated", { worker: worker.label, command });
  }

  if (worker.authentication?.status === "unknown") {
    if (worker.type === "antigravity" || worker.authentication.method === "keyring") return t("settings.agents.auth.antigravityDeferred");
    return t("settings.agents.auth.unknown", { worker: worker.label, command });
  }

  if (worker.availability.status !== "ok") {
    return worker.availability.message || t("settings.agents.unavailableNow");
  }

  if (worker.authentication?.status === "authenticated" && worker.authentication.method === "keyring") {
    return t("settings.agents.auth.antigravitySavedLogin");
  }

  if (worker.authentication?.method === "api_key" && (worker.type === "codex" || worker.type === "claude")) {
    return t("settings.agents.auth.apiKey", { worker: worker.label });
  }

  return null;
}
