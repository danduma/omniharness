import path from "node:path";
import { createAgentCliService } from "@/server/agent-clis/service";
import { refreshCatalogAfterCliChange } from "@/runtime/http/routes/agents-catalog";
import { dbReady } from "@/server/db";
import { emitNamedEvent } from "@/server/events/named-events";
import {
  ensureClaudeModelGatewayStartedAtBoot,
  getClaudeModelGatewayService,
} from "@/server/integrations/claude-model-gateway";
import { reclaimOrphanedDeliveringMessages } from "@/server/conversations/queued-messages";
import { resumeAcceptedDirectMessageDeliveries } from "@/server/conversations/send-message";
import { repairLeakedConversationTitles } from "@/server/conversations/agent-session-title";
import { compactGoalControlHistory, recoverGoalOutboxAtStartup, stopGoalOutboxDelivery } from "@/server/runs/goal-outbox";
import { recoverPendingGoalControlsAtStartup } from "@/server/runs/goal-control-dispatch";
import { ensureRuntimeWatchdogStarted } from "@/server/runtime/watchdog";
import { getTerminalManager } from "@/server/terminal/terminal-manager";
import { createOmniRuntime } from "@/runtime";
import { buildRuntimeBootstrap } from "@/runtime/bootstrap";
import { startOmniServer, type OmniServerHandle } from "@/runtime/http/server";
import { createOmniRuntimeHttpRegistry } from "@/runtime/http/routes";
import { createNodeManagedBridgeController } from "./bridge-dependencies";
import { createBridgeNamedEventForwarder } from "@/server/events/bridge-event-forwarder";
import type { RunnerConfig } from "./config";
import { RunnerReadinessManager } from "./readiness-manager";
import { acquireRunnerLock } from "./runner-lock";
import { emitRunnerStaticUiStatus } from "./static-ui-status";
import { configureRunnerLocalPort, configureRunnerReadinessSource } from "./identity";
import { getClaudeAccountAuthService } from "@/server/accounts/claude-account-auth-service";
import { configureAgentPeersEndpoint } from "@/server/agent-peers/mcp-config";
import { readClaudeModelGatewaySettings } from "@/server/integrations/claude-model-gateway/settings";
import { resolveRestartControlConfig } from "@/server/restart-control";
import { stopVoiceService } from "@/server/voice/service";
import { localPortShareManager } from "@/server/tailscale/local-port-share";

export interface RunnerProcessHandle {
  origin: string;
  readiness: RunnerReadinessManager;
  stop(): Promise<void>;
}

