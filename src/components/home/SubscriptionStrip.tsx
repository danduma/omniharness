import { useId } from "react";
import { Popover } from "@base-ui/react/popover";
import { EyeOff, RefreshCw, X } from "lucide-react";
import { CliBrandIcon } from "@/components/cli-brand-icons";
import { SettingsSelect } from "@/components/settings/SettingsSheet";
import { Select } from "@/components/ui/select";
import { useOptionalRunnerRegistryContext } from "@/interface/runners/RunnerRegistryProvider";
import type { SubscriptionGroup, SubscriptionUsageManager } from "@/interface/runners/SubscriptionUsageManager";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";

type Meter = SubscriptionGroup["windows"][number];

const quotaColors = { session: "text-session-icon", weekly: "text-primary" };

function meterColor(meter: Meter) {
  return cn(meter.minutes === 10080 ? quotaColors.weekly : quotaColors.session, meter.stale && "opacity-50");
}

function remaining(meter: Meter) {
  const value = meter.remainingPercent === null ? meter.remainingCount : `${Math.round(meter.remainingPercent)}%`;
  return t("subscriptions.remaining", { value });
}

function windowLabel(meter: Meter, locale: string) {
  const period = meter.minutes === 10080 ? t("subscriptions.week")
    : meter.minutes === 300 ? t("subscriptions.session")
    : meter.minutes ? new Intl.NumberFormat(locale, { style: "unit", unit: "minute" }).format(meter.minutes) : null;
  return [meter.group, period].filter(Boolean).join(" · ") || t("subscriptions.quota");
}

export function subscriptionUpdatedLabel(observedAt: number, now: number, time: Intl.DateTimeFormat) {
  const age = now - observedAt;
  const minute = 60_000;
  const hour = 60 * minute;
  if (age < minute) return t("subscriptions.updatedNow");
  if (age < hour) return t("subscriptions.updatedMinutes", { count: Math.floor(age / minute) });
  if (age <= 24 * hour) return t("subscriptions.updatedHours", { count: Math.floor(age / hour) });
  return t("subscriptions.updated", { time: time.format(observedAt) });
}

function formatCountdown(minutes: number, locale: string) {
  const part = (value: number, unit: string) => new Intl.NumberFormat(locale, {
    style: "unit", unit, unitDisplay: "narrow",
  }).format(value);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes / 60) % 24;
  const rest = minutes % 60;
  return [
    days && part(days, "day"),
    hours && part(hours, "hour"),
    !days && rest && part(rest, "minute"),
  ].filter(Boolean).join(" ");
}

function Bar({ meter }: { meter: Meter }) {
  return <span aria-hidden="true" className="block h-1 w-full overflow-hidden rounded-full bg-foreground/10">
    <span className={cn("block h-full rounded-full bg-current", meterColor(meter))} style={{ width: `${meter.remainingPercent ?? 0}%` }} />
  </span>;
}

export function primaryMeters(group: SubscriptionGroup) {
  const name = (group.windows.find((meter) => meter.group === null) ?? group.windows[0])?.group;
  const windows = group.windows.filter((window) => window.group === name);
  const preferred = [300, 10080].map((period) => windows.find((window) => window.minutes === period))
    .filter((window): window is Meter => !!window);
  if (preferred.length === 2) return preferred;
  return windows.sort((a, b) => (a.minutes ?? Infinity) - (b.minutes ?? Infinity)).slice(0, 2);
}

