import { Download, Loader2, LogIn } from "lucide-react";
import { Button } from "@/components/ui/button";
import { agentCliManager, isBusy } from "@/interface/home/AgentCliManager";
import type { WorkerAvailability } from "@/interface/home/types";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { isRunnerOnThisMachine } from "@/lib/use-open-local-service";
import { useActiveRunnerOrigin } from "@/lib/use-open-project-html";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";

/** The one button that gets this agent ready, or null when it has to be set up by hand. */
export function useAgentSetup(worker: WorkerAvailability, onSignInClaude?: () => void) {
  const { snapshot } = useManagerSnapshot(agentCliManager);
  const getOrigin = useActiveRunnerOrigin();
  const cli = snapshot?.clis.find((entry) => entry.workerType === worker.type && !entry.terminalCopy);
  if (!cli) return null;

  const missing = !worker.availability.binary && !cli.installed;
  if (isBusy(cli)) return { kind: "busy" as const, missing, run: null, label: t(`agentClis.${cli.activity}`) };
  if (missing && !cli.canInstall) return null;
  if (worker.type === "codex" || worker.type === "antigravity") {
    const type = worker.type;
    return {
      kind: "sign_in" as const,
      missing,
      label: t(`agentClis.signIn.${type}`),
      // Codex's own page returns to the runner's computer, so elsewhere it needs a code.
      run: () => void agentCliManager.startSignIn(type, isRunnerOnThisMachine(getOrigin()) ? "browser" : "code"),
    };
  }
  if (worker.type === "claude" && onSignInClaude) {
    return {
      kind: "sign_in" as const,
      missing,
      label: t("agentClis.signIn.claude"),
      run: () => void agentCliManager.ensureInstalled("claude").then((installed) => { if (installed) onSignInClaude(); }),
    };
  }
  // OpenCode has no single account to sign in to; only its install is one click.
  return missing ? { kind: "install" as const, missing, label: t("agentClis.install"), run: () => void agentCliManager.install(cli.id) } : null;
}

export function AgentSetupButton({ setup, variant = "default", className }: {
  setup: NonNullable<ReturnType<typeof useAgentSetup>>;
  variant?: "default" | "outline" | "ghost";
  className?: string;
}) {
  useI18nSnapshot();
  return (
    <Button variant={variant} className={className} disabled={!setup.run} onClick={setup.run ?? undefined}>
      {setup.kind === "busy" ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : setup.kind === "install" ? <Download aria-hidden="true" /> : <LogIn aria-hidden="true" />}
      {setup.label}
    </Button>
  );
}
