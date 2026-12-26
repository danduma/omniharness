export type QuotaResetSource =
  | "retry-after-header"
  | "absolute-timestamp"
  | "relative-duration"
  | "time-of-day"
  | "reset-schedule"
  | "quota-without-reset";

export type QuotaResetConfidence = "high" | "medium" | "low";

export type QuotaResetInfo = {
  isQuotaError: boolean;
  resetAt: Date | null;
  retryAfterMs: number | null;
  source: QuotaResetSource;
  confidence: QuotaResetConfidence;
  rawText: string;
  provider?: string | null;
};

export type QuotaResetParseOptions = {
  now?: Date | number;
  provider?: string | null;
};

export type NormalizeQuotaResumeOptions = {
  now?: Date | number;
  quotaResetGraceMs?: number;
  maxQuotaWaitMs?: number;
  allowQuotaWaitWithoutParsedReset?: boolean;
};

// "session limit" is how Claude words an exhausted window. It used to be
// classified only when the text also carried a parseable reset time, via the
// `hasResetSignal` fallback in `looksLikeQuota` — so the wording alone, with no
// clock attached, read as an ordinary error. The partial-usage guard
// (USAGE_PROGRESS_PATTERN) runs first, so "used 85% of your session limit" is
// still not treated as exhaustion.
const QUOTA_LANGUAGE_PATTERN = /\b(?:quota|credit|credits|usage limit|session limit|subscription limit|billing limit|weekly limit|daily limit|hourly limit|monthly(?:\s+spend)?\s+limit|\d+-(?:hour|day)\s+limit|hit\s+your\s+(?:(?:\d+-(?:hour|day)|session|weekly|daily|hourly|monthly(?:\s+spend)?|spend|usage|subscription|billing)\s+)?limit|resource exhausted|insufficient quota|rate limit(?:ed)?|too many requests)\b/i;
const RESET_LANGUAGE_PATTERN = /\b(?:retry-after|retry after|try again|reset|resets|available|until|after)\b/i;
const GENERIC_OVERLOAD_PATTERN = /\b(?:overloaded|busy|temporar(?:y|ily)|service unavailable|server error|capacity|traffic)\b/i;
const USAGE_PROGRESS_PATTERN = /\b(?:you(?:'|’)ve\s+)?used\s+(\d{1,3}(?:\.\d+)?)%\s+of\s+(?:your\s+)?(?:(?:weekly|daily|hourly|monthly(?:\s+spend)?|session|usage|subscription|billing|\d+-(?:hour|day))\s+)?limit\b/i;
const CLOCK_SKEW_MS = 60_000;

const PROVIDER_LIMIT_QUALIFIER = "(?:(?:session|weekly|daily|hourly|monthly(?:\\s+spend)?|spend|usage|subscription|billing|\\d+-(?:hour|day)|\\d+\\s+(?:hour|day))\\s+)?";
const PROVIDER_RESET_DATETIME = "(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\s+\\d{1,2}(?:,?\\s+\\d{4})?\\s+(?:at\\s+)?)?\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?";
const PROVIDER_QUOTA_NOTICE_PATTERN = new RegExp(
  `(?:you(?:'|’)ve hit your ${PROVIDER_LIMIT_QUALIFIER}limit(?:\\s*[·–—-]\\s*raise it at \\S+(?:\\s*[·–—-]\\s*your ${PROVIDER_LIMIT_QUALIFIER}limit)?)?(?:\\s*(?:[·–—-]\\s*)?resets\\s+${PROVIDER_RESET_DATETIME}(?:\\s*\\([\\w/+:-]+\\))?)?\\s*)+$`,
  "i",
);

/** Claude can finish normally after progress text with a quota notice.
 * Require the exact provider notice at the end, including duplicated chunks;
 * quoted diagnostics and ordinary discussion must remain successful. */
export function providerQuotaNoticeText(text: string | null | undefined): string | null {
  const response = text?.trim();
  const match = response?.match(PROVIDER_QUOTA_NOTICE_PATTERN);
  if (!match || !response) return null;
  // A quotation opener immediately before the notice identifies diagnostic
  // prose, even when the quoted text was left without a closing delimiter.
  const prefix = response.slice(0, match.index).trimEnd();
  if (/["'`“‘>]$/.test(prefix)) return null;
  return match[0].trim();
}

function nowDate(value: Date | number | undefined) {
  if (value instanceof Date) {
    return new Date(value.getTime());
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value);
  }
  return new Date();
}

function isValidDate(value: Date | null | undefined): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function baseInfo(args: {
  isQuotaError: boolean;
  resetAt?: Date | null;
  retryAfterMs?: number | null;
  source?: QuotaResetSource;
  confidence?: QuotaResetConfidence;
  rawText: string;
  provider?: string | null;
}): QuotaResetInfo {
  return {
    isQuotaError: args.isQuotaError,
    resetAt: isValidDate(args.resetAt) ? args.resetAt : null,
    retryAfterMs: typeof args.retryAfterMs === "number" && Number.isFinite(args.retryAfterMs)
      ? Math.max(0, Math.floor(args.retryAfterMs))
      : null,
    source: args.source ?? "quota-without-reset",
    confidence: args.confidence ?? "low",
    rawText: args.rawText,
    provider: args.provider ?? null,
  };
}

function compactText(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function coerceHeaderValue(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === "string" || typeof item === "number");
    return first === undefined ? null : String(first);
  }
  return null;
}

function getHeader(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") {
    return null;
  }

  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === "function") {
    try {
      const value = getter.call(headers, name) ?? getter.call(headers, name.toLowerCase());
      const coerced = coerceHeaderValue(value);
      if (coerced) {
        return coerced;
      }
    } catch {
      // Fall through to object-style probing.
    }
  }

  if (headers instanceof Map) {
    for (const [key, value] of headers.entries()) {
      if (String(key).toLowerCase() === name.toLowerCase()) {
        return coerceHeaderValue(value);
      }
    }
    return null;
  }

  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return coerceHeaderValue(value);
    }
  }

  return null;
}