function Indicator({ group, bars }: { group: SubscriptionGroup; bars: boolean }) {
  const meters = primaryMeters(group);
  const mark = <CliBrandIcon workerType={group.sources[0].provider} className="size-4 shrink-0" />;
  const unknown = !meters.length || meters.every((meter) => meter.remainingPercent === null);
  return <span className={cn("relative flex size-9 items-center justify-center", unknown && "text-muted-foreground")}>
    {bars ? <span className="grid w-full grid-rows-[1rem_0.25rem_0.25rem] justify-items-center gap-1">
      {mark}
      {meters.length === 1 && meters[0].minutes === 10080 && <span aria-hidden="true" />}
      {meters.map((meter) => meter.remainingPercent === null
        ? <span key={meter.id} aria-hidden="true" />
        : <Bar key={meter.id} meter={meter} />)}
    </span> : <>
      <svg aria-hidden="true" className="absolute inset-0 size-full -rotate-90" viewBox="0 0 36 36" fill="none" strokeWidth="2.6">
        {unknown && <circle cx="18" cy="18" r="16" stroke="currentColor" strokeDasharray="2 3" opacity=".6" />}
        {!unknown && meters.map((meter, index) => (
          <g key={meter.id}>
            <circle cx="18" cy="18" r={16 - index * 4} stroke="currentColor" opacity=".12" />
            <circle cx="18" cy="18" r={16 - index * 4} pathLength="100" stroke="currentColor"
              className={meterColor(meter)} strokeDasharray={`${meter.remainingPercent ?? 0} 100`} />
          </g>
        ))}
      </svg>
      {mark}
    </>}
    {(unknown || meters.some((meter) => meter.stale)) && <span className="absolute right-0 bottom-0 size-2 rounded-full bg-muted-foreground ring-2 ring-background" />}
  </span>;
}

function QuotaIcon({ mode }: { mode: "rings" | "bars" | "hidden" }) {
  if (mode === "hidden") return <EyeOff className="size-5" aria-hidden="true" />;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" className="size-5 shrink-0" aria-hidden="true">
      {mode === "rings" ? (
        <g transform="rotate(-90 12 12)">
          {[9.75, 5.5].map((radius, index) => (
            <g key={radius}>
              <circle cx="12" cy="12" r={radius} opacity=".22" />
              <circle cx="12" cy="12" r={radius} pathLength="100" className={index ? quotaColors.weekly : quotaColors.session}
                strokeDasharray={index ? "47 100" : "76 100"} />
            </g>
          ))}
        </g>
      ) : (
        <g strokeLinecap="round" strokeWidth="3">
          <path d="M3 8h18M3 16h18" opacity=".22" />
          <path d="M3 8h13" className={quotaColors.session} />
          <path d="M3 16h8" className={quotaColors.weekly} />
        </g>
      )}
    </svg>
  );
}

