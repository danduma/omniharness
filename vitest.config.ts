import { defineConfig } from "vitest/config";
import path from "path";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  test: {
    environment: "node",
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.{ts,tsx}"],
    exclude: ["tests/e2e/**"],
    // Lifecycle scenarios spawn subprocesses and assert against SSE
    // tails over real ports; the default 5s test timeout is too tight
    // under parallel CPU load. Bump to 20s as a floor — well-behaved
    // tests still finish in milliseconds.
    testTimeout: 20_000,
    // Many suites spawn real agent and runner subprocesses. One worker per
    // core starves them and turns timing assertions flaky; half the cores
    // keeps the full run green.
    maxWorkers: "50%",
  },
  plugins: [tsconfigPaths()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});
