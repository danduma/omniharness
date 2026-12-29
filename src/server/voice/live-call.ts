import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { emitNamedEvent, type VoiceTimingStage } from "@/server/events/named-events";
import type { LiveVoiceEndReason, LiveVoiceEvent, LiveVoiceTiming } from "@/shared/voice";
import type { CodexClient, CodexNotification, OpenCodexClient } from "./codex-client";
import type { VoiceConversation } from "./conversation";
import { VoiceError } from "./failure";
import { AnswerSpeech } from "./answer-speech";

export { speakable } from "./answer-speech";

const ANSWER_TIMEOUT_MS = 20_000;
// Creating one can include making a git worktree.
const START_CONVERSATION_TIMEOUT_MS = 60_000;
const POLL_WAIT_MS = 20_000;
// A client that stops asking for events has closed its page or lost its connection.
const ABANDONED_AFTER_MS = 60_000;
const MAX_CONTEXT_CHARS = 3_000;

type EventBody = LiveVoiceEvent extends infer Event ? (Event extends LiveVoiceEvent ? Omit<Event, "seq"> : never) : never;

/** The request inside the message Codex writes when the voice hands work over. */
export function readSpokenRequest(item: unknown): string | null {
  const record = item as { type?: unknown; content?: Array<{ type?: unknown; text?: unknown }> } | null;
  const text = record?.type === "userMessage" && Array.isArray(record.content) ? record.content[0]?.text : null;
  if (typeof text !== "string" || !text.trimStart().startsWith("<realtime_delegation>")) return null;
  const input = /<input>([\s\S]*?)<\/input>/.exec(text)?.[1]
    ?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"").replaceAll("&apos;", "'").replaceAll("&amp;", "&").trim();
  return input || null;
}

function voiceInstructions(conversation: VoiceConversation | null) {
  return [
    `You are the voice of ${conversation ? `${conversation.agent}, ` : ""}a coding agent working on the person's project${conversation?.title ? ` in the conversation "${conversation.title}"` : ""}.`,
    "Speak the person's language. Keep everything you say short.",
    "You can't see the project or do any work yourself. Hand every request, question or decision about the project, the code or the agent's work to the backend, in the person's own words and with all their details. Never guess an answer.",
    "Delegate immediately. Acknowledge once in one or two words without repeating the request. Then wait quietly for the agent.",
    "Read each new piece of the agent's speech promptly, without repeating earlier pieces.",
    "The agent's answer arrives as speech for you to read out. After reading it, stop and wait for the person. Never hand the same request over again, even when it didn't get through, and never ask for more on your own.",
    "Answer small talk yourself.",
  ].join("\n");
}

/**
 * One spoken conversation. ChatGPT listens and talks over a WebRTC connection
 * straight from the person's device; this side only sets it up through Codex,
 * passes requests to the conversation's own agent, and hands back its answers.
 */
export class LiveVoiceCall {
  readonly id = randomUUID();
  private readonly events: LiveVoiceEvent[] = [];
  private readonly watching = new AbortController();
  private readonly waiters = new Set<() => void>();
  private client: CodexClient | null = null;
  private threadId = "";
  private directory: string | null = null;
  private abandoned: ReturnType<typeof setTimeout> | null = null;
  private ended = false;
  /** Counts what the person says, to tell a request said twice from one ChatGPT hands over twice. */
  private utterance = 0;
  private speaking = false;
  private assistantSpeaking = false;
  private readonly startedAt = performance.now();
  private readonly handoffs: string[] = [];
  private readonly relayCopies: string[] = [];
  private lastAnswerKey: string | null = null;
  private readonly speech = new AnswerSpeech(
    text => this.say(text),
    partial => this.push({ type: "answer", partial }),
  );
  private lastRequest: { text: string; utterance: number } | null = null;
  /** While the client creates the conversation for the first request. */
  private starting: { done: Promise<void>; settle: (started: boolean) => void } | null = null;

  constructor(
    private runId: string | null,
    private conversation: VoiceConversation | null,
    private readonly busyAction: "steer" | "queue",
    private readonly openClient: OpenCodexClient,
    private readonly openStartedConversation: (runId: string) => Promise<VoiceConversation | null>,
    private readonly onEnded: (call: LiveVoiceCall) => void = () => {},
  ) {}

