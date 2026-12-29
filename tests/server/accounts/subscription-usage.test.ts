import { afterEach, describe, expect, it, vi } from "vitest";
import { getNamedEventsSince } from "@/server/events/named-events";
import { SubscriptionSignInRequired } from "@/server/subscriptions/collect";
import { subscriptionAccounts, SubscriptionService } from "@/server/subscriptions/service";
import { antigravityWindows, claudeWindows, codexWindows } from "@/server/subscriptions/windows";
import type { accounts } from "@/server/db/schema";

const now = Date.parse("2026-12-31T23:40:00Z");
const row = {
  id: "local-session-codex", enabled: true, type: "external", cliType: "codex",
  authMode: "local_session", createdAt: new Date(now), authRef: "do-not-export",
} as typeof accounts.$inferSelect;
afterEach(() => { vi.useRealTimers(); });

describe("provider quota windows", () => {
  it("uses Codex durations rather than primary/secondary position and avoids copying the fallback bucket", () => {
    const weekly = { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1797496256 };
    const limits = { primary: weekly, secondary: null };
    expect(codexWindows({ rateLimits: limits })).toMatchObject([
      { minutes: 10080, remainingPercent: 90, resetsAt: 1797496256000 },
    ]);
    const result = codexWindows({ rateLimits: limits, rateLimitsByLimitId: {
      other: { primary: { usedPercent: 101, windowDurationMins: 300 } },
      codex: { ...limits, secondary: { usedPercent: 0, windowDurationMins: 300 } },
    } });
    expect(result.map((w) => w.remainingPercent)).toEqual([90, 100, 0]);
  });

  it("handles compressed Claude panel text, model windows, midnight and the year boundary", () => {
    const windows = claudeWindows(`Current session ██▌ 5%used
      Resets 1:59am (UTC) Currentweek(allmodels) ▇ 15% used Resets Jan 2 at 6:59pm (UTC)
      Current week (Fable) ▇ 40%left Resets Jan 3 at 9am (UTC)
      What's contributing to your usage? 5% sessions`, now);
    expect(windows).toMatchObject([
      { group: null, minutes: 300, remainingPercent: 95, resetsAt: Date.parse("2027-01-01T01:59Z") },
      { group: null, minutes: 10080, remainingPercent: 85, resetsAt: Date.parse("2027-01-02T18:59Z") },
      { group: "Fable", minutes: 10080, remainingPercent: 40, resetsAt: Date.parse("2027-01-03T09:00Z") },
    ]);
    expect(claudeWindows("Usage credits 15% used")).toEqual([]);
  });

  it("reads Claude weekly resets that name the next year", () => {
    const windows = claudeWindows([
      "Current session: 15% used · 50m of 5h · resets Dec 29 at 2:30pm (UTC)",
      "Current week (all models): 14% used · day 1 of 7 · resets Jan 4, 2027 at 6pm (UTC)",
      "Current week (Fable): 0% used · resets Jan 4, 2027 at 6pm (UTC)",
    ].join("\n"), Date.parse("2026-12-29T10:20:00Z"));
    expect(windows.map((window) => window.resetsAt)).toEqual([
      Date.parse("2026-12-29T14:30Z"), Date.parse("2027-01-04T18:00Z"), Date.parse("2027-01-04T18:00Z"),
    ]);
  });

  it("preserves Antigravity groups, fractions, zero quotas and count-only buckets", () => {
    expect(antigravityWindows({ command: { data: { groups: [
      { name: "Gemini", buckets: [
        { id: "w", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-31T23:40Z" },
        { id: "h", window: "5h", remaining_fraction: 0.95 },
      ] },
      { name: "Other", buckets: [{ id: "n", remaining_count: 7 }, { id: "x" }, { id: "disabled", disabled: true, remaining_fraction: 1 }] },
    ] } } })).toMatchObject([
      { group: "Gemini", minutes: 10080, remainingPercent: 0, resetsAt: now },
      { group: "Gemini", minutes: 300, remainingPercent: 95 },
      { group: "Other", remainingCount: 7, remainingPercent: null },
    ]);
  });
});

describe("read-only runner checks", () => {
  it("only probes enabled supported CLI accounts outside lifecycle operations", () => {
    const sources = subscriptionAccounts([row,
      { ...row, id: "api", type: "api" },
      { ...row, id: "profile", authMode: "credential_profile" },
      { ...row, id: "busy", lifecycleOperationId: "login" },
      { ...row, id: "disabled", enabled: false },
      { ...row, id: "claude-2", cliType: "claude", authMode: "isolated_cli_home" },
    ]);
    expect([...sources.values()].map(({ id }) => id)).toEqual([row.id, "claude-2"]);
  });

  it("shares concurrent requests, retains dated results on failure, clears on logout and emits safe events", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const collect = vi.fn().mockResolvedValueOnce({
      identity: "opaque", plan: "pro", windows: codexWindows({ rateLimits: { primary: { usedPercent: 5 } } }),
    }).mockRejectedValueOnce(new Error("do-not-export")).mockRejectedValueOnce(new SubscriptionSignInRequired());
    const service = new SubscriptionService(collect);
    const [first, second] = await Promise.all([service.read([row], false), service.read([row], true)]);
    expect(first).toEqual(second);
    expect(collect).toHaveBeenCalledTimes(1);
    vi.setSystemTime(now + 12_000);
    const stale = await service.read([row], true);
    expect(stale[0]).toMatchObject({ problem: "unavailable", observedAt: now, windows: first[0].windows });
    vi.setSystemTime(now + 24_000);
    const loggedOut = await service.read([row], true);
    expect(loggedOut[0]).toMatchObject({ problem: "signIn", identity: null, windows: [] });
    const events = getNamedEventsSince(0).events.map(({ event }) => event);
    expect(events).toContainEqual(expect.objectContaining({ kind: "subscription.probe_finished", status: "available" }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "error.surfaced", code: "subscription.probe_failed", accountId: row.id }));
    expect(JSON.stringify({ events, first, stale })).not.toContain("do-not-export");
  });
});
