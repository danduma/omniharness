import { useEffect } from "react";
import { Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { homeUiSetters } from "@/interface/home/HomeUiStateManager";
import { voiceManager } from "@/interface/voice/VoiceManager";
import { formatBytes } from "@/lib/chat-attachments";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSelector } from "@/lib/use-manager-snapshot";
import type { VoiceModelInfo } from "@/shared/voice";
import { problemText, VOICE_ENGINE_NAMES } from "./copy";

const buttonClass = "max-md:min-h-11";

function ModelRow({ model, selected }: { model: VoiceModelInfo; selected: boolean }) {
  const name = VOICE_ENGINE_NAMES[model.id];
  const downloading = model.downloadedBytes !== null;
  const percent = Math.floor(((model.downloadedBytes ?? 0) / model.sizeBytes) * 100);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" data-voice-engine={model.id}>
      <div className="min-w-48 flex-1">
        <p className="flex flex-wrap items-center gap-x-2">
          <span className="font-medium">{name}</span>
          <span className="text-sm text-muted-foreground tabular-nums">{formatBytes(model.sizeBytes)}</span>
          {selected && model.installed && <Badge variant="secondary">{t("voice.inUse")}</Badge>}
        </p>
        <p className="text-sm text-muted-foreground">{t(`voice.engine.${model.id}`)}</p>
        {downloading && (
          <div className="mt-2 flex items-center gap-3">
            <div
              role="progressbar"
              aria-label={t("voice.downloadProgress", { model: name })}
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted"
            >
              <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${percent}%` }} />
            </div>
            <span className="text-sm text-muted-foreground tabular-nums">{t("voice.percent", { percent })}</span>
          </div>
        )}
        {model.failure && <p role="alert" className="mt-1 text-sm text-destructive">{problemText(model.failure)}</p>}
      </div>
      {downloading ? (
        <Button variant="ghost" className={buttonClass} onClick={() => void voiceManager.act({ action: "cancel_download", model: model.id })}>
          {t("common.cancel")}
        </Button>
      ) : !model.installed ? (
        <Button
          variant={selected ? "default" : "outline"}
          className={buttonClass}
          aria-label={t("voice.downloadAria", { model: name })}
          onClick={() => void voiceManager.act({ action: "download", model: model.id })}
        >
          {t("voice.download")}
        </Button>
      ) : (
        <>
          {!selected && (
            <Button variant="outline" className={buttonClass} aria-label={t("voice.useAria", { engine: name })} onClick={() => void voiceManager.act({ action: "select", engine: model.id })}>
              {t("voice.use")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="max-md:size-11"
            aria-label={t("voice.deleteAria", { model: name })}
            title={t("voice.deleteAria", { model: name })}
            onClick={() => void voiceManager.act({ action: "remove", model: model.id })}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </>
      )}
    </li>
  );
}

/** Every way to turn speech into text, and what it takes to use each one. */
export function VoiceEngineList({ onLeave }: { onLeave?: () => void }) {
  useI18nSnapshot();
  const snapshot = useManagerSelector(voiceManager, (state) => state.snapshot);
  const problem = useManagerSelector(voiceManager, (state) => state.settingsProblem);
  const elsewhere = useManagerSelector(voiceManager, (state) => state.elsewhere);
  useEffect(() => voiceManager.watch(), []);
  const chatgptSelected = snapshot?.engine === "chatgpt";

  return (
    <div>
      {elsewhere && <p className="py-2 text-sm [overflow-wrap:anywhere]">{t("voice.dictation.elsewhere", { server: elsewhere })}</p>}
      {problem && <p role="alert" className="py-2 text-sm text-destructive">{problemText(problem)}</p>}
      {snapshot ? (
        <ul className="divide-y">
          {snapshot.models.map((model) => <ModelRow key={model.id} model={model} selected={snapshot.engine === model.id} />)}
          <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" data-voice-engine="chatgpt">
            <div className="min-w-48 flex-1">
              <p className="flex flex-wrap items-center gap-x-2">
                <span className="font-medium">{VOICE_ENGINE_NAMES.chatgpt}</span>
                {chatgptSelected && <Badge variant="secondary">{t("voice.inUse")}</Badge>}
              </p>
              <p className="text-sm text-muted-foreground">{t("voice.engine.chatgpt")}</p>
              {snapshot.chatgptSignedIn === false && <p className="mt-1 text-sm">{problemText("signed_out")}</p>}
            </div>
            {snapshot.chatgptSignedIn === false ? !elsewhere && (
              // Agent settings are those of the server being viewed.
              <Button
                variant="outline"
                className={buttonClass}
                onClick={() => {
                  onLeave?.();
                  homeUiSetters.setActiveSettingsTab("agents");
                  homeUiSetters.setShowSettings(true);
                }}
              >
                {t("voice.openAgents")}
              </Button>
            ) : !chatgptSelected && (
              <Button variant="outline" className={buttonClass} aria-label={t("voice.useAria", { engine: VOICE_ENGINE_NAMES.chatgpt })} onClick={() => void voiceManager.act({ action: "select", engine: "chatgpt" })}>
                {t("voice.use")}
              </Button>
            )}
          </li>
        </ul>
      ) : !problem && <p className="py-3 text-sm text-muted-foreground">{t("voice.loading")}</p>}
    </div>
  );
}
