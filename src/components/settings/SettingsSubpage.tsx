import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

export const settingsPanelTransition = "h-[var(--collapsible-panel-height)] overflow-hidden transition-[height,opacity] duration-150 ease-out data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0 motion-reduce:transition-none motion-reduce:duration-0";

export function SettingsDisclosure({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group flex min-h-11 w-full items-center justify-between gap-3 border-t py-2 text-left text-sm font-medium hover:text-primary">
        {title}
        <ChevronRight className="size-4 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-90 motion-reduce:transition-none" />
      </CollapsibleTrigger>
      <CollapsibleContent className={settingsPanelTransition}>
        <div className="pb-3">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
