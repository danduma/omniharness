import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { collectSubscription, AntigravityDesktopRequired, SubscriptionSignInRequired } from "@/server/subscriptions/collect";
import { antigravityWindows } from "@/server/subscriptions/windows";

const { run, savedLogin, fetchSummary } = vi.hoisted(() => ({
  run: vi.fn(),
  savedLogin: vi.fn(),
  fetchSummary: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: run }),
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  lstat: async () => ({ uid: 501, mode: 0o600, isFile: () => true, isDirectory: () => true, size: 130 }),
  readdir: async () => ["hub_1234.json"],
  readFile: async () => JSON.stringify({ httpPort: 1234, pid: 4321, csrfToken: "private-hub-token" }),
}));
vi.mock("@/server/workers/availability", () => ({ antigravityKeychainCredentialsExist: savedLogin }));
vi.mock("@/server/agent-runtime/tool-env", () => ({
  withManagedPath: () => ({ HOME: "/test-home" }),
  stripAmbientCodexSessionEnv: () => ({}),
}));

const account = { id: "local", provider: "antigravity", isolated: false, label: null } as const;
const cliError = { stderr: "Please sign in to view account usage." };
const desktop = { response: { groups: [
  { displayName: "Gemini Models", buckets: [
    { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.7, resetTime: "2026-12-16T00:00:00Z" },
    { bucketId: "gemini-5h", window: "5h", remainingFraction: 0 },
  ] },
  { displayName: "Claude and GPT models", buckets: [
    { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1 },
  ] },
] } };

beforeEach(() => {
  vi.stubGlobal("process", { ...process, platform: "darwin", getuid: () => 501 });
  vi.stubGlobal("fetch", fetchSummary);
  savedLogin.mockReturnValue(true);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("reads the signed-in desktop when the headless CLI cannot see the login Keychain", async () => {
  run.mockRejectedValueOnce(cliError).mockResolvedValueOnce({ stdout: "p4321\nclanguage_server\nu501\n" });
  fetchSummary.mockResolvedValueOnce(Response.json(desktop));
  const result = await collectSubscription(account);
  expect(fetchSummary).toHaveBeenCalledWith(
    "http://127.0.0.1:1234/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary",
    expect.objectContaining({ redirect: "error", method: "POST" }),
  );
  expect(result.identity).toBeNull();
  expect(result.windows).toMatchObject([
    { group: "Gemini Models", minutes: 10080, remainingPercent: 70, resetsAt: Date.parse("2026-12-16T00:00:00Z") },
    { group: "Gemini Models", minutes: 300, remainingPercent: 0 },
    { group: "Claude and GPT models", minutes: 10080, remainingPercent: 100, resetsAt: null },
  ]);
  expect(JSON.stringify(result)).not.toContain("private-hub-token");
});

it("keeps a successful CLI report and matches the same window from desktop", async () => {
  run.mockResolvedValueOnce({ stdout: JSON.stringify({ groups: [
    { name: "Gemini Models", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0 }] },
  ] }) });
  const result = await collectSubscription(account);
  expect(result.windows).toEqual([antigravityWindows(desktop)[1]]);
  expect(run).toHaveBeenCalledTimes(1);
  expect(fetchSummary).not.toHaveBeenCalled();
});

it("rejects a stale listener and distinguishes a saved desktop login from signed-out state", async () => {
  for (const saved of [true, false]) {
    savedLogin.mockReturnValue(saved);
    run.mockRejectedValueOnce(cliError).mockResolvedValueOnce({ stdout: "p4321\ncother\nu501\n" });
    await expect(collectSubscription(account)).rejects.toBeInstanceOf(
      saved ? AntigravityDesktopRequired : SubscriptionSignInRequired,
    );
  }
  expect(fetchSummary).not.toHaveBeenCalled();
});
