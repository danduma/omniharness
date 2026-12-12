import { afterEach, expect, it, vi } from "vitest";
import { getNamedEventsSince } from "@/server/events/named-events";
import { collectSubscription, SubscriptionSignInRequired } from "@/server/subscriptions/collect";

const { run, openTerminal } = vi.hoisted(() => ({ run: vi.fn(), openTerminal: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));
vi.mock("node-pty", () => ({ spawn: openTerminal }));
vi.mock("@/server/agent-runtime/tool-env", () => ({
  withManagedPath: () => ({ HOME: "/test-home" }),
  stripAmbientCodexSessionEnv: () => ({}),
}));
vi.mock("@/server/workers/availability", () => ({ antigravityKeychainCredentialsExist: vi.fn() }));

const account = { id: "local", provider: "claude", isolated: false, label: null } as const;
const auth = { loggedIn: true, authMethod: "claude.ai", email: "test@example.com", orgId: "org", subscriptionType: "max" };
const signedIn = { stdout: JSON.stringify(auth) };
const signedOut = { stdout: '{"loggedIn":false}', stderr: "Not logged in" };

function mockUsagePanel() {
  let send: (text: string) => void;
  openTerminal.mockReturnValue({
    onExit: vi.fn(),
    onData(listener: typeof send) {
      send = listener;
      send("❯ for shortcuts");
    },
    write(input: string) {
      if (input === "/usage") send("/usage Show session cost");
      if (input === "\r") send("Current session 25% used");
    },
    kill: vi.fn(),
  });
}

afterEach(() => { vi.resetAllMocks(); });

it.each([
  ["signIn", signedOut],
  ["unavailable", new Error("private CLI output")],
] as const)("keeps the configured Claude subscription when the default check fails (%s)", async (reason, error) => {
  run.mockResolvedValueOnce(signedIn).mockRejectedValueOnce(error);
  mockUsagePanel();
  const result = await collectSubscription(account);
  expect(result).toMatchObject({
    identity: expect.stringMatching(/^[a-f0-9]{64}$/), plan: "max",
    windows: [{ minutes: 300, remainingPercent: 75 }],
  });
  expect(run.mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBe("/test-home/.claude");
  expect(run.mock.calls[1][2].env.CLAUDE_CONFIG_DIR).toBeUndefined();
  expect(openTerminal.mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBe("/test-home/.claude");
  const events = getNamedEventsSince(0).events.map(({ event }) => event);
  expect(events).toContainEqual({ kind: "subscription.claude_default_check_failed", accountId: account.id, reason });
  expect(JSON.stringify(events)).not.toContain("private CLI output");
});

it("uses the default panel only for the same Claude identity", async () => {
  mockUsagePanel();
  run.mockResolvedValueOnce(signedIn).mockResolvedValueOnce(signedIn);
  const matching = await collectSubscription(account);
  expect(openTerminal.mock.calls[0][2].env.CLAUDE_CONFIG_DIR).toBeUndefined();
  run.mockResolvedValueOnce(signedIn).mockResolvedValueOnce({ stdout: JSON.stringify({ ...auth, orgId: "other" }) });
  const different = await collectSubscription(account);
  expect(openTerminal.mock.calls[1][2].env.CLAUDE_CONFIG_DIR).toBe("/test-home/.claude");
  expect(different.identity).toBe(matching.identity);
});

it("still requires sign-in when the configured Claude session is signed out", async () => {
  run.mockRejectedValueOnce(signedOut);
  await expect(collectSubscription(account)).rejects.toBeInstanceOf(SubscriptionSignInRequired);
  expect(run).toHaveBeenCalledTimes(1);
  expect(openTerminal).not.toHaveBeenCalled();
});
