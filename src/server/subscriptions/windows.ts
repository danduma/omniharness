import type { QuotaWindow } from "@/shared/subscription-usage";

export function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function stringField(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function timestamp(value: unknown) {
  if (typeof value === "string") return number(Date.parse(value));
  return number(value) === null ? null : Number(value) * 1000;
}

export function codexWindows(data: Record<string, unknown>) {
  const limits = record(data.rateLimitsByLimitId);
  const buckets = Object.keys(limits).length ? limits : { codex: data.rateLimits };
  const windows: QuotaWindow[] = [];
  for (const [key, value] of Object.entries(buckets).sort(([a], [b]) => Number(b === "codex") - Number(a === "codex"))) {
    const bucket = record(value);
    for (const field of ["primary", "secondary"]) {
      const row = record(bucket[field]);
      const used = number(row.usedPercent);
      if (used === null) continue;
      const minutes = number(row.windowDurationMins);
      windows.push({
        id: JSON.stringify([key, minutes ?? field]),
        group: key === "codex" ? null : stringField(bucket.limitName) ?? key,
        minutes, remainingPercent: Math.max(0, 100 - used), remainingCount: null,
        resetsAt: timestamp(row.resetsAt),
      });
    }
  }
  return windows;
}

export function antigravityWindows(report: unknown) {
  const root = record(report);
  const command = record(root.command);
  if (root.status && root.status !== "SUCCESS" || command.name && command.name !== "usage") return [];
  const data = record(command.data ?? root.response ?? root.summary ?? root.data ?? root);
  const windows: QuotaWindow[] = [];
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    if (!group || group.disabled) continue;
    const name = stringField(group.name ?? group.displayName);
    for (const item of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!item || item.disabled) continue;
      const fraction = number(item.remaining_fraction ?? item.remainingFraction);
      const count = number(item.remaining_count ?? item.remainingCount);
      const percent = fraction === null ? number(item.remaining_percent) : fraction * 100;
      if (percent === null && count === null) continue;
      const id = stringField(item.id ?? item.bucketId);
      const period = stringField(item.window) ?? id?.split("-").pop();
      windows.push({
        group: name,
        id: JSON.stringify([name, id ?? item.window]),
        minutes: period === "5h" ? 300 : period === "weekly" ? 10080 : null,
        remainingPercent: percent === null ? null : Math.min(100, percent),
        remainingCount: count, resetsAt: timestamp(item.reset_time ?? item.resetTime),
      });
    }
  }
  return windows;
}

// The probe runs in UTC. Claude can omit the date for short windows, and adds
// the year only when the reset falls in a different one.
function claudeReset(text: string, now: number) {
  const match = /resets\s*(?:([a-z]{3})\s*(\d{1,2})(?:,\s*(\d{4}))?\s*(?:at|,)?\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(text);
  if (!match) return null;
  const [, month, day, year, hour, minute, suffix] = match;
  const date = new Date(now);
  if (month) {
    const index = "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(month.toLowerCase());
    if (index < 0 || index % 3) return null;
    date.setUTCFullYear(year ? Number(year) : date.getUTCFullYear(), index / 3, Number(day));
  }
  date.setUTCHours(Number(hour) % 12 + (suffix.toLowerCase() === "pm" ? 12 : 0), Number(minute ?? 0), 0, 0);
  if (!year && date.getTime() < now - 60_000) {
    if (month) date.setUTCFullYear(date.getUTCFullYear() + 1);
    else date.setUTCDate(date.getUTCDate() + 1);
  }
  return date.getTime() > now + 8 * 86400_000 ? null : date.getTime();
}

export function claudeWindows(panel: string, now = Date.now()) {
  const windows: QuotaWindow[] = [];
  const text = panel.replace(/\s+/g, " ");
  for (const match of text.matchAll(/current\s*(session|week)\s*(?:\(([^)]*)\))?([^%]{0,130}?)(\d+(?:\.\d+)?)\s*%\s*(used|remaining|left)(.{0,70}?)(?=current|what|usage\s*credits|$|\(UTC\))/gi)) {
    const [, period, scope, , value, direction, reset] = match;
    const minutes = period.toLowerCase() === "session" ? 300 : 10080;
    const group = scope && !/^all\s*models$/i.test(scope) ? scope : null;
    const remaining = direction.toLowerCase() === "used" ? 100 - Number(value) : Number(value);
    windows.push({
      id: JSON.stringify([group, minutes]), group, minutes,
      remainingPercent: Math.min(100, Math.max(0, remaining)), remainingCount: null,
      resetsAt: claudeReset(reset, now),
    });
  }
  return windows;
}
