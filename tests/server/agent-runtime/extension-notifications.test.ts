import { describe, expect, it, vi } from "vitest";
import { RuntimeClient } from "@/server/agent-runtime/acp/runtime-client";

describe("ACP extension notifications", () => {
  it("ignores one it does not know instead of rejecting it", async () => {
    const client = new RuntimeClient(() => undefined, () => undefined);
    await expect(client.extNotification("quota/status_update", { pools: [] })).resolves.toBeUndefined();
    await expect(client.extMethod("quota/unknown_request", {})).rejects.toMatchObject({ code: -32601 });
  });

  it("still delivers one that has a handler", async () => {
    const notify = vi.fn();
    const client = new RuntimeClient(
      () => undefined,
      () => undefined,
      null,
      new Map(),
      new Map([["example/notify", { notify }]]),
    );
    await client.extNotification("example/notify", { value: 1 });
    expect(notify).toHaveBeenCalledWith({ value: 1 });
  });
});