function Preferences({ manager, settings = false }: { manager: SubscriptionUsageManager; settings?: boolean }) {
  useI18nSnapshot();
  const state = useManagerSnapshot(manager);
  const { display, scope } = settings && state.draft ? state.draft : state;
  const update = (change: Partial<Pick<typeof state, "display" | "scope">>) => {
    if (settings) manager.editDraft(change);
    else manager.configure(change);
  };
  const groupName = useId();
  const displayPicker = (
    <fieldset className="min-w-0">
      <legend className={settings ? "mb-1.5 max-md:text-base md:text-sm md:text-muted-foreground" : "sr-only"}>
        {t("subscriptions.display")}
      </legend>
      <div className="grid grid-cols-3 gap-1 rounded-lg border p-0.5">
        {(["rings", "bars", "hidden"] as const).map((mode) => (
          <label key={mode}
            className={cn(
              "relative flex min-h-11 cursor-pointer flex-wrap items-center justify-center gap-x-1.5 gap-y-1 rounded-md p-1 text-center text-sm has-focus-visible:ring-2 has-focus-visible:ring-ring",
              settings ? "max-md:flex-col md:min-h-[1.875rem]" : "flex-col text-xs",
              mode === display ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
            )}>
            <input type="radio" name={groupName} className="sr-only" checked={mode === display}
              onChange={() => update({ display: mode })} />
            <QuotaIcon mode={mode} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{t(`subscriptions.${mode}`)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
  const scopeOptions = {
    value: scope,
    options: ["all", "active"].map((value) => ({ value, label: t(`subscriptions.${value}`) })),
    onValueChange: (value: string) => update({ scope: value as typeof scope }),
  };
  if (settings) {
    return <div className="grid min-w-0 items-start gap-2 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] md:gap-4">
      {displayPicker}
      <SettingsSelect label={t("subscriptions.scope")} {...scopeOptions} />
    </div>;
  }
  return <div className="grid min-w-0 gap-2">
    {displayPicker}
    <Select native ariaLabel={t("subscriptions.scope")} {...scopeOptions} />
  </div>;
}

export function SubscriptionSettings() {
  useI18nSnapshot();
  const manager = useOptionalRunnerRegistryContext()?.subscriptions;
  return manager ? <section className="space-y-2 border-b py-4">
    <h3 className="text-lg font-semibold">{t("subscriptions.title")}</h3>
    <Preferences manager={manager} settings />
  </section> : null;
}

// Machines sharing the provider's only subscription are noise. List them to
// tell separate accounts apart, or to explain why there is no usage to show.
export function showsMachines(group: SubscriptionGroup, groups: SubscriptionGroup[]) {
  return !group.windows.length || groups.some((other) => other.key !== group.key
    && other.sources[0].provider === group.sources[0].provider);
}

export function groupObservedAt(group: SubscriptionGroup) {
  const fresh = group.windows.filter((meter) => !meter.stale);
  const meters = fresh.length ? fresh : group.windows;
  return meters.length ? Math.max(...meters.map((meter) => meter.observedAt)) : null;
}

function Details({ manager, group, title }: { manager: SubscriptionUsageManager; group: SubscriptionGroup; title: string }) {
  const { locale } = useI18nSnapshot();
  const { groups, now, busy, scope } = useManagerSnapshot(manager);
  const source = group.sources[0];
  const targets = groups.filter((target) => target !== group && target.sources[0].provider === source.provider
    && !target.sources[0].identity && target.windows.length);
  const time = new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const machines = showsMachines(group, groups);
  const updatedAt = machines ? null : groupObservedAt(group);
  const canUnlink = !source.identity && scope === "all" && group.windows.length > 0 && group.sources.length > 1;
  const rows = [...(machines ? group.sources : []), ...group.signedOut];
  return <>
    <div className="flex items-center gap-2">
      <CliBrandIcon workerType={source.provider} className="size-5 shrink-0" />
      <div className="min-w-0 flex-1">
        <Popover.Title className="truncate font-semibold">{title}</Popover.Title>
        {updatedAt != null && (
          <p className="text-xs text-muted-foreground">{subscriptionUpdatedLabel(updatedAt, now, time)}</p>
        )}
      </div>
      <button type="button" className="grid size-9 place-items-center rounded-lg hover:bg-muted" aria-label={t("subscriptions.refresh")}
        disabled={busy} onClick={manager.refresh}><RefreshCw className={cn("size-4", busy && "animate-spin")} /></button>
      <Popover.Close className="grid size-9 place-items-center rounded-lg hover:bg-muted" aria-label={t("common.close")}><X className="size-4" /></Popover.Close>
    </div>
    <div className="space-y-3">
      {group.windows.map((meter) => {
        const minutes = Math.ceil(((meter.resetsAt ?? 0) - now) / 60_000);
        return <div key={meter.id} className="space-y-1.5">
          <div className="flex justify-between gap-2 text-xs">
            <span className="min-w-0 break-words">{windowLabel(meter, locale)}</span>
            <span className="shrink-0 font-semibold tabular-nums">{remaining(meter)}</span>
          </div>
          {meter.remainingPercent !== null && <Bar meter={meter} />}
          <div className="flex flex-wrap justify-between gap-1 text-[11px] text-muted-foreground">
            {minutes > 0 && meter.resetsAt && <span>{t("subscriptions.reset", { countdown: formatCountdown(minutes, locale), time: time.format(meter.resetsAt) })}</span>}
            {meter.stale && <span>{t("subscriptions.stale")}</span>}
          </div>
        </div>;
      })}
    </div>
    {(rows.length > 0 || canUnlink) && <div className="space-y-2 border-t pt-3 text-xs">
      {rows.map((row) => <div key={row.key} className="flex items-center gap-2">
        <span className={cn("size-1.5 shrink-0 rounded-full", row.online ? "bg-emerald-500" : "bg-muted-foreground")} />
        <span className="min-w-0 flex-1 break-words">{row.machine}</span>
        <span className="max-w-[65%] text-right text-muted-foreground">
          {!row.online ? t("runner.status.offline") : row.problem || row.failed ? t(`subscriptions.${row.problem ?? "unavailable"}`)
            : row.observedAt != null && subscriptionUpdatedLabel(row.observedAt, now, time)}
        </span>
      </div>)}
      {canUnlink &&
        <button type="button" className="underline" onClick={() => manager.link(group)}>{t("subscriptions.unlink")}</button>}
      {!source.identity && scope === "all" && !!group.windows.length && !!targets.length &&
        <Select native value="" ariaLabel={t("subscriptions.link")} options={[
          { value: "", label: t("subscriptions.link") },
          ...targets.map((target) => ({ value: target.key, label: target.sources.map((s) => s.machine).join(", ") })),
        ]} onValueChange={(value) => { if (value) manager.link(group, targets.find((target) => target.key === value)); }} />}
    </div>}
    <Preferences manager={manager} />
  </>;
}

export function SubscriptionStrip({ manager }: { manager: SubscriptionUsageManager }) {
  const { locale } = useI18nSnapshot();
  const { display, groups, failed, busy } = useManagerSnapshot(manager);
  if (display === "hidden" || (!groups.length && !failed && !busy)) return null;
  return <div role="group" aria-label={t("subscriptions.title")} data-subscriptions={display} data-many={groups.length > 3 || undefined}
    onPointerDown={(event) => event.stopPropagation()}
    className="ml-auto flex max-h-[88px] min-w-0 flex-wrap items-center justify-end overflow-y-auto overscroll-contain lg:data-many:[&>button]:w-10">
    {!groups.length && <button type="button" className="grid size-11 place-items-center" disabled={busy}
      aria-label={t("subscriptions.refresh")} onClick={manager.refresh}><RefreshCw className={cn("size-4", busy && "animate-spin")} /></button>}
    {groups.map((group) => {
      const row = group.sources[0];
      const title = [t(`subscriptions.${row.provider}`), row.plan, row.label].filter(Boolean).join(" · ");
      const label = [title, row.machine, ...primaryMeters(group).map((meter) =>
        [windowLabel(meter, locale), remaining(meter), meter.stale && t("subscriptions.stale")].filter(Boolean).join(" ")),
        !group.windows.length && t(`subscriptions.${row.problem ?? "unavailable"}`),
      ].filter(Boolean).join(" · ");
      return <Popover.Root key={group.key}>
        <Popover.Trigger aria-label={label} title={label}
          className="grid size-11 shrink-0 place-items-center rounded-xl hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-muted">
          <Indicator group={group} bars={display === "bars"} />
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Positioner side="top" align="start" sideOffset={8} collisionPadding={10}
            className="z-[80] max-lg:!fixed max-lg:!inset-x-0 max-lg:!top-auto max-lg:!bottom-0 max-lg:!transform-none">
            <Popover.Popup className="w-80 max-w-[calc(100vw-1rem)] space-y-3 overflow-y-auto rounded-2xl bg-popover p-4 text-sm text-popover-foreground shadow-xl ring-1 ring-foreground/10 outline-none lg:max-h-[var(--available-height)] max-lg:max-h-[85dvh] max-lg:w-screen max-lg:max-w-full max-lg:rounded-b-none max-lg:pb-[calc(1rem+env(safe-area-inset-bottom))]">
              <Details manager={manager} group={group} title={title} />
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>;
    })}
  </div>;
}