function parseRetryAfter(value: string, now: Date): { resetAt: Date; retryAfterMs: number } | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    const retryAfterMs = Math.floor(seconds * 1000);
    return { retryAfterMs, resetAt: new Date(now.getTime() + retryAfterMs) };
  }

  const parsed = new Date(trimmed);
  if (!isValidDate(parsed)) {
    return null;
  }

  return {
    resetAt: parsed,
    retryAfterMs: Math.max(0, parsed.getTime() - now.getTime()),
  };
}

function parseAbsoluteTimestamp(text: string): { resetAt: Date; confidence: QuotaResetConfidence } | null {
  const iso = text.match(/\b(\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?)\b/);
  if (iso) {
    const normalized = iso[1].replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const parsed = new Date(normalized);
    if (isValidDate(parsed)) {
      return { resetAt: parsed, confidence: /(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso[1]) ? "high" : "medium" };
    }
  }

  const phrase = text.match(/\b(?:(?:try again|retry)\s+after|until|after|at|on)\s+([A-Z][a-z]{2,9}\s+\d{1,2},?\s+\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?\s*(?:GMT[+-]\d{1,2}|UTC[+-]\d{1,2}|Z)?)\b/i);
  if (phrase) {
    const parsed = new Date(phrase[1]);
    if (isValidDate(parsed)) {
      return { resetAt: parsed, confidence: "medium" };
    }
  }

  return null;
}

