import { defineConfig } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Browser tests that seed control-plane state must never share the developer's
// real sqlite.db. Set one per Playwright invocation and pass it to both the
// test workers and the web-server child.
const configuredE2eRoot = process.env.OMNIHARNESS_E2E_ROOT?.trim()
  || process.env.OMNIHARNESS_ROOT?.trim();
const e2eRoot = configuredE2eRoot
  || path.join(tmpdir(), `omniharness-playwright-${process.pid}`);
if (!configuredE2eRoot) process.env.OMNIHARNESS_E2E_EPHEMERAL_ROOT = "1";
mkdirSync(e2eRoot, { recursive: true });
process.env.OMNIHARNESS_ROOT = e2eRoot;

// The server starts this instead of the developer's real Claude, which would
// answer on their plan. It is laid out like OmniHarness's own Claude install.
const claudeRoot = path.join(e2eRoot, "fake-claude");
const claudeBin = path.join(claudeRoot, "node_modules", ".bin");
mkdirSync(claudeBin, { recursive: true });
writeFileSync(
  path.join(claudeBin, "claude-agent-acp"),
  `#!/bin/sh\nexec "${process.execPath}" "${path.resolve("tests/e2e/fixtures/fake-claude-agent.cjs")}"\n`,
  { mode: 0o755 },
);
writeFileSync(path.join(claudeRoot, "active-install"), `${claudeRoot}\n`);

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "**/*.spec.ts",
  testIgnore: [
    "live/**",
    "autonomous-run.spec.ts",
  ],
  globalTeardown: "./tests/e2e/global-teardown.ts",
  workers: 1,
  use: {
    baseURL: "http://127.0.0.1:4010",
    channel: "chrome",
    launchOptions: {
      args: ["--enable-precise-memory-info"],
    },
  },
  webServer: {
    command: "AGENT_AUTO_UPDATE=false OMNIHARNESS_BRIDGE_URL=http://127.0.0.1:4012 MOCK_LLM=true OMNIHARNESS_AUTH_PASSWORD=test-password OMNIHARNESS_RUNNER_PORT=4011 OMNIHARNESS_INTERFACE_PORT=4010 OMNIHARNESS_VITE_RUNNER_URL=http://127.0.0.1:4011 OMNIHARNESS_TEST_BYPASS_AUTH=true OMNIHARNESS_E2E_BYPASS_AUTH=true pnpm dev",
    url: "http://127.0.0.1:4010",
    reuseExistingServer: true,
    timeout: 180000,
    env: {
      // This server would otherwise update the developer's real codex, claude, etc.
      AGENT_AUTO_UPDATE: "false",
      // Its own agent runtime. The default port is the developer's live one.
      OMNIHARNESS_BRIDGE_URL: "http://127.0.0.1:4012",
      OMNIHARNESS_CLAUDE_ACP_NPM_ROOT: claudeRoot,
      MOCK_LLM: "true",
      OMNIHARNESS_AUTH_PASSWORD: "test-password",
      OMNIHARNESS_RUNNER_PORT: "4011",
      OMNIHARNESS_INTERFACE_PORT: "4010",
      OMNIHARNESS_VITE_RUNNER_URL: "http://127.0.0.1:4011",
      OMNIHARNESS_TEST_BYPASS_AUTH: "true",
      OMNIHARNESS_E2E_BYPASS_AUTH: "true",
      OMNIHARNESS_ROOT: e2eRoot,
    },
  },
});
