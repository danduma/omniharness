import { t, useI18nSnapshot } from "@/lib/i18n";
import { VoiceEngineList } from "./VoiceEngineList";

/** Settings → Voice. Changes here take effect right away, like the installs in Agents. */
export function VoiceSettingsPanel() {
  useI18nSnapshot();
  return (
    <div className="space-y-8">
      <section aria-labelledby="voice-dictation-title">
        <h3 id="voice-dictation-title" className="text-xl font-semibold">{t("voice.dictation.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("voice.dictation.help")}</p>
        <VoiceEngineList />
      </section>
      <section aria-labelledby="voice-live-title">
        <h3 id="voice-live-title" className="text-xl font-semibold">{t("voice.live.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("voice.live.help")}</p>
      </section>
    </div>
  );
}
