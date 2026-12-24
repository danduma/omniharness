import { t } from "@/lib/i18n";
import type { AgentCliNotice } from "@/interface/home/AgentCliManager";
import { WORKER_TYPE_LABELS } from "@/shared/worker-types";
import type { AgentCliFailure, AgentCliInfo } from "@/shared/agent-clis";

export function cliName(cli: AgentCliInfo) {
  const agent = WORKER_TYPE_LABELS[cli.workerType];
  return cli.terminalCopy ? t("agentClis.terminalCopy", { agent }) : agent;
}

export function failureText(failure: AgentCliFailure | undefined) {
  return t(`agentClis.failure.${failure ?? "failed"}`);
}

export function noticeText({ kind, cli }: AgentCliNotice) {
  const agent = cliName(cli);
  if (kind === "updated") return t("agentClis.notice.updated", { agent, version: cli.lastResult?.version ?? cli.version ?? "" });
  if (kind === "available") return t("agentClis.notice.available", { agent, version: cli.availableVersion ?? "" });
  return t(`agentClis.notice.${kind}`, { agent });
}

/** One line on where a CLI stands. `result` is what the last install or update came to. */
export function cliStatus(cli: AgentCliInfo, options: { unchecked: boolean; autoUpdate: boolean }): { text: string; tone: "muted" | "attention" | "error" } {
  if (cli.activity !== "idle") return { text: t(`agentClis.${cli.activity}`), tone: "muted" };
  const result = cli.lastResult;
  if (cli.waitingForIdle && options.autoUpdate) return { text: t("agentClis.waitingForIdle"), tone: "muted" };
  if (result?.outcome === "failed" && (cli.availableVersion || !cli.installed)) {
    return { text: t("agentClis.updateFailed", { reason: failureText(result.failure) }), tone: "error" };
  }
  if (!cli.installed) return { text: t("agentClis.notInstalled"), tone: "muted" };
  if (cli.availableVersion) return { text: t("agentClis.available", { version: cli.availableVersion }), tone: "attention" };
  if (options.unchecked) return { text: t("agentClis.unchecked"), tone: "muted" };
  if (result?.outcome === "updated" && result.version && result.previousVersion) {
    return { text: t("agentClis.updated", { previous: result.previousVersion, version: result.version }), tone: "muted" };
  }
  return { text: t("agentClis.current"), tone: "muted" };
}
