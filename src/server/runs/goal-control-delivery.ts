import { dbClient } from "@/server/db";
import { goalControl } from "@/server/runs/goal-control";
import { goalControlDispatchCoordinator, redispatchGoalControl } from "@/server/runs/goal-control-dispatch";
import {
  defaultContinuationDependencies,
  findReachableWorker,
  isContinuationCoolingDown,
  markWorkerContinued,
  type StoppedWorkerDependencies,
} from "@/server/runs/goal-worker-continuation";
import { reviveGoalWorker } from "@/server/runs/goal-worker-revival";

type PendingGoalControl = { runId: string; workerId: string; status: string };

export type GoalDeliveryDependencies = StoppedWorkerDependencies & {
  /** Goals whose latest change the agent has not been given. */
  listPendingControls(): Promise<PendingGoalControl[]>;
  /** True when the agent refused a change because it was mid-turn. */
  hasParkedControl(runId: string): boolean;
  redeliver(runId: string): Promise<unknown>;
  revive(runId: string): Promise<unknown>;
};

const defaultDependencies: GoalDeliveryDependencies = {
  ...defaultContinuationDependencies,
  async listPendingControls() {
    const result = await dbClient.execute(
      `SELECT run_id, worker_id, status FROM run_goals
       WHERE control_method IS NULL AND worker_id IS NOT NULL AND acp_session_id IS NOT NULL
       ORDER BY updated_at ASC, run_id ASC`,
    );
    return result.rows.map((row) => ({
      runId: String(row.run_id),
      workerId: String(row.worker_id),
      status: String(row.status),
    }));
  },
  hasParkedControl: (runId) => goalControlDispatchCoordinator.hasDeferredControl(runId),
  redeliver: (runId) => redispatchGoalControl(runId),
  async revive(runId) {
    const snapshot = await goalControl.getGoal(runId);
    // Not awaited: the resumed session delivers the goal while it starts, and
    // the spawn stays open for the goal's first turn.
    if (snapshot) void reviveGoalWorker(snapshot);
  },
};

/**
 * Give agents the goals they have not received yet.
 *
 * An agent refuses a goal while it is mid-turn. The conversation sync replays
 * the refused goal when it settles that turn itself, but usually whoever sent
 * the message settles it first, and the sync then skips the finished run. The
 * goal sat undelivered until the user pressed retry (9c64c414ea49: 13 hours).
 *
 * This works from the goal row, so it covers every way a delivery can be lost,
 * including a restart. It waits until the agent is idle, and resumes the agent
 * when its process is gone.
 */
export async function deliverPendingGoalControls(dependencies: GoalDeliveryDependencies = defaultDependencies) {
  for (const control of await dependencies.listPendingControls()) {
    const active = control.status === "pending" || control.status === "pursuing";
    if (!active && !dependencies.hasParkedControl(control.runId)) continue;
    const found = await findReachableWorker(control, dependencies);
    if (found?.agentState === "idle") {
      await dependencies.redeliver(control.runId);
    } else if (found?.agentState === "stopped" && active) {
      const now = dependencies.now();
      if (isContinuationCoolingDown(control.runId, now)) continue;
      markWorkerContinued(control.runId, now);
      await dependencies.revive(control.runId);
    }
  }
}
