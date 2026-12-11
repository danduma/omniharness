"use client";

import React from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { t, useI18nSnapshot } from "@/lib/i18n";
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxTrigger,
} from "@/components/ui/combobox";
import type { WorkerModelOption } from "@/interface/home/types";

type ComposerModelPickerProps = {
  value: string;
  options: WorkerModelOption[];
  onChange: (value: string) => void;
  themeMode: "day" | "night";
  fullWidth?: boolean;
  disabled?: boolean;
  className?: string;
};

export function ComposerModelPicker({
  value,
  options,
  onChange,
  themeMode,
  fullWidth = false,
  disabled = false,
  className,
}: ComposerModelPickerProps) {
  useI18nSnapshot();
  const selectedLabel = options.length === 0
    ? t("settings.agents.noModelsReported")
    : options.find((option) => option.value === value)?.label ?? value;
  const hasSelectedOption = options.some((option) => option.value === value);
  const controlClassName = cn(
    "h-7 min-w-0 appearance-none rounded-md border-0 bg-transparent py-0 pl-1.5 pr-5 text-xs font-normal shadow-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/45 sm:h-8 sm:pl-2 sm:text-sm",
    fullWidth ? "w-full text-left" : "w-auto",
    className,
    themeMode === "night"
      ? "text-muted-foreground hover:bg-background/45 hover:text-foreground"
      : "text-[#8f8f8f] hover:bg-black/[0.04] hover:text-[#5e5e5e] dark:text-muted-foreground dark:hover:bg-background/45 dark:hover:text-foreground",
  );

  if (options.length > 7) {
    const items = hasSelectedOption ? options : [{ value, label: selectedLabel }, ...options];
    return (
      <Combobox
        items={items}
        value={items.find((option) => option.value === value) ?? null}
        isItemEqualToValue={(option, selected) => option.value === selected.value}
        onValueChange={(option) => { if (option) onChange(option.value); }}
        filter={(option, query) => `${option.label} ${option.value}`.toLowerCase().includes(query.trim().toLowerCase())}
        autoHighlight
        disabled={disabled}
      >
        <ComboboxTrigger
          aria-label={t("conversation.composer.workerModelAria")}
          title={selectedLabel}
          className={cn(controlClassName, "inline-flex items-center gap-1 pr-1.5", fullWidth ? "min-w-0" : "max-w-[min(22rem,65vw)]")}
        >
          <span className="min-w-0 flex-1 truncate text-left">{selectedLabel}</span>
        </ComboboxTrigger>
        <ComboboxContent className="w-80 min-w-0 max-w-[calc(100vw-2rem)]" initialFocus>
          <ComboboxInput
            aria-label={t("conversation.composer.filterModels")}
            placeholder={t("conversation.composer.filterModels")}
            showTrigger={false}
          />
          <ComboboxEmpty role="status">{t("conversation.composer.noMatchingModels")}</ComboboxEmpty>
          <ComboboxList>
            {(option: WorkerModelOption) => (
              <ComboboxItem key={option.value} value={option} className="min-h-10 cursor-pointer" title={option.value}>
                <span className="min-w-0">
                  <span className="block truncate text-xs">{option.label}</span>
                  <span className="block truncate text-[11px] text-muted-foreground">{option.value}</span>
                </span>
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxContent>
      </Combobox>
    );
  }

  return (
    <span className={cn(
      "relative inline-flex items-center",
      fullWidth ? "w-full min-w-0" : "w-auto max-w-none shrink-0",
    )}>
      <select
        value={options.length === 0 ? "" : value}
        aria-label={t("conversation.composer.workerModelAria")}
        title={selectedLabel}
        disabled={disabled || options.length === 0}
        onChange={(event) => onChange(event.target.value)}
        className={cn(controlClassName, !fullWidth && "[field-sizing:content]")}
      >
        {!hasSelectedOption ? (
          <option value={options.length === 0 ? "" : value}>{selectedLabel}</option>
        ) : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <ChevronDownIcon className="pointer-events-none absolute right-1.5 size-3.5 shrink-0 text-current opacity-60" aria-hidden="true" />
    </span>
  );
}
