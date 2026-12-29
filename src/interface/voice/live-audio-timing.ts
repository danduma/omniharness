import type { LiveVoiceTiming } from "@/shared/voice";

// A brief local confirmation of transcription, independent of delivery.
function playCue(context: AudioContext) {
  const tone = context.createOscillator();
  const gain = context.createGain();
  const now = context.currentTime;
  tone.frequency.value = 740;
  gain.gain.setValueAtTime(0, now);
  gain.gain.linearRampToValueAtTime(0.035, now + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
  tone.connect(gain).connect(context.destination);
  tone.start(now);
  tone.stop(now + 0.1);
}

/**
 * Realtime V3 sends turn.done after it has decided to reply. Estimate the
 * earlier mic boundary from the last active frame. Measure the remote track
 * separately: a caption or a playing event on a silent stream is not speech.
 * These estimates never gate audio, end a turn or trigger a delegation.
 */
export function monitorCallAudio(microphone: MediaStream, events: RTCDataChannel, report: (timing: LiveVoiceTiming) => void) {
  const context = new AudioContext();
  const level = (stream: MediaStream) => {
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    const frame = new Float32Array(analyser.fftSize);
    return () => {
      analyser.getFloatTimeDomainData(frame);
      let energy = 0;
      for (const sample of frame) energy += sample * sample;
      return energy / frame.length;
    };
  };
  const input = level(microphone);
  let output: (() => number) | null = null;
  let lastInput = -Infinity;
  let lastOutput = -Infinity;
  let waitingForOutput = false;
  let transcribing = false;
  let acknowledged = false;
  const timer = setInterval(() => {
    const now = performance.now();
    // About -40 dBFS after noise suppression and automatic gain control.
    if (input() > 0.0001) lastInput = now;
    if (transcribing && !acknowledged && now - lastInput >= 450 && now - lastInput < 3_000
      && now - lastOutput > 450 && context.state === "running" && microphone.getAudioTracks().some(track => track.enabled)) {
      acknowledged = true;
      playCue(context);
      report({ stage: "local_cue", agoMs: 0 });
    }
    if (output && output() > 0.0001) {
      if (waitingForOutput && now - lastOutput > 300) {
        waitingForOutput = false;
        report({ stage: "playback_started", agoMs: 0 });
      }
      lastOutput = now;
    }
  }, 40);
  const onMessage = (message: MessageEvent) => {
    if (typeof message.data !== "string") return;
    let event: { type?: string; turn?: { role?: string } };
    try {
      event = JSON.parse(message.data);
    } catch {
      return; // Data channel messages outside the JSON protocol.
    }
    if (event?.type === "input_transcript.added") transcribing = true;
    if (event?.type === "turn.done" && event.turn?.role === "user") {
      const agoMs = Math.round(performance.now() - lastInput);
      if (agoMs <= 60_000) report({ stage: "input_quiet", agoMs });
      lastInput = -Infinity;
      transcribing = false;
      acknowledged = false;
    }
    if (event?.type === "output_transcript.added") {
      transcribing = false;
      if (performance.now() - lastOutput > 300) waitingForOutput = true;
    }
  };
  events.addEventListener("message", onMessage);
  return {
    listen(stream: MediaStream) { output = level(stream); },
    close() {
      events.removeEventListener("message", onMessage);
      clearInterval(timer);
      void context.close();
    },
  };
}
