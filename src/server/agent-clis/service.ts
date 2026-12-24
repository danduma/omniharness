import { eq } from "drizzle-orm";
import { listAgents } from "@/server/bridge-client";
import { db } from "@/server/db";
import { settings } from "@/server/db/schema";
import { emitNamedEvent } from "@/server/events/named-events";
import { AgentUpdatesManager } from "@/server/runner/agent-updates";
import { AGENT_AUTO_UPDATE_SETTING, type AgentCliSnapshot } from "@/shared/agent-clis";
import { normalizeWorkerType, type SupportedWorkerType } from "@/shared/worker-types";
import { AgentSignInManager } from "./sign-in";

const BUSY_CHECK_TIMEOUT_MS = 5_000;

/** The saved setting; until one is saved, the environment can turn updates off (test servers share this machine's real CLIs). */
async function isAutoUpdateEnabled() {
  const row = await db.select().from(settings).where(eq(settings.key, AGENT_AUTO_UPDATE_SETTING)).get();
  return (row?.value ?? process.env[AGENT_AUTO_UPDATE_SETTING]) !== "false";
}

/** Replacing a CLI mid-turn breaks that turn. If the bridge doesn't answer, assume one is running. */
async function isAgentBusy(workerType: SupportedWorkerType) {
  try {
    const agents = await listAgents({ timeoutMs: BUSY_CHECK_TIMEOUT_MS }) as Array<{ type?: unknown; state?: unknown }>;
    return agents.some((agent) => (agent.state === "working" || agent.state === "starting")
      && typeof agent.type === "string" && normalizeWorkerType(agent.type) === workerType);
  } catch {
    // Reported by the updater as agent.update_skipped with reason in_use.
    return true;
  }
}

export type AgentCliService = {
  updates: AgentUpdatesManager;
  signIns: AgentSignInManager;
  snapshot(): Promise<AgentCliSnapshot>;
  start(): void;
  stop(): Promise<void>;
};

let service: AgentCliService | null = null;

export function createAgentCliService(options: {
  repositoryRoot: string;
  onCliChanged: () => Promise<void>;
}): AgentCliService {
  // One at a time: a refresh already under way may have read a CLI before it changed.
  let refreshed = Promise.resolve();
  const updates = new AgentUpdatesManager({
    repositoryRoot: options.repositoryRoot,
    isAutoUpdateEnabled,
    isAgentBusy,
    onCliChanged: () => {
      refreshed = refreshed.then(options.onCliChanged).catch((error) => {
        emitNamedEvent({ kind: "agent.update_state_failed", path: "worker-catalog", reason: error instanceof Error ? error.message : String(error) });
      });
    },
  });
  const signIns = new AgentSignInManager({
    isInstalled: (id) => updates.isInstalled(id),
    install: (id) => updates.install(id),
  });
  const created: AgentCliService = {
    updates,
    signIns,
    snapshot: async () => ({ ...await updates.snapshot(), signIns: signIns.snapshot() }),
    start: () => updates.start(),
    async stop() {
      if (service === created) service = null;
      await Promise.all([signIns.stop(), updates.stop()]);
    },
  };
  service = created;
  return created;
}

/** The runner's CLI service, or null in processes that don't look after CLIs. */
export function getAgentCliService(): AgentCliService | null {
  return service;
}