function isLoopbackBridge(bridgeUrl: string) {
  const hostname = new URL(bridgeUrl).hostname;
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

function portOf(value: string) {
  const url = new URL(value);
  return Number(url.port || (url.protocol === "https:" ? 443 : 80));
}

function buildBridgeEnvironment(config: RunnerConfig) {
  const parsed = new URL(config.bridgeUrl);
  return {
    ...process.env,
    OMNIHARNESS_ROOT: config.instanceRoot,
    OMNIHARNESS_BRIDGE_URL: config.bridgeUrl,
    OMNIHARNESS_AGENT_RUNTIME_HOST: parsed.hostname,
    OMNIHARNESS_AGENT_RUNTIME_PORT:
      parsed.port || (parsed.protocol === "https:" ? "443" : "80"),
  };
}

function bootstrapSearchParams(
  requestUrl: string,
  selectedRunId: string | null,
) {
  const values: Record<string, string | string[] | undefined> = {};
  const url = new URL(requestUrl);
  for (const [key, value] of url.searchParams) {
    const current = values[key];
    values[key] = current === undefined
      ? value
      : Array.isArray(current)
        ? [...current, value]
        : [current, value];
  }
  if (selectedRunId) {
    values.run = selectedRunId;
  }
  return values;
}

export async function startRunnerProcess(
  config: RunnerConfig,
): Promise<RunnerProcessHandle> {
  const runnerLock = acquireRunnerLock({
    lockPath: config.runnerLockPath,
    record: {
      pid: process.pid,
      host: config.host,
      port: config.port,
      startedAt: Date.now(),
    },
  });
  const agentClis = createAgentCliService({ repositoryRoot: config.repositoryRoot, onCliChanged: refreshCatalogAfterCliChange });
  let server: OmniServerHandle | null = null;
  let stopped = false;
  const releaseLockOnExit = () => runnerLock.release();
  process.once("exit", releaseLockOnExit);

  const bridge = createNodeManagedBridgeController({
    bridgeUrl: config.bridgeUrl,
    bridgeLockPath: config.bridgeLockPath,
    command: process.execPath,
    args: [
      "--import",
      "tsx",
      path.join(config.repositoryRoot, "scripts", "agent-runtime.ts"),
    ],
    cwd: config.repositoryRoot,
    env: buildBridgeEnvironment(config),
    manage: config.manageBridge && isLoopbackBridge(config.bridgeUrl),
  });
  const readiness = new RunnerReadinessManager(bridge);
  configureRunnerReadinessSource(readiness);
  // The bridge runs the ACP clients in its own process, with its own named-event
  // ring buffer. Only this process serves SSE, so without the forwarder every
  // event emitted over there reaches no client.
  const bridgeEventForwarder = createBridgeNamedEventForwarder({ bridgeUrl: config.bridgeUrl });

  try {
    await dbReady;
    // Before startup recovery can relaunch workers, so they get peer tools too.
    configureAgentPeersEndpoint({ host: config.host, port: config.port, repositoryRoot: config.repositoryRoot });
    await recoverGoalOutboxAtStartup();
    await compactGoalControlHistory();
    // Deliveries do not survive a restart; reclaim any row their death orphaned.
    await reclaimOrphanedDeliveringMessages().catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      emitNamedEvent({
        kind: "conversation.delivery_reclaim_failed",
        runId: null,
        messageId: null,
        reason,
      });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "conversation.delivery_recovery_failed",
        message: `Could not inspect interrupted message deliveries: ${reason}`,
        surface: "log",
        cause: error instanceof Error ? { name: error.name, message: error.message } : null,
      });
      process.stderr.write(
        `[runner] failed to reclaim orphaned queued messages: ${reason}\n`,
      );
    });
    // Titles poisoned before the guard existed cannot repair themselves: the
    // agent that wrote one keeps echoing the prompt, so nothing clean ever
    // overwrites it.
    await repairLeakedConversationTitles()
      .then((repaired) => {
        if (repaired > 0) {
          process.stdout.write(`[runner] repaired ${repaired} leaked conversation title(s)\n`);
        }
      })
      .catch((error) => {
        process.stderr.write(
          `[runner] failed to repair leaked conversation titles: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
    await ensureRuntimeWatchdogStarted();
    await ensureClaudeModelGatewayStartedAtBoot();
    await bridge.start();
    await resumeAcceptedDirectMessageDeliveries();
    bridgeEventForwarder.start();
    const claudeAccountAuthService = await getClaudeAccountAuthService({ instanceRoot: config.instanceRoot });
    await claudeAccountAuthService.reconcileAtStartup();
    await recoverPendingGoalControlsAtStartup();

    const runtime = createOmniRuntime({
      surface: "web",
      label: "OmniHarness Server",
      hooks: {
        async onStop() {
          claudeAccountAuthService.shutdown();
          await stopVoiceService();
          localPortShareManager.closeAll();
          getTerminalManager().killAll();
          await getClaudeModelGatewayService().shutdown();
          await bridgeEventForwarder.stop();
          await bridge.stop();
        },
      },
    });
    server = await startOmniServer({
      runtime,
      registry: createOmniRuntimeHttpRegistry(),
      host: config.host,
      port: config.port,
      surface: "web",
      staticDir: config.staticDir,
      staticDirExplicit: config.staticDirExplicit,
      staticMode: "web",
      interfaceDevUrl: config.interfaceDevUrl,
      buildStaticBootstrap: ({ request, selectedRunId }) =>
        buildRuntimeBootstrap({
          searchParams: bootstrapSearchParams(request.url, selectedRunId),
          requestHeaders: request.headers,
          includeInitialData: false,
        }),
    });
    const runnerPort = server.getPort();
    configureRunnerLocalPort(runnerPort);
    configureAgentPeersEndpoint({ host: config.host, port: runnerPort, repositoryRoot: config.repositoryRoot });
    localPortShareManager.configure({
      // Privileged local services: agent output must not be able to publish them.
      getReservedPorts: async () => [
        runnerPort,
        portOf(config.bridgeUrl),
        resolveRestartControlConfig(config.repositoryRoot, process.env).port,
        portOf((await readClaudeModelGatewaySettings()).baseUrl),
      ],
    });
    agentClis.start();
    emitRunnerStaticUiStatus(config, server.staticUiEnabled);
    readiness.markHttpListening(server.origin);
    emitNamedEvent({
      kind: "runner.started",
      origin: server.origin,
      bridgeUrl: config.bridgeUrl,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    emitNamedEvent({
      kind: "runner.start_failed",
      reason,
      host: config.host,
      port: config.port,
    });
    emitNamedEvent({
      kind: "error.surfaced",
      code: "runner.start_failed",
      message: reason,
      surface: "log",
      cause: error instanceof Error
        ? { name: error.name, message: error.message }
        : null,
    });
    await agentClis.stop();
    await bridgeEventForwarder.stop().catch(() => undefined);
    await bridge.stop().catch(() => undefined);
    stopGoalOutboxDelivery();
    runnerLock.release();
    process.off("exit", releaseLockOnExit);
    configureRunnerReadinessSource(null);
    throw error;
  }

  return {
    origin: server.origin,
    readiness,
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      readiness.markStopping();
      await agentClis.stop();
      try {
        await server?.stop();
      } finally {
        stopGoalOutboxDelivery();
        await bridgeEventForwarder.stop().catch(() => undefined);
        await bridge.stop().catch(() => undefined);
        runnerLock.release();
        process.off("exit", releaseLockOnExit);
        readiness.markStopped();
        configureRunnerReadinessSource(null);
      }
    },
  };
}
