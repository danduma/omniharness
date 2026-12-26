import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

/** What the server needs to install, build its interface and run. Nothing else is shipped. */
const SERVER_PATHS = [
  "apps/interface",
  "apps/mobile/package.json",
  "apps/mobile/src",
  "config",
  "public",
  "scripts",
  "shared",
  "src",
  ".env.example",
  ".nvmrc",
  "LICENSE",
  "README.md",
  "components.json",
  "drizzle.config.ts",
  "omniharness",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "postcss.config.mjs",
  "tsconfig.interface.json",
  "tsconfig.json",
  "tsconfig.runner.json",
  "tsconfig.shared.json",
];

/** Packs the server source the desktop app installs. Ignored files never get in. */
export function packServer(repoRoot, archivePath) {
  const files = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "-z", "--", ...SERVER_PATHS],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  ).split("\0").filter((file) => file && existsSync(path.join(repoRoot, file)));
  mkdirSync(path.dirname(archivePath), { recursive: true });
  execFileSync("tar", ["-czf", archivePath, "-T", "-"], {
    cwd: repoRoot,
    // Stops macOS from adding its own metadata files to the archive.
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    input: files.join("\n"),
  });
  return files;
}
