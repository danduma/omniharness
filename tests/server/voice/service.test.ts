import { describe, expect, it, vi } from "vitest";
import { ChatGptTranscriber } from "@/server/voice/chatgpt";
import { VoiceService } from "@/server/voice/service";

function setup() {
  const chatgpt = new ChatGptTranscriber();
  const check = vi.spyOn(chatgpt, "isSignedIn").mockResolvedValue(true);
  const service = new VoiceService({ chatgpt, readEngine: async () => "chatgpt" });
  return { service, check };
}

describe("dictation sign-in", () => {
  it("rechecks a signed-out result on the same server before blocking dictation", async () => {
    const { service, check } = setup();
    check.mockResolvedValueOnce(false);
    await service.snapshot();
    const [mic, settings] = await Promise.all([service.snapshot(), service.snapshot()]);
    expect(mic).toMatchObject({ chatgptSignedIn: true, ready: true });
    expect(settings).toEqual(mic);
    await service.snapshot();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("still blocks dictation when Codex confirms sign-out", async () => {
    const { service, check } = setup();
    check.mockResolvedValue(false);
    await service.snapshot();
    expect(await service.snapshot()).toMatchObject({ chatgptSignedIn: false, ready: false });
  });

  it("keeps sign-in unknown when the Codex check fails", async () => {
    const { service, check } = setup();
    check.mockRejectedValueOnce(new Error("Codex stopped"));
    await service.snapshot();
    expect(await service.snapshot()).toMatchObject({ chatgptSignedIn: null, ready: true });
  });
});
