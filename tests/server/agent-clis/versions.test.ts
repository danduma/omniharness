import { describe, expect, it } from "vitest";
import { isNewerVersion, parseVersion } from "@/server/agent-clis/versions";

describe("CLI versions", () => {
  it.each([
    ["codex-cli 0.180.0", "0.180.0"],
    ["2.1.358 (Claude Code)", "2.1.358"],
    ["agy version 1.6.4\nbuilt today", "1.6.4"],
    ["0.180.0-alpha.3", "0.180.0-alpha.3"],
    ["nonsense", null],
  ])("reads %j", (output, version) => expect(parseVersion(output)).toBe(version));

  it.each([
    ["0.180.0", "0.177.1", true],
    ["0.10.0", "0.9.9", true],
    ["1.0.0", "1.0.0", false],
    ["1.0.0", "1.0.1", false],
    ["1.0.0", "1.0.0-beta.1", true],
    ["1.1.0-beta.1", "1.0.0", false],
    ["1.0.0", null, false],
  ])("offers %s over %s: %s", (latest, installed, newer) => expect(isNewerVersion(latest, installed)).toBe(newer));
});
