import { describe, expect, it, vi } from "vitest";
import { ChatGptTranscriber } from "@/server/voice/chatgpt";

const token = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url")}.y`;
const audio = new Uint8Array([1, 2, 3]);

function setup(responses: Response[], authMethod: string | null = "chatgpt") {
  const request = vi.fn(async (_params: unknown) => ({ authMethod, authToken: authMethod === "chatgpt" ? token : "sk-secret" }));
  const close = vi.fn();
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => responses.shift()!);
  const openClient = async () => ({ request: (_method: string, params: unknown) => request(params), onNotification: () => {}, onExit: () => {}, close });
  return { transcriber: new ChatGptTranscriber(openClient, fetchMock as unknown as typeof fetch), request, close, fetchMock };
}

describe("ChatGptTranscriber", () => {
  it("sends the recording with the Codex sign-in", async () => {
    const { transcriber, fetchMock, close } = setup([Response.json({ text: " Hello. " })]);
    expect(await transcriber.transcribe(audio)).toBe("Hello.");
    expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ authorization: `Bearer ${token}`, "chatgpt-account-id": "acct" });
    expect(close).toHaveBeenCalled();
  });

  it("gets a fresh token once when the old one has expired", async () => {
    const { transcriber, request } = setup([new Response(null, { status: 401 }), Response.json({ text: "Hi" })]);
    expect(await transcriber.transcribe(audio)).toBe("Hi");
    expect(request.mock.calls.map(([params]) => (params as { refreshToken: boolean }).refreshToken)).toEqual([false, true]);
  });

  it("never sends an API key to ChatGPT", async () => {
    const { transcriber, fetchMock } = setup([], "apikey");
    await expect(transcriber.transcribe(audio)).rejects.toMatchObject({ failure: "signed_out" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [() => [new Response(null, { status: 401 }), new Response(null, { status: 401 })], "signed_out"],
    [() => [new Response(null, { status: 429 })], "limit"],
    [() => [new Response("<html>")], "failed"],
  ])("explains a refusal", async (responses, failure) => {
    await expect(setup(responses()).transcriber.transcribe(audio)).rejects.toMatchObject({ failure });
  });
});
