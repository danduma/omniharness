import type { AgentCliFailure } from "@/shared/agent-clis";

/** Sorts what an installer or CLI printed into a reason the interface can explain. */
export function classifyFailure(output: string): AgentCliFailure {
  if (/ENOSPC|no space left/i.test(output)) return "disk_full";
  if (/EACCES|EPERM|permission denied/i.test(output)) return "permission";
  if (/already (?:in progress|running)/i.test(output)) return "locked";
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRE|network|could not (?:connect|resolve)|registry did not answer|fetch failed/i.test(output)) return "network";
  return "failed";
}

/** The line that best says what went wrong, or the last thing printed. */
export function lastLine(output: string): string {
  const lines = output.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.findLast((line) => /error|fail|fatal|cannot|denied/i.test(line)) ?? lines.at(-1) ?? "";
}