function isValidTimeZone(timeZone: string | undefined): timeZone is string {
  if (!timeZone) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function getTimeZoneDateParts(date: Date, timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const parts: Record<string, number> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year,
    month: parts.month - 1,
    day: parts.day,
    hour: parts.hour === 24 ? 0 : parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

function zonedWallTimeToUtcDate(
  args: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): Date | null {
  const calendarCheck = new Date(Date.UTC(args.year, args.month, args.day));
  if (
    calendarCheck.getUTCFullYear() !== args.year
    || calendarCheck.getUTCMonth() !== args.month
    || calendarCheck.getUTCDate() !== args.day
  ) {
    return null;
  }
  const targetUtcMs = Date.UTC(args.year, args.month, args.day, args.hour, args.minute, 0, 0);
  let guessMs = targetUtcMs;
  for (let i = 0; i < 3; i += 1) {
    const observed = getTimeZoneDateParts(new Date(guessMs), timeZone);
    const observedAsUtcMs = Date.UTC(
      observed.year,
      observed.month,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
      0,
    );
    const diffMs = targetUtcMs - observedAsUtcMs;
    if (diffMs === 0) {
      break;
    }
    guessMs += diffMs;
  }
  const resolved = new Date(guessMs);
  return isValidDate(resolved) ? resolved : null;
}

function parseNamedMonthDateTime(text: string, now: Date): { resetAt: Date; confidence: QuotaResetConfidence } | null {
  const match = text.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\b(?:\s*\(([\w/+:-]+)\))?/i,
  );
  if (!match) {
    return null;
  }

  const monthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const month = monthNames.indexOf(match[1].slice(0, 3).toLowerCase());
  const day = Number(match[2]);
  const explicitYear = match[3] ? Number(match[3]) : null;
  let hour = Number(match[4]);
  const minute = Number(match[5] ?? "0");
  const marker = match[6].toUpperCase();
  const timeZone = isValidTimeZone(match[7]) ? match[7] : null;
  if (month < 0 || day < 1 || day > 31 || hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return null;
  }

  if (marker === "PM" && hour !== 12) {
    hour += 12;
  } else if (marker === "AM" && hour === 12) {
    hour = 0;
  }

  if (timeZone) {
    const nowParts = getTimeZoneDateParts(now, timeZone);
    let year = explicitYear ?? nowParts.year;
    let resetAt = zonedWallTimeToUtcDate({ year, month, day, hour, minute }, timeZone);
    if (!resetAt) {
      return null;
    }
    if (explicitYear === null && resetAt.getTime() < now.getTime() - CLOCK_SKEW_MS) {
      year += 1;
      resetAt = zonedWallTimeToUtcDate({ year, month, day, hour, minute }, timeZone);
      if (!resetAt) {
        return null;
      }
    }
    return { resetAt, confidence: "medium" };
  }

  let year = explicitYear ?? now.getFullYear();
  let resetAt = new Date(year, month, day, hour, minute, 0, 0);
  if (
    resetAt.getMonth() !== month
    || resetAt.getDate() !== day
    || resetAt.getHours() !== hour
    || resetAt.getMinutes() !== minute
  ) {
    return null;
  }
  if (explicitYear === null && resetAt.getTime() < now.getTime() - CLOCK_SKEW_MS) {
    year += 1;
    resetAt = new Date(year, month, day, hour, minute, 0, 0);
  }

  return { resetAt, confidence: "medium" };
}

function parseRelativeDuration(text: string): { resetAt: Date; retryAfterMs: number } | null {
  const relativePhrases = [
    /\b(?:try again|retry|reset|resets|available)?\s*(?:in|after)\s+((?:(?:\d+(?:\.\d+)?)\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\s*){1,4})\b/i,
    /\breset\s+in\s+((?:(?:\d+(?:\.\d+)?)\s*(?:days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\s*){1,4})\b/i,
  ];
  const phrase = relativePhrases.map((pattern) => text.match(pattern)).find(Boolean);
  if (!phrase) {
    return null;
  }

  let totalMs = 0;
  const durationText = phrase[1];
  const partPattern = /(\d+(?:\.\d+)?)\s*(days?|d|hours?|hrs?|hr|h|minutes?|mins?|min|m|seconds?|secs?|sec|s)\b/gi;
  for (const match of durationText.matchAll(partPattern)) {
    const amount = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }
    if (unit === "d" || unit.startsWith("day")) {
      totalMs += amount * 24 * 60 * 60_000;
    } else if (unit === "h" || unit.startsWith("h")) {
      totalMs += amount * 60 * 60_000;
    } else if (unit === "m" || unit.startsWith("min")) {
      totalMs += amount * 60_000;
    } else {
      totalMs += amount * 1000;
    }
  }

  if (totalMs <= 0) {
    return null;
  }

  return { retryAfterMs: Math.floor(totalMs), resetAt: new Date(Date.now() + totalMs) };
}

function parseRelativeDurationAt(text: string, now: Date) {
  const parsed = parseRelativeDuration(text);
  if (!parsed) {
    return null;
  }
  return {
    retryAfterMs: parsed.retryAfterMs,
    resetAt: new Date(now.getTime() + parsed.retryAfterMs),
  };
}

function parseTimeOfDay(text: string, now: Date): Date | null {
  const match = text.match(/\b(?:until|after|at|reset(?:s)?(?:\s+at)?|try again at)\s+(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\b(?:\s*\(([\w/+:-]+)\))?/i);
  if (!match) {
    return null;
  }

  let hour = Number(match[1]);
  const minute = Number(match[2] ?? "0");
  const marker = match[3].toUpperCase();
  const timeZone = isValidTimeZone(match[4]) ? match[4] : null;
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 1 || hour > 12 || minute < 0 || minute > 59) {
    return null;
  }

  if (marker === "PM" && hour !== 12) {
    hour += 12;
  } else if (marker === "AM" && hour === 12) {
    hour = 0;
  }

  if (timeZone) {
    const nowParts = getTimeZoneDateParts(now, timeZone);
    let resetAt = zonedWallTimeToUtcDate({
      year: nowParts.year,
      month: nowParts.month,
      day: nowParts.day,
      hour,
      minute,
    }, timeZone);
    if (!resetAt) {
      return null;
    }
    if (resetAt.getTime() <= now.getTime()) {
      const nextDay = new Date(Date.UTC(nowParts.year, nowParts.month, nowParts.day + 1));
      resetAt = zonedWallTimeToUtcDate({
        year: nextDay.getUTCFullYear(),
        month: nextDay.getUTCMonth(),
        day: nextDay.getUTCDate(),
        hour,
        minute,
      }, timeZone);
    }
    return resetAt;
  }

  const resetAt = new Date(now.getTime());
  resetAt.setHours(hour, minute, 0, 0);
  if (resetAt.getTime() <= now.getTime()) {
    resetAt.setDate(resetAt.getDate() + 1);
  }
  return resetAt;
}

function looksLikeQuota(text: string, hasResetSignal: boolean) {
  const usageProgress = text.match(USAGE_PROGRESS_PATTERN);
  if (usageProgress && Number(usageProgress[1]) < 100) {
    return false;
  }

  if (QUOTA_LANGUAGE_PATTERN.test(text)) {
    if (/\b429\b/.test(text) && GENERIC_OVERLOAD_PATTERN.test(text) && !RESET_LANGUAGE_PATTERN.test(text)) {
      return false;
    }
    return true;
  }

  return hasResetSignal && RESET_LANGUAGE_PATTERN.test(text);
}

export function parseQuotaResetText(text: string, options: QuotaResetParseOptions = {}): QuotaResetInfo {
  const rawText = compactText(text);
  const now = nowDate(options.now);
  if (!rawText) {
    return baseInfo({ isQuotaError: false, rawText, provider: options.provider });
  }

  const absolute = parseAbsoluteTimestamp(rawText) ?? parseNamedMonthDateTime(rawText, now);
  const relative = parseRelativeDurationAt(rawText, now);
  const timeOnly = parseTimeOfDay(rawText, now);
  const hasResetSignal = Boolean(absolute || relative || timeOnly);
  const quota = looksLikeQuota(rawText, hasResetSignal);

  if (!quota) {
    return baseInfo({ isQuotaError: false, rawText, provider: options.provider });
  }

  if (absolute) {
    if (absolute.resetAt.getTime() < now.getTime() - CLOCK_SKEW_MS && absolute.confidence === "medium") {
      return baseInfo({
        isQuotaError: true,
        source: "quota-without-reset",
        confidence: "low",
        rawText,
        provider: options.provider,
      });
    }
    return baseInfo({
      isQuotaError: true,
      resetAt: absolute.resetAt,
      retryAfterMs: Math.max(0, absolute.resetAt.getTime() - now.getTime()),
      source: "absolute-timestamp",
      confidence: absolute.confidence,
      rawText,
      provider: options.provider,
    });
  }

  if (relative) {
    return baseInfo({
      isQuotaError: true,
      resetAt: relative.resetAt,
      retryAfterMs: relative.retryAfterMs,
      source: "relative-duration",
      confidence: "high",
      rawText,
      provider: options.provider,
    });
  }

  if (timeOnly) {
    return baseInfo({
      isQuotaError: true,
      resetAt: timeOnly,
      retryAfterMs: Math.max(0, timeOnly.getTime() - now.getTime()),
      source: "time-of-day",
      confidence: "medium",
      rawText,
      provider: options.provider,
    });
  }

  return baseInfo({
    isQuotaError: true,
    source: "quota-without-reset",
    confidence: "low",
    rawText,
    provider: options.provider,
  });
}

function collectErrorRecords(value: unknown, seen = new Set<unknown>()): Array<Record<string, unknown>> {
  if (value == null || seen.has(value)) {
    return [];
  }

  if (typeof value !== "object") {
    return [{ message: String(value) }];
  }

  seen.add(value);
  const record = value as Record<string, unknown>;
  return [
    record,
    ...collectErrorRecords(record.cause, seen),
    ...collectErrorRecords(record.error, seen),
    ...collectErrorRecords(record.response, seen),
  ];
}

function errorRecordText(record: Record<string, unknown>) {
  return [
    typeof record.name === "string" ? record.name : "",
    typeof record.code === "string" ? record.code : "",
    typeof record.status === "number" ? `HTTP ${record.status}` : "",
    typeof record.statusCode === "number" ? `HTTP ${record.statusCode}` : "",
    typeof record.message === "string" ? record.message : "",
    typeof record.statusText === "string" ? record.statusText : "",
    typeof record.body === "string" ? record.body : "",
    typeof record.text === "string" ? record.text : "",
  ].filter(Boolean).join(" ");
}

export function extractQuotaResetInfo(error: unknown, options: QuotaResetParseOptions = {}): QuotaResetInfo {
  const now = nowDate(options.now);
  const records = collectErrorRecords(error);
  for (const record of records) {
    const retryAfter = getHeader(record.headers, "retry-after")
      ?? getHeader((record.response as Record<string, unknown> | undefined)?.headers, "retry-after");
    if (!retryAfter) {
      continue;
    }

    const parsed = parseRetryAfter(retryAfter, now);
    if (!parsed) {
      continue;
    }

    const rawText = compactText(errorRecordText(record) || `Retry-After: ${retryAfter}`);
    return baseInfo({
      isQuotaError: true,
      resetAt: parsed.resetAt,
      retryAfterMs: parsed.retryAfterMs,
      source: "retry-after-header",
      confidence: "high",
      rawText,
      provider: options.provider,
    });
  }

  const text = compactText(records.map(errorRecordText).filter(Boolean).join("; ") || String(error ?? ""));
  return parseQuotaResetText(text, { now, provider: options.provider });
}

export function normalizeQuotaResumeAt(
  info: QuotaResetInfo,
  options: NormalizeQuotaResumeOptions = {},
) {
  if (!info.isQuotaError) {
    return null;
  }

  const now = nowDate(options.now);
  if (!info.resetAt) {
    return options.allowQuotaWaitWithoutParsedReset ? new Date(now.getTime()) : null;
  }

  const graceMs = Math.max(0, Math.floor(options.quotaResetGraceMs ?? 1_000));
  const maxWaitMs = Math.max(1, Math.floor(options.maxQuotaWaitMs ?? 24 * 60 * 60_000));
  const resetAtMs = info.resetAt.getTime();
  if (!Number.isFinite(resetAtMs)) {
    return null;
  }

  const waitMs = Math.max(0, resetAtMs - now.getTime());
  if (waitMs > maxWaitMs) {
    return null;
  }

  return new Date(Math.max(now.getTime(), resetAtMs) + graceMs);
}
