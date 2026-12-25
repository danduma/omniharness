// Long enough to answer the browser's local network permission prompt. Without
// a runner on this machine the connection is refused at once.
const LOCAL_RUNNER_TIMEOUT_MS = 20_000;

/**
 * A runner opened through Tailscale or a tunnel can still be on this machine.
 * Its address does not say so, so ask this machine's localhost if it is that
 * runner. Finding any server there is not enough: each machine has its own.
 */
export async function askLocalhostForRunner(
  runnerInstanceId: string,
  port: number,
) {
  try {
    const response = await fetch(
      `http://localhost:${port}/api/healthz?runner=${encodeURIComponent(runnerInstanceId)}`,
      { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(LOCAL_RUNNER_TIMEOUT_MS) },
    );
    return (await response.json() as { isRunner?: unknown }).isRunner === true;
  } catch {
    return false;
  }
}
