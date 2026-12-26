import { afterEach, describe, expect, it, vi } from "vitest";
import { isRunnerOnThisMachine, parseLocalServiceUrl, failureMessage } from "@/lib/use-open-local-service";
import { askLocalhostForRunner } from "@/runtime-api/local-runner";

describe("localhost links", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("recognises web servers on the runner's localhost and keeps the rest of the address", () => {
    expect(parseLocalServiceUrl("http://localhost:5173/a/b.html?x=1#top")).toEqual({ port: 5173, suffix: "/a/b.html?x=1#top" });
    expect(parseLocalServiceUrl("http://127.0.0.1:8000")).toEqual({ port: 8000, suffix: "/" });
    expect(parseLocalServiceUrl("http://0.0.0.0:8000/")).toEqual({ port: 8000, suffix: "/" });
    expect(parseLocalServiceUrl("http://[::1]:3000/")).toEqual({ port: 3000, suffix: "/" });
    expect(parseLocalServiceUrl("http://localhost")).toEqual({ port: 80, suffix: "/" });
  });

  it("leaves every other link alone", () => {
    for (const href of ["https://example.com", "http://localhost.example.com:3000", "/local/path", "mailto:a@b.c", "http://localhost:99999"]) {
      expect(parseLocalServiceUrl(href)).toBeNull();
    }
  });

  it("only treats the runner as local when it was reached through localhost", () => {
    expect(isRunnerOnThisMachine("http://localhost:3050")).toBe(true);
    expect(isRunnerOnThisMachine("http://127.0.0.1:3050")).toBe(true);
    expect(isRunnerOnThisMachine("https://studio.example.ts.net")).toBe(false);
  });

  it("recognises a runner on this machine that was opened through another address", async () => {
    const answer = (body: unknown) => {
      const ask = vi.fn(async (_url: string) => Response.json(body));
      vi.stubGlobal("fetch", ask);
      return ask;
    };

    const ask = answer({ ok: true, isRunner: true });
    await expect(askLocalhostForRunner("mine", 3099)).resolves.toBe(true);
    expect(ask.mock.calls[0]?.[0]).toBe("http://localhost:3099/api/healthz?runner=mine");
    // This machine runs a different runner, one too old to say, or none.
    answer({ ok: true, isRunner: false });
    await expect(askLocalhostForRunner("mine", 3050)).resolves.toBe(false);
    answer({ ok: true });
    await expect(askLocalhostForRunner("mine", 3050)).resolves.toBe(false);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(askLocalhostForRunner("mine", 3050)).resolves.toBe(false);
  });
});

describe("localhost link failures", () => {
  it("names the computer that answered, not just localhost", () => {
    expect(failureMessage({ code: "local_port.not_listening" }, 3066, "MiniMax"))
      .toBe("MiniMax has nothing running on port 3066. Ask the agent to start it again.");
  });
});
