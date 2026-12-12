import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { antigravityWindows, record } from "./windows";

const run = promisify(execFile);

// The desktop app publishes a private connection record for its local service.
// A stale record must never send the app's header to a reused port.
async function readHub(file: string, uid: number, signal: AbortSignal) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.uid !== uid || (stat.mode & 0o077) || stat.size > 4096) {
    throw new Error("Untrusted Antigravity connection record");
  }
  const { httpPort, csrfToken, pid } = record(JSON.parse(await readFile(file, "utf8")));
  if (typeof httpPort !== "number" || !Number.isInteger(httpPort) || httpPort < 1 || httpPort > 65535
    || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0
    || typeof csrfToken !== "string" || !csrfToken) {
    throw new Error("Invalid Antigravity connection record");
  }
  const { stdout } = await run("/usr/sbin/lsof", [
    "-nP", "-a", "-p", String(pid), `-iTCP:${httpPort}`, "-sTCP:LISTEN", "-Fpcu",
  ], { encoding: "utf8", timeout: 1_500, signal });
  const listener = stdout.split("\n");
  if (!listener.includes(`p${pid}`) || !listener.includes(`u${uid}`) || !listener.includes("clanguage_server")) {
    throw new Error("Antigravity listener mismatch");
  }

  const response = await fetch(
    `http://127.0.0.1:${httpPort}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
    {
      method: "POST", redirect: "error", signal,
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "X-Codeium-Csrf-Token": csrfToken,
      },
      body: JSON.stringify({ metadata: { ideName: "antigravity", locale: "en" } }),
    },
  );
  if (!response.ok) throw new Error("Antigravity quota request failed");
  const windows = antigravityWindows(await response.json());
  if (!windows.length) throw new Error("Empty Antigravity quota summary");
  return windows;
}

export async function desktopQuota(home: string) {
  const dir = join(home, ".gemini", "antigravity", "daemon");
  const uid = process.getuid?.();
  const stat = await lstat(dir);
  if (uid === undefined || !stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o022)) {
    throw new Error("Untrusted Antigravity daemon directory");
  }
  const files = (await readdir(dir)).filter((name) => /^hub_\d+\.json$/.test(name));
  const signal = AbortSignal.timeout(5_000);
  return Promise.any(files.slice(0, 4).map((name) => readHub(join(dir, name), uid, signal)));
}
