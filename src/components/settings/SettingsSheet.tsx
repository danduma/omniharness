import type { ComponentProps, ReactNode } from "react";
import { Drawer } from "@base-ui/react/drawer";
import { Check, ChevronRight } from "lucide-react";
import { Select } from "@/components/ui/select";
import { useIsMobile } from "@/hooks/use-mobile";
import { t, useI18nSnapshot } from "@/lib/i18n";

interface SettingsSheetProps {
  title: ReactNode;
  children: ReactNode;
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function SettingsSheet({ title, children, trigger, open, onOpenChange }: SettingsSheetProps) {
  useI18nSnapshot();
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      {trigger}
      <Drawer.Portal>
        <Drawer.Backdrop forceRender className="fixed inset-0 z-50 bg-black/50 transition-opacity data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Drawer.Viewport className="fixed inset-0 z-50 flex items-end">
          <Drawer.Popup className="flex max-h-[88dvh] w-full translate-y-[var(--drawer-swipe-movement-y,0px)] flex-col rounded-t-3xl border-t bg-popover dark:bg-neutral-800 px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-popover-foreground transition-transform duration-200 outline-none data-ending-style:translate-y-full data-starting-style:translate-y-full data-swiping:transition-none motion-reduce:transition-none">
            <div className="shrink-0 touch-none pt-3 pb-2">
              <div className="mx-auto mb-2 h-1 w-12 rounded-full bg-muted-foreground/50" />
              <div className="flex items-center justify-between gap-3">
                <Drawer.Title className="flex min-w-0 items-center gap-3 text-xl font-semibold">{title}</Drawer.Title>
                <Drawer.Close className="min-h-11 font-medium text-primary">{t("common.done")}</Drawer.Close>
              </div>
            </div>
            <Drawer.Content className="min-h-0 overflow-y-auto overscroll-contain">{children}</Drawer.Content>
          </Drawer.Popup>
        </Drawer.Viewport>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

export function SettingsSelect({ label, ...props }: ComponentProps<typeof Select> & { label: string }) {
  useI18nSnapshot();
  const mobile = useIsMobile();
  if (!mobile) {
    return (
      <div className="grid min-w-0 gap-1.5">
        <span className="text-sm text-muted-foreground">{label}</span>
        <Select {...props} ariaLabel={label} className="h-9 text-sm" />
      </div>
    );
  }
  const selected = props.options.find((item) => item.value === props.value);
  return (
    <SettingsSheet
      title={label}
      trigger={
        <Drawer.Trigger
          id={props.id}
          disabled={props.disabled}
          className="flex min-h-12 w-full items-center justify-between gap-3 py-2 text-left text-base"
        >
          {label}
          <span className="flex items-center gap-1 text-right text-muted-foreground">
            {selected?.label ?? props.placeholder}
            <ChevronRight className="size-5 shrink-0" />
          </span>
        </Drawer.Trigger>
      }
    >
      {props.options.map((option) => (
        <Drawer.Close
          key={option.value}
          className="flex min-h-12 w-full items-center justify-between border-t text-left"
          aria-pressed={option.value === props.value}
          onClick={() => props.onValueChange(option.value)}
        >
          {option.label}
          {option.value === props.value && <Check className="size-5 text-primary" />}
        </Drawer.Close>
      ))}
    </SettingsSheet>
  );
}
