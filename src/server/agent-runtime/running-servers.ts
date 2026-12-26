import { execFile } from "node:child_process";

/** A server nobody has talked to its agent about for a day no longer keeps that agent in memory. */
export const RUNNING_SERVER_MAX_IDLE_MS = 24 * 60 * 60_000;

const COMMAND_TIMEOUT_MS = 5_000;

type ProcessEntry = { pid: number; ppid: number; command: string };

/** Output of a listing command; lsof exits non-zero when nothing matches, which is not a failure. */
function list(command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error && (typeof error.code !== "number" || error.killed)) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/**
 * Processes the agent started, without its MCP servers: those belong to the
 * agent itself, and one that listens on a port is not a site the user opened.
 */
export function agentWorkProcesses(processes: readonly ProcessEntry[], rootPid: number) {
  const childrenOf = new Map<number, ProcessEntry[]>();
  for (const entry of processes) {
    const siblings = childrenOf.get(entry.ppid);
    if (siblings) siblings.push(entry);
    else childrenOf.set(entry.ppid, [entry]);
  }
  const found = new Set<number>();
  const queue = [rootPid];
  for (const pid of queue) {
    for (const child of childrenOf.get(pid) ?? []) {
      if (found.has(child.pid) || /\bmcp\b/i.test(child.command)) continue;
      found.add(child.pid);
      queue.push(child.pid);
    }
  }
  return found;
}

/**
 * Is the agent running a server, such as a dev server it left up for the user?
 * The server is a child of the agent's process, so stopping the agent stops it.
 */
export async function hasRunningServer(agentPid: number): Promise<boolean> {
  const processes = (await list("ps", ["-axo", "pid=,ppid=,command="])).split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
  });
  const pids = [...agentWorkProcesses(processes, agentPid)];
  if (pids.length === 0) return false;
  return (await list("lsof", ["-nP", "-a", "-p", pids.join(","), "-iTCP", "-sTCP:LISTEN", "-t"])).trim() !== "";
}
