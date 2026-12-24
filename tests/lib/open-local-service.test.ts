import { describe, expect, it } from "vitest";
import { isRunnerOnThisMachine, parseLocalServiceUrl } from "@/lib/use-open-local-service";

describe("localhost links", () => {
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
});
