"use client";

import React from "react";
import { ChevronDownIcon, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type ComposerSelectOption<TValue extends string = string> = {
  value: TValue;
  label: string;
};

export type ComposerSelectProps<TValue extends string = string> = {
  value: TValue;
  options: Array<ComposerSelectOption<TValue>>;
  onChange: (value: TValue) => void;
  themeMode: "day" | "night";
  ariaLabel: string;
  /** Says what the choice is about when its label alone doesn't; also adds a tooltip. */
  icon?: LucideIcon;
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
};

export function ComposerSelect<TValue extends string>({
  value,
  options,
  onChange,
  themeMode,
  ariaLabel,
  icon: Icon,
  fullWidth = false,
  disabled = false,
  className,
}: ComposerSelectProps<TValue>) {
  return (
    <span className={cn(
      "relative inline-flex items-center",
      fullWidth ? "w-full min-w-0" : "w-auto max-w-none shrink-0",
    )}>
      <select
        value={value}
        aria-label={ariaLabel}
        title={Icon ? ariaLabel : undefined}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as TValue)}
        className={cn(
          "h-7 min-w-0 appearance-none rounded-md border-0 bg-transparent py-0 pl-1.5 pr-5 text-xs shadow-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 sm:h-8 sm:pl-2 sm:text-sm",
          fullWidth ? "w-full text-left" : "w-auto [field-sizing:content]",
          Icon && "pl-6 sm:pl-6.5",
          className,
          themeMode === "night"
            ? "text-muted-foreground hover:text-foreground"
            : "text-[#8f8f8f] hover:text-[#5e5e5e] dark:text-muted-foreground dark:hover:text-foreground",
        )}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      {/* A select draws its text slightly above its middle; the icon moves up to match. */}
      {Icon && <Icon className="pointer-events-none absolute left-1.5 -translate-y-px size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
      <ChevronDownIcon className="pointer-events-none absolute right-1.5 size-3.5 shrink-0 text-current opacity-60" aria-hidden="true" />
    </span>
  );
}
