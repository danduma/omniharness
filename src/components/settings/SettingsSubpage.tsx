import type { ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { t, useI18nSnapshot } from "@/lib/i18n";

export function SettingsSubpage({ title, children }: { title: string; children: ReactNode }) {
  useI18nSnapshot();
  return (
    <Dialog>
      <DialogTrigger className="flex min-h-13 w-full items-center justify-between gap-3 border-t py-2 text-left font-medium hover:text-primary">
        {title}
        <ChevronRight className="size-5 text-muted-foreground" />
      </DialogTrigger>
      <DialogContent showCloseButton={false} className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 max-md:top-[var(--omni-viewport-offset-top,0px)] max-md:h-[var(--omni-viewport-height,100dvh)] max-md:max-h-none max-md:max-w-none max-md:translate-y-0 max-md:rounded-none max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] sm:max-w-none md:max-w-xl">
        <header className="flex min-h-14 shrink-0 items-center gap-3 border-b px-4">
          <DialogClose aria-label={t("common.back")} className="-ml-2 grid size-11 shrink-0 place-items-center text-primary">
            <ChevronLeft />
          </DialogClose>
          <DialogTitle className="font-semibold">{title}</DialogTitle>
        </header>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain p-5">{children}</div>
      </DialogContent>
    </Dialog>
  );
}
