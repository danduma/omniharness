import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { emitNamedEvent } from "@/server/events/named-events";
import type { LiveVoiceEndReason, LiveVoiceEvent } from "@/shared/voice";
import type { CodexClient, CodexNotification, OpenCodexClient } from "./codex-client";
import type { SpokenTurn, VoiceConversation } from "./conversation";
import { VoiceError } from "./failure";

const ANSWER_TIMEOUT_MS = 20_000;
// Creating one can include making a git worktree.
const START_CONVERSATION_TIMEOUT_MS = 60_000;
const POLL_WAIT_MS = 20_000;
// A client that stops asking for events has closed its page or lost its connection.
const ABANDONED_AFTER_MS = 60_000;
// Codex refuses speech over 1,000 tokens; about a minute and a half is plenty to listen to.
const MAX_SPOKEN_CHARS = 1_500;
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

/** An answer as it can be read aloud: no code, tables or markup, cut at a sentence when long. */
export function speakable(markdown: string): { text: string; partial: boolean } {
  const plain = markdown
    .replace(/```[\s\S]*?(```|$)/g, "\n")
    .replace(/^\s*\|.*\|\s*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const skipped = /```|^\s*\|.*\|\s*$/m.test(markdown);
  if (plain.length <= MAX_SPOKEN_CHARS) return { text: plain, partial: skipped };
  const head = plain.slice(0, MAX_SPOKEN_CHARS);
  const end = Math.max(...[". ", "! ", "? ", "\n", "。"].map((mark) => head.lastIndexOf(mark)));
  return { text: head.slice(0, end > MAX_SPOKEN_CHARS / 2 ? end + 1 : MAX_SPOKEN_CHARS).trim(), partial: true };
}

function voiceInstructions(conversation: VoiceConversation | null) {
  return [
    `You are the voice of ${conversation ? `${conversation.agent}, ` : ""}a coding agent working on the person's project${conversation?.title ? ` in the conversation "${conversation.title}"` : ""}.`,
    "Speak the person's language. Keep everything you say short.",
    "You can't see the project or do any work yourself. Hand every request, question or decision about the project, the code or the agent's work to the backend, in the person's own words and with all their details. Never guess an answer.",
    "After handing something over, say in a few words that you passed it on, then wait quietly. The agent can take minutes.",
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
    if (this.ended || this.conversation) return;
    const conversation = runId === null ? null : await this.openStartedConversation(runId);
    if (conversation && !this.conversation && !this.ended) {
      this.runId = runId;
      this.conversation = conversation;
      this.watchAnswers();
    }
    this.starting?.settle(this.conversation !== null);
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
    if (this.abandoned) clearTimeout(this.abandoned);
    this.watching.abort();
    this.starting?.settle(false);
    this.push({ type: "ended", reason, ...(detail ? { detail } : {}) });
    emitNamedEvent({ kind: "voice.call_ended", ...this.ids(), reason, ...(detail ? { detail } : {}) });
    if (reason === "failed") {
      emitNamedEvent({ kind: "error.surfaced", code: "voice.call_failed", message: detail ?? "The voice call failed.", surface: "banner", ...(this.runId ? { runId: this.runId } : {}) });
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

  private receive({ method, params }: CodexNotification) {
    if (params.threadId !== this.threadId || this.ended) return;
    const role = params.role === "user" ? "user" : "assistant";
    switch (method) {
      case "thread/realtime/transcript/delta":
        if (role === "user" && !this.speaking) {
          this.speaking = true;
          this.utterance += 1;
        }
        this.push({ type: "caption", role, delta: String(params.delta ?? "") });
        return;
      case "thread/realtime/transcript/done":
        if (role === "user") this.speaking = false;
        this.push({ type: "caption_done", role, text: String(params.text ?? "").trim() });
        return;
      case "thread/realtime/error":
        void this.end("failed", String(params.message ?? ""));
        return;
      case "thread/realtime/closed":
        void this.end("closed", typeof params.reason === "string" ? params.reason : undefined);
        return;
      case "item/started": {
        const request = readSpokenRequest(params.item);
        if (request) void this.handOver(request, String(params.turnId));
      }
    }
  }

  /** Codex starts on the request by itself; its turn is stopped and the conversation's agent gets the work. */
  private async handOver(text: string, turnId: string) {
    void this.client?.request("turn/interrupt", { threadId: this.threadId, turnId }).catch((error) => {
      // It has no tools and an empty folder, so a turn that can't be stopped only wastes its own reply.
      emitNamedEvent({ kind: "voice.call_interrupt_failed", ...this.ids(), reason: String(error) });
    });
    // After a failure ChatGPT may try again by itself, which could start the same work twice.
    if (this.lastRequest?.text === text && this.lastRequest.utterance === this.utterance) {
      emitNamedEvent({ kind: "voice.repeated_request_ignored", ...this.ids() });
      return;
    }
    this.lastRequest = { text, utterance: this.utterance };
    try {
      await this.deliver(text);
      emitNamedEvent({ kind: "voice.request_sent", ...this.ids() });
      this.push({ type: "request", text, delivered: true });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      emitNamedEvent({ kind: "voice.request_failed", ...this.ids(), reason });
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
    await this.starting?.done;
    if (!this.conversation) throw new VoiceError("failed", "The conversation couldn't be started.");
    await this.conversation.send(text, this.busyAction);
  }

  private watchAnswers() {
    void this.conversation?.watch((turn) => void this.speak(turn), this.watching.signal)
      .catch((error) => this.end("failed", error instanceof Error ? error.message : String(error)));
  }

  private ids() {
    return { callId: this.id, ...(this.runId ? { runId: this.runId } : {}) };
  }

  private async speak(turn: SpokenTurn) {
    const { text, partial } = speakable(turn.text);
    this.push({ type: "answer", partial });
    await this.say(text || "The agent is done. Its answer is on the screen.");
  }

  private async say(text: string) {
    if (this.ended) return;
    await this.client?.request("thread/realtime/appendSpeech", { threadId: this.threadId, text }).catch((error) => {
      if (!this.ended) emitNamedEvent({ kind: "voice.speech_failed", ...this.ids(), reason: String(error) });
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
