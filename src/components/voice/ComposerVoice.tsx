import type { RefObject } from "react";
import { AudioLines, LoaderCircle, Mic, MicOff, PhoneOff, Square } from "lucide-react";
import { AnimatedStatusText } from "@/components/AnimatedStatusText";
import { Button } from "@/components/ui/button";
import { homeUiSetters, homeUiStateManager } from "@/interface/home/HomeUiStateManager";
import { insertDictation } from "@/interface/voice/insert-dictation";
import { liveVoiceManager } from "@/interface/voice/LiveVoiceManager";
import { VOICE_RETRIES, voiceManager } from "@/interface/voice/VoiceManager";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { cn } from "@/lib/utils";
import { problemText } from "./copy";

const roundButton = "h-8 w-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground max-sm:h-9 max-sm:w-9";

function duration(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The microphone, and the button that starts a call with the agent of this conversation or a new one. */
export function ComposerVoiceButtons({ commandInputRef, runId, busyAction, hasDraft }: {
  commandInputRef: RefObject<HTMLTextAreaElement | null>;
  runId: string | null;
  busyAction: "steer" | "queue";
  hasDraft: boolean;
}) {
  useI18nSnapshot();
  const phase = useManagerSelector(voiceManager, (state) => state.phase);
  const supported = useManagerSelector(voiceManager, (state) => state.supported);
  const callPhase = useManagerSelector(liveVoiceManager, (state) => state.phase);
  const startsConversations = useManagerSelector(liveVoiceManager, (state) => state.startsConversations);
  if (!supported || callPhase !== "idle") return null;

  const insert = (text: string) => {
    // Read now, not when recording began: the draft may have been edited or switched since.
    const { command, commandCursor } = homeUiStateManager.getSnapshot();
    const draft = insertDictation(command, commandCursor, text);
    homeUiSetters.setComposerDraft(draft);
    // Nothing to edit when it is about to be sent; focusing would only open a phone's keyboard.
    if (voiceManager.getSnapshot().send) return;
    requestAnimationFrame(() => {
      commandInputRef.current?.focus();
      commandInputRef.current?.setSelectionRange(draft.commandCursor, draft.commandCursor);
    });
  };
  const recording = phase === "recording";
  const busy = phase === "starting" || phase === "transcribing";
  const label = t(recording ? "voice.dictation.finish" : "voice.dictation.start");
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        disabled={busy}
        aria-label={label}
        aria-pressed={recording}
        title={label}
        className={cn(roundButton, recording && "bg-destructive/15 text-destructive hover:bg-destructive/25 hover:text-destructive")}
        onClick={() => {
          liveVoiceManager.dismissProblem();
          void (recording ? voiceManager.finish() : voiceManager.start(insert));
        }}
      >
        {busy ? <LoaderCircle className="size-[18px] animate-spin motion-reduce:animate-none" /> : recording ? <Square className="size-[13px] fill-current" /> : <Mic className="size-[18px]" />}
      </Button>
      {(runId || startsConversations) && !hasDraft && phase === "idle" && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("voice.live.start")}
          title={t("voice.live.start")}
          className={roundButton}
          onClick={() => void liveVoiceManager.start(runId, busyAction)}
        >
          <AudioLines className="size-[18px]" />
        </Button>
      )}
    </>
  );
}

function Problem({ text, retry, onDismiss }: { text: string; retry?: () => void; onDismiss: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-sm">
      <p className="min-w-48 flex-1 text-destructive [overflow-wrap:anywhere]">{text}</p>
      {retry && <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" onClick={retry}>{t("voice.retry")}</Button>}
      <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11" onClick={onDismiss}>{t("errors.dismiss")}</Button>
    </div>
  );
}

function DictationStatus() {
  const { phase, seconds, level, retries, problem, canRetry } = useManagerSnapshot(voiceManager);
  if (problem) return <Problem text={problemText(problem)} retry={canRetry ? () => void voiceManager.retry() : undefined} onDismiss={() => voiceManager.cancel()} />;
  if (phase !== "recording" && phase !== "transcribing") return null;
  return (
    <div className="flex items-center gap-3 pb-2 text-sm">
      {phase === "recording" ? (
        <>
          <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
            <span className="size-2.5 rounded-full bg-destructive" style={{ transform: `scale(${1 + level * 0.6})` }} />
          </span>
          <span role="status">{t("voice.dictation.listening")}</span>
          <span className="text-muted-foreground tabular-nums">{duration(seconds)}</span>
        </>
      ) : (
        <span role="status" className="min-w-0 [overflow-wrap:anywhere]">
          <AnimatedStatusText text={retries > 0 ? t("voice.dictation.retrying", { attempt: retries, total: VOICE_RETRIES }) : t("voice.dictation.transcribing")} />
        </span>
      )}
      <Button type="button" variant="ghost" size="sm" className="ml-auto max-md:min-h-11" onClick={() => voiceManager.cancel()}>{t("common.cancel")}</Button>
    </div>
  );
}

function CallStatus({ runId }: { runId: string | null }) {
  const call = useManagerSnapshot(liveVoiceManager);
  if (call.problem) return <Problem text={problemText(call.problem)} onDismiss={() => liveVoiceManager.dismissProblem()} />;
  if (call.phase === "idle") return null;
  const elsewhere = call.runId !== runId;
  const status = call.phase === "connecting" ? t("voice.live.connecting")
    : elsewhere ? t("voice.live.elsewhere")
      : call.progress ? t(`voice.live.${call.progress}`)
        : call.muted ? t("voice.live.muted") : t("voice.live.listening");
  return (
    <div className="flex items-start gap-3 pb-2 text-sm" data-live-voice={call.phase}>
      <AudioLines aria-hidden="true" className={cn("mt-1.5 size-4 shrink-0 text-primary", call.phase === "connecting" && "animate-pulse motion-reduce:animate-none")} />
      <div className="min-w-0 flex-1 py-1">
        <p role="status">{status}</p>
        {call.caption && !elsewhere && (
          // Reversed so that a long caption keeps its newest lines in view, not its first.
          <div className="flex max-h-[3lh] flex-col-reverse overflow-hidden">
            <p className="text-muted-foreground [overflow-wrap:anywhere]">
              {t(call.caption.role === "user" ? "voice.live.youSaid" : "voice.live.voiceSaid", { text: call.caption.text.trim() })}
            </p>
          </div>
        )}
      </div>
      {call.phase === "live" && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="max-md:size-11"
          aria-pressed={call.muted}
          aria-label={t(call.muted ? "voice.live.unmute" : "voice.live.mute")}
          title={t(call.muted ? "voice.live.unmute" : "voice.live.mute")}
          onClick={() => liveVoiceManager.toggleMute()}
        >
          {call.muted ? <MicOff /> : <Mic />}
        </Button>
      )}
      <Button type="button" variant="destructive" size="icon" className="max-md:size-11" aria-label={t("voice.live.end")} title={t("voice.live.end")} onClick={() => liveVoiceManager.hangUp()}>
        <PhoneOff />
      </Button>
    </div>
  );
}

/** What the microphone or a call is doing, above the composer's buttons. */
export function ComposerVoiceStatus({ runId }: { runId: string | null }) {
  useI18nSnapshot();
  const idle = useManagerSelector(liveVoiceManager, state => state.phase === "idle");
  return (
    <>
      {idle && <DictationStatus />}
      <CallStatus runId={runId} />
    </>
  );
}
