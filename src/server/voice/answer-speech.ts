import type { SpokenTurn } from "./conversation";

// Codex refuses speech over 1,000 tokens; about a minute and a half is plenty to listen to.
const MAX_SPOKEN_CHARS = 1_500;

/** An answer as it can be read aloud: no code, tables or markup, cut at a sentence when long. */
export function speakable(markdown: string): { text: string; partial: boolean } {
  const plain = markdown
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, "\n")
    .replace(/^[ \t]*\|.*$/gm, "")
    .replace(/!\[[^\]]*\]\([^)]*(?:\)|$)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*(?:\)|$)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
  const skipped = /```|~~~|^[ \t]*\|/m.test(markdown);
  if (plain.length <= MAX_SPOKEN_CHARS) return { text: plain, partial: skipped };
  const head = plain.slice(0, MAX_SPOKEN_CHARS);
  const end = Math.max(...[". ", "! ", "? ", "\n", "。"].map((mark) => head.lastIndexOf(mark)));
  return { text: head.slice(0, end > MAX_SPOKEN_CHARS / 2 ? end + 1 : MAX_SPOKEN_CHARS).trim(), partial: true };
}

// The first sentence can go straight out. Batch subsequent sentences so a
// fast token stream cannot flood Realtime with separate speech requests.
const BATCH_MS = 1_200;

function completeSentences(plain: string) {
  let end = 0;
  for (const match of plain.matchAll(/(?:[.!?]+["')\]]*(?=\s|$)|[。！？]+)/gu)) {
    end = match.index + match[0].length;
  }
  return plain.slice(0, end);
}

/** One call's speech cursor. Worker revisions contain the whole message. */
export class AnswerSpeech {
  private key: string | null = null;
  private spoken = "";
  private pending: SpokenTurn | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextBatch = 0;
  private sending = false;

  constructor(
    private readonly say: (text: string) => Promise<void>,
    private readonly completed: (partial: boolean) => void,
  ) {}

  update(turn: SpokenTurn) {
    this.pending = turn;
    this.flush();
  }

  cancel() {
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private flush() {
    if (this.sending || !this.pending) return;
    const turn = this.pending;
    if (this.key !== turn.key) {
      this.key = turn.key;
      this.spoken = "";
      this.nextBatch = 0;
    }
    const wait = this.nextBatch - Date.now();
    if (turn.streaming && wait > 0) {
      this.timer ??= setTimeout(() => { this.timer = null; this.flush(); }, wait);
      return;
    }
    this.cancel();
    const { text, partial } = speakable(turn.text);
    const ready = turn.streaming ? completeSentences(text) : text;
    // Already spoken audio cannot be revised. Leave a rewritten answer to
    // the screen instead of repeating it or reading a misleading suffix.
    const revised = !ready.startsWith(this.spoken);
    if (!turn.streaming) this.completed(partial || revised);
    if (revised) return;
    const chunk = ready.slice(this.spoken.length).trim();
    if (!chunk && (turn.streaming || text)) return;
    this.spoken = ready;
    this.nextBatch = Date.now() + BATCH_MS;
    this.sending = true;
    void this.say(chunk || "The agent is done. Its answer is on the screen.").finally(() => {
      this.sending = false;
      this.flush();
    });
  }
}