  /** Returns the answer to the client's WebRTC offer. */
  async start(offer: string): Promise<string> {
    try {
      const client = this.client = await this.openClient();
      if (this.ended) throw new VoiceError("failed", "The call was ended while starting.");
      client.onExit(() => void this.end("failed", "Codex stopped."));
      const status = await client.request("getAuthStatus", { includeToken: false, refreshToken: false });
      if (status.authMethod !== "chatgpt") throw new VoiceError("signed_out", "Codex isn't signed in with ChatGPT.");

      // An empty folder and no tools: this thread only ever relays.
      this.directory = await mkdtemp(path.join(tmpdir(), "omniharness-voice-"));
      const started = await client.request("thread/start", {
        ephemeral: true,
        cwd: this.directory,
        sandbox: "read-only",
        approvalPolicy: "never",
        environments: [],
        developerInstructions: "This thread only carries a voice call. Never act on its messages.",
      });
      this.threadId = String((started.thread as { id?: unknown } | undefined)?.id ?? "");

      const answer = new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new VoiceError("failed", "ChatGPT didn't answer the call.")), ANSWER_TIMEOUT_MS);
        const settle = () => clearTimeout(timer);
        client.onNotification(({ method, params }) => {
          if (params.threadId !== this.threadId) return;
          if (method === "thread/realtime/sdp") { settle(); resolve(String(params.sdp)); }
          if (method === "thread/realtime/error") { settle(); reject(new VoiceError("failed", String(params.message))); }
          if (method === "thread/realtime/closed") { settle(); reject(new VoiceError("failed", String(params.reason ?? "ChatGPT closed the call."))); }
        });
        client.onExit(() => { settle(); reject(new VoiceError("failed", "Codex stopped.")); });
      });
      // It may fail while the start request is still waiting.
      answer.catch(() => {});
      client.onNotification((notification) => this.receive(notification));

      const lastAnswer = this.conversation?.lastAnswer;
      await client.request("thread/realtime/start", {
        threadId: this.threadId,
        outputModality: "audio",
        transport: { type: "webrtc", sdp: offer },
        version: "v3",
        clientManagedHandoffs: true,
        delegationAckFiller: true,
        includeStartupContext: false,
        prompt: voiceInstructions(this.conversation),
        ...(lastAnswer ? { initialItems: [{ role: "assistant", text: lastAnswer.text.slice(-MAX_CONTEXT_CHARS) }] } : {}),
      });
      const sdp = await answer;
      emitNamedEvent({ kind: "voice.call_started", ...this.ids() });
      this.keepAlive();
      this.watchAnswers();
      return sdp;
    } catch (error) {
      await this.end("failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** The client's reply to `start_conversation`; null when it couldn't create one. */
  async conversationStarted(runId: string | null) {
    const starting = this.starting;
    if (!starting || this.ended || this.conversation) {
      emitNamedEvent({ kind: "voice.attachment_ignored", ...this.ids() });
      return;
    }
    let conversation: VoiceConversation | null;
    try {
      conversation = runId === null ? null : await this.openStartedConversation(runId);
    } catch (error) {
      // Unblock the pending handoff now instead of waiting for the start timeout.
      if (this.starting === starting) starting.settle(false);
      throw error;
    }
    if (this.starting !== starting) {
      emitNamedEvent({ kind: "voice.attachment_ignored", ...this.ids() });
      return;
    }
    if (conversation) {
      this.runId = runId;
      this.conversation = conversation;
    }
    starting.settle(this.conversation !== null);
  }

  /** Waits for events after `seq`, so clients can follow along with plain requests. */
  async eventsAfter(seq: number, signal?: AbortSignal): Promise<LiveVoiceEvent[]> {
    this.keepAlive();
    const read = () => this.events.filter((event) => event.seq > seq);
    if (read().length === 0 && !this.ended) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiters.delete(done);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, POLL_WAIT_MS);
        this.waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    this.keepAlive();
    return read();
  }

  async end(reason: LiveVoiceEndReason, detail?: string) {
    if (this.ended) return;
    this.ended = true;
    this.finishUtterance();
    if (this.abandoned) clearTimeout(this.abandoned);
    this.watching.abort();
    this.speech.cancel();
    this.starting?.settle(false);
    this.push({ type: "ended", reason, ...(detail ? { detail } : {}) });
    emitNamedEvent({ kind: "voice.call_ended", ...this.ids(), reason, ...(detail ? { detail } : {}) });
    if (reason === "failed") {
      emitNamedEvent({ kind: "error.surfaced", code: "voice.call_failed", message: detail ?? "The voice call failed.", surface: "banner", ...this.ids() });
    }
    this.onEnded(this);
    // Ending the process ends the call too; asking first lets ChatGPT close it cleanly.
    if (this.client && this.threadId) {
      await Promise.race([
        this.client.request("thread/realtime/stop", { threadId: this.threadId }).catch(() => null),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
    this.client?.close();
    if (this.directory) await rm(this.directory, { recursive: true, force: true }).catch(() => {});
  }

  recordTiming({ stage, agoMs }: LiveVoiceTiming) {
    if (!this.ended) this.mark(stage, this.utterance, agoMs);
  }

  private mark(stage: VoiceTimingStage, utterance = this.utterance, agoMs = 0) {
    const elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt - agoMs));
    emitNamedEvent({ kind: "voice.turn_timing", ...this.ids(), stage, utterance, elapsedMs });
  }

  private finishUtterance() {
    // Includes small talk. A transcript alone is never permission to send it.
    if (this.utterance && this.lastRequest?.utterance !== this.utterance) this.mark("no_handoff_observed");
  }

  private receive({ method, params }: CodexNotification) {
    if (params.threadId !== this.threadId || this.ended) return;
    const role = params.role === "user" ? "user" : "assistant";
    switch (method) {
      case "thread/realtime/transcript/delta":
        if (role === "user" && !this.speaking) {
          this.finishUtterance();
          this.speech.cancel();
          this.speaking = true;
          this.utterance += 1;
          this.mark("transcript_started");
        } else if (role === "assistant" && !this.assistantSpeaking) {
          this.assistantSpeaking = true;
          this.mark("assistant_transcript");
        }
        this.push({ type: "caption", role, delta: String(params.delta ?? "") });
        return;
      case "thread/realtime/transcript/done":
        if (role === "user") {
          if (!this.speaking && String(params.text ?? "").trim()) {
            this.finishUtterance();
            this.utterance += 1;
          }
          this.speaking = false;
          this.mark("transcript_done");
        } else this.assistantSpeaking = false;
        this.push({ type: "caption_done", role, text: String(params.text ?? "").trim() });
        return;
      case "thread/realtime/error":
        void this.end("failed", String(params.message ?? ""));
        return;
      case "thread/realtime/closed":
        void this.end("closed", typeof params.reason === "string" ? params.reason : undefined);
        return;
      case "thread/realtime/itemAdded": {
        // V3 exposes the actual handoff before the backing turn starts.
        // Ordinary transcripts (including small talk) never authorize work.
        const item = params.item as { type?: unknown; handoff_id?: unknown; input_transcript?: unknown } | null;
        if (item?.type !== "handoff_request" || typeof item.input_transcript !== "string") return;
        const text = item.input_transcript.trim();
        if (!text) return;
        const id = item.handoff_id;
        if (typeof id === "string" && id) {
          if (this.handoffs.includes(id)) {
            emitNamedEvent({ kind: "voice.repeated_request_ignored", ...this.ids() });
            return;
          }
          this.handoffs.push(id);
          if (this.handoffs.length > 128) this.handoffs.shift();
        }
        // The relay copy can turn up after the next person starts speaking.
        this.relayCopies.push(text);
        if (this.relayCopies.length > 32) this.relayCopies.shift();
        this.mark("handoff");
        void this.handOver(text);
        return;
      }
      case "item/started": {
        const request = readSpokenRequest(params.item);
        if (!request) return;
        this.mark("relay_request");
        const turnId = String(params.turnId);
        void this.client?.request("turn/interrupt", { threadId: this.threadId, turnId }).catch((error) => {
          emitNamedEvent({ kind: "voice.call_interrupt_failed", ...this.ids(), reason: String(error) });
        });
        const copy = this.relayCopies.indexOf(request);
        if (copy >= 0) this.relayCopies.splice(copy, 1);
        else void this.handOver(request);
      }
    }
  }

  private async handOver(text: string) {
    // After a failure ChatGPT may try again by itself, which could start the same work twice.
    if (this.lastRequest?.text === text && this.lastRequest.utterance === this.utterance) {
      emitNamedEvent({ kind: "voice.repeated_request_ignored", ...this.ids() });
      return;
    }
    const utterance = this.utterance;
    this.lastRequest = { text, utterance };
    const creating = !this.conversation && !this.starting;
    this.push({ type: "delegating" });
    try {
      await this.deliver(text);
      if (this.ended) return;
      this.mark("delivered", utterance);
      emitNamedEvent({ kind: "voice.request_sent", ...this.ids() });
      this.push({ type: "request", text, delivered: true });
      // A newly attached run can already have an answer. Publish delivery
      // before watching it, or a fast answer leaves the UI stuck on working.
      if (creating) this.watchAnswers();
    } catch (error) {
      if (this.ended) return;
      const reason = error instanceof Error ? error.message : String(error);
      emitNamedEvent({ kind: "voice.request_failed", ...this.ids(), reason });
      emitNamedEvent({ kind: "error.surfaced", code: "voice.request_failed", surface: "banner", message: reason, ...this.ids() });
      this.push({ type: "request", text, delivered: false });
      await this.say("That didn't reach the agent. Please check the screen.");
    }
  }

  private async deliver(text: string) {
    if (!this.conversation && !this.starting) {
      // The client creates it the way its send button does, with everything chosen there.
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const settle = (started: boolean) => {
        clearTimeout(timer);
        this.starting = null;
        if (started) resolve();
        else reject(new VoiceError("failed", "The conversation couldn't be started."));
      };
      const timer = setTimeout(() => settle(false), START_CONVERSATION_TIMEOUT_MS);
      this.starting = { done: promise, settle };
      this.push({ type: "start_conversation", text });
      return promise;
    }
    // Said while the conversation was still being created: it goes in as the next message.
    if (this.starting) await this.starting.done;
    if (!this.conversation) throw new VoiceError("failed", "The conversation couldn't be started.");
    await this.conversation.send(text, this.busyAction);
  }

  private watchAnswers() {
    void this.conversation?.watch((turn) => {
      if (this.ended) return;
      if (this.lastAnswerKey !== turn.key) {
        this.lastAnswerKey = turn.key;
        this.mark("agent_text");
      }
      this.speech.update(turn);
    }, this.watching.signal)
      .catch((error) => this.end("failed", error instanceof Error ? error.message : String(error)));
  }

  private ids() {
    return { callId: this.id, ...(this.runId ? { runId: this.runId } : {}) };
  }

  private async say(text: string) {
    if (this.ended) return;
    this.mark("speech_requested");
    await this.client?.request("thread/realtime/appendSpeech", { threadId: this.threadId, text }).catch((error) => {
      if (this.ended) return;
      emitNamedEvent({ kind: "voice.speech_failed", ...this.ids(), reason: String(error) });
      emitNamedEvent({ kind: "error.surfaced", code: "voice.speech_failed", surface: "banner", message: String(error), ...this.ids() });
    });
  }

  private push(event: EventBody) {
    this.events.push({ ...event, seq: (this.events.at(-1)?.seq ?? 0) + 1 } as LiveVoiceEvent);
    // Captions add up over a long call; a client is never this far behind.
    if (this.events.length > 2_000) this.events.splice(0, 1_000);
    for (const waiter of [...this.waiters]) waiter();
  }

  private keepAlive() {
    if (this.abandoned) clearTimeout(this.abandoned);
    if (this.ended) return;
    this.abandoned = setTimeout(() => void this.end("abandoned"), ABANDONED_AFTER_MS);
    this.abandoned.unref();
  }
}
