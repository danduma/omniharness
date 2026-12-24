import { asVoiceError, VoiceError } from "./failure";
import { openCodexClient, type OpenCodexClient } from "./codex-client";

// The service behind the microphone button in the Codex app. It isn't a
// documented API, so any answer that isn't a transcript is reported as such.
const TRANSCRIBE_URL = "https://chatgpt.com/backend-api/transcribe";
const TIMEOUT_MS = 120_000;

function accountId(token: string): string | null {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const id = (claims["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined)?.chatgpt_account_id;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

export class ChatGptTranscriber {
  constructor(
    private readonly openClient: OpenCodexClient = openCodexClient,
    private readonly request: typeof fetch = fetch,
  ) {}

  async isSignedIn(): Promise<boolean> {
    const client = await this.openClient();
    try {
      const status = await client.request("getAuthStatus", { includeToken: false, refreshToken: false });
      return status.authMethod === "chatgpt";
    } finally {
      client.close();
    }
  }

  async transcribe(recording: Uint8Array<ArrayBuffer>): Promise<string> {
    let response = await this.send(recording, false);
    if (response.status === 401) response = await this.send(recording, true);
    if (response.status === 401 || response.status === 403) throw new VoiceError("signed_out", `ChatGPT answered ${response.status}.`);
    if (response.status === 429) throw new VoiceError("limit", "ChatGPT's transcription limit was reached.");
    if (!response.ok) throw new VoiceError("failed", `ChatGPT answered ${response.status}.`);
    const body = await response.json().catch(() => null) as { text?: unknown } | null;
    if (typeof body?.text !== "string") throw new VoiceError("failed", "ChatGPT's answer had no transcript.");
    return body.text.trim();
  }

  private async send(recording: Uint8Array<ArrayBuffer>, refreshToken: boolean) {
    const token = await this.token(refreshToken);
    const account = accountId(token);
    const form = new FormData();
    form.append("file", new Blob([recording], { type: "audio/wav" }), "recording.wav");
    try {
      return await this.request(TRANSCRIBE_URL, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, ...(account ? { "chatgpt-account-id": account } : {}) },
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw asVoiceError(error, "network");
    }
  }

  /** Codex hands over its own current token, so its login file is never read. */
  private async token(refreshToken: boolean): Promise<string> {
    const client = await this.openClient();
    try {
      const status = await client.request("getAuthStatus", { includeToken: true, refreshToken });
      if (status.authMethod !== "chatgpt" || typeof status.authToken !== "string") {
        throw new VoiceError("signed_out", "Codex isn't signed in with ChatGPT.");
      }
      return status.authToken;
    } finally {
      client.close();
    }
  }
}
