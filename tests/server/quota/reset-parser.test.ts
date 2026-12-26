import { describe, expect, it } from "vitest";
import {
  extractQuotaResetInfo,
  normalizeQuotaResumeAt,
  parseQuotaResetText,
  providerQuotaNoticeText,
} from "@/server/quota/reset-parser";

const now = new Date("2026-05-10T10:00:00+08:00");

describe("quota reset parser", () => {
  it("prefers Retry-After seconds from header-like errors", () => {
    const error = Object.assign(new Error("429 quota exceeded"), {
      status: 429,
      headers: { "retry-after": "300" },
    });

    const info = extractQuotaResetInfo(error, { now });

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "retry-after-header",
      confidence: "high",
      retryAfterMs: 300_000,
    });
    expect(info.resetAt?.getTime()).toBe(now.getTime() + 300_000);
  });

  it("parses Retry-After HTTP-date values", () => {
    const info = extractQuotaResetInfo({
      statusCode: 429,
      message: "quota exceeded",
      headers: new Map([["Retry-After", "Sun, 10 May 2026 11:30:00 GMT"]]),
    }, { now });

    expect(info.source).toBe("retry-after-header");
    expect(info.confidence).toBe("high");
    expect(info.resetAt?.toISOString()).toBe("2026-05-10T11:30:00.000Z");
  });

  it("parses ISO timestamps with explicit offsets", () => {
    const info = parseQuotaResetText(
      "quota exceeded until 2026-05-10T18:00:00+08:00",
      { now },
    );

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "absolute-timestamp",
      confidence: "high",
    });
    expect(info.resetAt?.toISOString()).toBe("2026-05-10T10:00:00.000Z");
  });

  it("parses common date and time reset phrases", () => {
    const info = parseQuotaResetText(
      "Please try again after May 10, 2026 6:00 PM GMT+8.",
      { now },
    );

    expect(info.source).toBe("absolute-timestamp");
    expect(info.confidence).toBe("medium");
    expect(info.resetAt?.toISOString()).toBe("2026-05-10T10:00:00.000Z");
  });

  it("parses relative durations", () => {
    const info = parseQuotaResetText("try again in 4h 12m", { now });

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "relative-duration",
      confidence: "high",
      retryAfterMs: 15_120_000,
    });
    expect(info.resetAt?.getTime()).toBe(now.getTime() + 15_120_000);
  });

  it("rolls time-only reset phrases to the next day when already passed", () => {
    const localNow = new Date(2026, 4, 10, 10, 0, 0, 0);
    const info = parseQuotaResetText("quota exhausted until 9:30 AM", { now: localNow });

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "time-of-day",
      confidence: "medium",
    });
    expect(info.resetAt?.getFullYear()).toBe(2026);
    expect(info.resetAt?.getMonth()).toBe(4);
    expect(info.resetAt?.getDate()).toBe(11);
    expect(info.resetAt?.getHours()).toBe(9);
    expect(info.resetAt?.getMinutes()).toBe(30);
  });

  it("parses Claude session-limit reset text without a space before AM/PM", () => {
    // 2026-07-05T08:00:00Z is 10:00am in Europe/Madrid (CEST, UTC+2).
    const madridNow = new Date("2026-07-05T08:00:00.000Z");
    const info = parseQuotaResetText("You've hit your session limit · resets 10:40am (Europe/Madrid)", { now: madridNow });

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "time-of-day",
      confidence: "medium",
    });
    expect(info.resetAt?.toISOString()).toBe("2026-07-05T08:40:00.000Z");
    expect(info.retryAfterMs).toBe(40 * 60_000);
  });

  it("keeps the named reset date in Claude limit text", () => {
    // 2026-08-02T17:34:00Z is 7:34pm in Europe/Madrid (CEST, UTC+2).
    const madridNow = new Date("2026-08-02T17:34:00.000Z");
    const info = parseQuotaResetText(
      "You've hit your limit · resets Aug 3 at 8pm (Europe/Madrid)",
      { now: madridNow },
    );

    expect(info).toMatchObject({
      isQuotaError: true,
      source: "absolute-timestamp",
      confidence: "medium",
    });
    expect(info.resetAt?.toISOString()).toBe("2026-08-03T18:00:00.000Z");
  });

  it("does not treat a partial weekly usage notice as quota exhaustion", () => {
    const localNow = new Date(2026, 7, 2, 19, 34, 0, 0);
    const info = parseQuotaResetText(
      "You've used 76% of your weekly limit · resets Aug 3 at 8pm (Europe/Madrid)",
      { now: localNow },
    );

    expect(info).toMatchObject({
      isQuotaError: false,
      resetAt: null,
      retryAfterMs: null,
    });
  });

  it("classifies quota text without reset as unschedulable", () => {
    const info = parseQuotaResetText("quota exceeded for this account", { now });

    expect(info).toMatchObject({
      isQuotaError: true,
      resetAt: null,
      retryAfterMs: null,
      source: "quota-without-reset",
      confidence: "low",
    });
  });

  it("does not classify generic overload 429s as quota waits", () => {
    const info = extractQuotaResetInfo(
      Object.assign(new Error("429 too many requests: server overloaded"), { status: 429 }),
      { now },
    );

    expect(info).toMatchObject({
      isQuotaError: false,
      resetAt: null,
      source: "quota-without-reset",
      confidence: "low",
    });
  });

  it("normalizes resume times with grace and max wait policy", () => {
    const schedulable = parseQuotaResetText("reset in 5 hours", { now });
    const tooLong = parseQuotaResetText("reset in 30 hours", { now });

    expect(normalizeQuotaResumeAt(schedulable, {
      now,
      quotaResetGraceMs: 1_000,
      maxQuotaWaitMs: 24 * 60 * 60_000,
    })?.getTime()).toBe(now.getTime() + 5 * 60 * 60_000 + 1_000);

    expect(normalizeQuotaResumeAt(tooLong, {
      now,
      quotaResetGraceMs: 1_000,
      maxQuotaWaitMs: 24 * 60 * 60_000,
    })).toBeNull();
  });

  it("walks nested error causes without losing reset text", () => {
    const error = Object.assign(new Error("model failed"), {
      cause: Object.assign(new Error("quota exceeded until 2026-05-10T18:00:00+08:00"), {
        statusCode: 429,
      }),
    });

    const info = extractQuotaResetInfo(error, { now });

    expect(info.isQuotaError).toBe(true);
    expect(info.source).toBe("absolute-timestamp");
    expect(info.resetAt?.toISOString()).toBe("2026-05-10T10:00:00.000Z");
  });

  it("recognizes Claude 5-hour, named-date, and monthly spend quota notices while ignoring quotes", () => {
    expect(providerQuotaNoticeText("You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)"))
      .toBe("You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)");
    expect(providerQuotaNoticeText("Plan 034 is written.You've hit your 5-hour limit · resets 9pm (Europe/Madrid)"))
      .toBe("You've hit your 5-hour limit · resets 9pm (Europe/Madrid)");
    expect(providerQuotaNoticeText("You've hit your limit · resets Aug 3 at 8pm (Europe/Madrid)"))
      .toBe("You've hit your limit · resets Aug 3 at 8pm (Europe/Madrid)");
    expect(providerQuotaNoticeText("You've hit your weekly limit · resets Nov 2 at 7pm (Europe/Madrid)"))
      .toBe("You've hit your weekly limit · resets Nov 2 at 7pm (Europe/Madrid)");
    expect(providerQuotaNoticeText(
      "You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message · your session limit resets 8:50pm (Europe/Madrid)",
    )).toBe(
      "You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message · your session limit resets 8:50pm (Europe/Madrid)",
    );
    expect(providerQuotaNoticeText("You've hit your 5-hour limit")).toBe("You've hit your 5-hour limit");
    expect(providerQuotaNoticeText("> You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)")).toBeNull();
    expect(providerQuotaNoticeText("The logs showed \"You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)")).toBeNull();
  });

  it("resolves Claude time-of-day and named-month resets in the stated IANA timezone", () => {
    // 2026-12-25T12:00:00Z is 20:00 (8:00pm) in Asia/Shanghai (UTC+8).
    const beforeReset = new Date("2026-12-25T12:00:00.000Z");
    const shanghaiInfo = parseQuotaResetText(
      "You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)",
      { now: beforeReset },
    );
    expect(shanghaiInfo).toMatchObject({
      isQuotaError: true,
      source: "time-of-day",
      retryAfterMs: 50 * 60_000,
    });
    expect(shanghaiInfo.resetAt?.toISOString()).toBe("2026-12-25T12:50:00.000Z");

    // 2026-12-25T13:00:00Z is 21:00 (9:00pm) in Asia/Shanghai, so 8:50pm rolls to tomorrow in Shanghai.
    const afterReset = new Date("2026-12-25T13:00:00.000Z");
    const rolledInfo = parseQuotaResetText(
      "You've hit your 5-hour limit · resets 8:50pm (Asia/Shanghai)",
      { now: afterReset },
    );
    expect(rolledInfo.resetAt?.toISOString()).toBe("2026-12-26T12:50:00.000Z");

    // Nov 2, 2026 is CET (UTC+1) in Europe/Madrid, so 7pm Europe/Madrid is 18:00Z.
    const namedDateInfo = parseQuotaResetText(
      "You've hit your weekly limit · resets Nov 2 at 7pm (Europe/Madrid)",
      { now: new Date("2026-11-01T09:00:00.000Z") },
    );
    expect(namedDateInfo.resetAt?.toISOString()).toBe("2026-11-02T18:00:00.000Z");
  });

  it("classifies 5-hour limit without reset clock as quota error and ignores partial 5-hour progress", () => {
    expect(parseQuotaResetText("You've hit your 5-hour limit", { now })).toMatchObject({
      isQuotaError: true,
      source: "quota-without-reset",
    });
    expect(parseQuotaResetText(
      "You've used 80% of your 5-hour limit · resets 8:50pm (Asia/Shanghai)",
      { now: new Date("2026-12-25T12:00:00.000Z") },
    )).toMatchObject({
      isQuotaError: false,
      resetAt: null,
    });
  });
});
