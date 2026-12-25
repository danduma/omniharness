import { afterEach, expect, it, vi } from "vitest";
import { collectSubscription, SubscriptionSignInRequired } from "@/server/subscriptions/collect";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));
vi.mock("@/server/agent-runtime/tool-env", () => ({
  withManagedPath: () => ({ HOME: "/test-home" }),
  stripAmbientCodexSessionEnv: () => ({}),
}));
vi.mock("@/server/workers/availability", () => ({ antigravityKeychainCredentialsExist: vi.fn() }));

const account = { id: "local", provider: "claude", isolated: false, label: null } as const;
const auth = { loggedIn: true, authMethod: "claude.ai", email: "test@example.com", orgId: "org", subscriptionType: "max" };
const signedIn = { stdout: JSON.stringify(auth) };
const signedOut = { stdout: '{"loggedIn":false}', stderr: "Not logged in" };

afterEach(() => { vi.resetAllMocks(); vi.useRealTimers(); });

// Trimmed output of `claude -p /usage` from Claude Code 2.1.358.
const usage = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current session: 68% used · 2h 12m of 5h · resets Dec 25 at 6am (UTC)",
  "Current week (all models): 44% used · day 4 of 7 · resets Dec 28 at 6pm (UTC)",
  "Current week (Fable): 3% used · resets Dec 28 at 6pm (UTC)",
  "",
  "What's contributing to your usage?",
  "Last 24h · 646 requests · 11 sessions",
  "  77%  Start fresh when you switch tasks · run /clear",
].join("\n");

it("reads usage from the configured session without opening Claude's terminal UI", async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 25, 3), toFake: ["Date"] });
  run.mockResolvedValueOnce(signedIn).mockResolvedValueOnce({ stdout: JSON.stringify({ result: usage }) });

  await expect(collectSubscription(account)).resolves.toEqual({
    identity: expect.stringMatching(/^[a-f0-9]{64}$/),
    plan: "max",
    windows: [
      { id: "[null,300]", group: null, minutes: 300, remainingPercent: 32, remainingCount: null, resetsAt: Date.UTC(2026, 11, 25, 6) },
      { id: "[null,10080]", group: null, minutes: 10080, remainingPercent: 56, remainingCount: null, resetsAt: Date.UTC(2026, 11, 28, 18) },
      { id: '["Fable",10080]', group: "Fable", minutes: 10080, remainingPercent: 97, remainingCount: null, resetsAt: Date.UTC(2026, 11, 28, 18) },
    ],
  });

  expect(run).toHaveBeenCalledTimes(2);
  const [command, args, options] = run.mock.calls[1];
  expect(command).toBe("claude");
  expect(args.slice(0, 2)).toEqual(["-p", "/usage"]);
  expect(args).toContain("--no-session-persistence");
  expect(options.env).toMatchObject({ CLAUDE_CONFIG_DIR: "/test-home/.claude", TZ: "UTC" });
});

it("still requires sign-in when the configured Claude session is signed out", async () => {
  run.mockRejectedValueOnce(signedOut);
  await expect(collectSubscription(account)).rejects.toBeInstanceOf(SubscriptionSignInRequired);
  expect(run).toHaveBeenCalledTimes(1);
});
