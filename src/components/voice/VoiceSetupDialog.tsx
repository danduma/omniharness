import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { voiceManager } from "@/interface/voice/VoiceManager";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSelector } from "@/lib/use-manager-snapshot";
import { VoiceEngineList } from "./VoiceEngineList";

/** Opens instead of recording when nothing can transcribe yet. */
export function VoiceSetupDialog() {
  useI18nSnapshot();
  const open = useManagerSelector(voiceManager, (state) => state.setupOpen);
  const ready = useManagerSelector(voiceManager, (state) => state.snapshot?.ready ?? false);
  const close = () => voiceManager.setSetupOpen(false);
  return (
    <Dialog open={open} onOpenChange={(next) => voiceManager.setSetupOpen(next)}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogTitle>{t("voice.setup.title")}</DialogTitle>
        <DialogDescription>{t("voice.setup.help")}</DialogDescription>
        <VoiceEngineList onLeave={close} />
        <div className="flex flex-wrap items-center justify-end gap-3">
          {ready && <p role="status" className="text-sm">{t("voice.setup.ready")}</p>}
          <Button variant={ready ? "default" : "ghost"} className="max-md:min-h-11" onClick={close}>{t(ready ? "voice.setup.done" : "common.close")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
