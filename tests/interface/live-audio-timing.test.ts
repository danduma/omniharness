import { expect, it, vi } from "vitest";
import { monitorCallAudio } from "@/interface/voice/live-audio-timing";

it("cues once after a transcribed pause, measures remote audio separately and releases the monitor", () => {
  vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
  const cue = vi.fn();
  const close = vi.fn();
  const report = vi.fn();
  const levels = [0.1, 0];
  let next = 0;
  vi.stubGlobal("AudioContext", class {
    state = "running";
    currentTime = 0;
    close = close;
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() {
      const index = next++;
      return { getFloatTimeDomainData: (frame: Float32Array) => frame.fill(levels[index]) };
    }
    createOscillator() { return { frequency: {}, start: cue, stop() {}, connect: (node: unknown) => node }; }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
  });
  const track = { enabled: true };
  const microphone = { getAudioTracks: () => [track] } as unknown as MediaStream;
  const events = new EventTarget() as RTCDataChannel;
  const send = (type: string) => events.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type, turn: { role: "user" } }) }));
  try {
    const monitor = monitorCallAudio(microphone, events, report);
    monitor.listen({} as MediaStream);
    vi.advanceTimersByTime(80);
    levels[0] = 0;
    vi.advanceTimersByTime(600);
    expect(cue).not.toHaveBeenCalled();
    send("input_transcript.added");
    vi.advanceTimersByTime(600);
    send("input_transcript.added");
    vi.advanceTimersByTime(400);
    expect(cue).toHaveBeenCalledTimes(1);
    send("turn.done");
    send("output_transcript.added");
    expect(report.mock.calls).toEqual([[{ stage: "local_cue", agoMs: 0 }], [{ stage: "input_quiet", agoMs: 1600 }]]);
    levels[1] = 0.1;
    vi.advanceTimersByTime(200);
    expect(report).toHaveBeenLastCalledWith({ stage: "playback_started", agoMs: 0 });
    track.enabled = false;
    levels[1] = 0;
    levels[0] = 0.1;
    send("input_transcript.added");
    vi.advanceTimersByTime(80);
    levels[0] = 0;
    vi.advanceTimersByTime(800);
    expect(cue).toHaveBeenCalledTimes(1);
    monitor.close();
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
