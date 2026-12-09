import { describe, expect, it } from "vitest";
import { buildAgentOutputActivity, type AgentOutputEntry } from "@/lib/agent-output";
import { formatPeerMessageEnvelope, parsePeerMessageEnvelope } from "@/lib/agent-communication";

const timestamp = "2026-10-15T17:00:00.000Z";
const send = (rawInput: unknown, status = "completed"): AgentOutputEntry => ({
  id: "send", type: "tool_call", text: "SendMessage", toolCallId: "send-tool", timestamp, status,
  raw: { _meta: { claudeCode: { toolName: "SendMessage" } }, rawInput },
});

describe("agent communication in the transcript", () => {
  it("shows the destination and full message rather than JSON", () => {
    const [activity] = buildAgentOutputActivity({ outputEntries: [send({ to: "Research", message: "Check this.\nThen reply." })] });
    expect(activity).toMatchObject({ kind: "tool", communication: { peer: "Research", text: "Check this.\nThen reply." } });
  });
  it("keeps communication outside collapsed tool groups", () => {
    const ordinary: AgentOutputEntry = { id: "read", type: "tool_call", text: "Read", timestamp };
    expect(buildAgentOutputActivity({ outputEntries: [ordinary, send({ recipient: "Reviewer", content: "Please review", type: "message" }), { ...ordinary, id: "read2" }] }).map(a => a.kind)).toEqual(["tool", "tool", "tool"]);
  });
  it("retains the message and failure status when a result has no input", () => {
    const [activity] = buildAgentOutputActivity({ outputEntries: [send({ to: "Research", message: "Check this" }, "pending"), {
      id: "result", type: "tool_call_update", toolCallId: "send-tool", timestamp, status: "failed", text: "Unknown recipient",
      raw: { rawOutput: "Unknown recipient" },
    }] });
    expect(activity).toMatchObject({ status: "failed", communication: { peer: "Research", text: "Check this" } });
  });
  it("renders protocol deliveries with their actual sender and recipient", () => {
    const [activity] = buildAgentOutputActivity({ outputEntries: [{
      id: "incoming", type: "session_message", timestamp, text: "Here is the result",
      raw: { sessionUpdate: "session_message", messageId: "message-1", senderSessionId: "Research", recipientSessionId: "Coding" },
    }] });
    expect(activity).toMatchObject({ kind: "agent_communication", peer: "Research", text: "Here is the result", recipientSessionId: "Coding" });
  });
  it("recognizes legacy teammate envelopes without exposing their XML", () => {
    const [activity] = buildAgentOutputActivity({ outputEntries: [{ id: "incoming", type: "user_message_chunk", timestamp,
      text: '<teammate-message teammate_id="Reviewer" summary="Review complete">Looks good.\nShip it.</teammate-message>' }] });
    expect(activity).toMatchObject({ kind: "agent_communication", peer: "Reviewer", text: "Looks good.\nShip it." });
  });
  it("does not mistake a quoted message or unrelated tool for communication", () => {
    expect(buildAgentOutputActivity({ outputEntries: [{ id: "normal", type: "user_message_chunk", timestamp, text: 'Example: <teammate-message teammate_id="Reviewer">Hello</teammate-message>' }] })).toEqual([]);
    expect(buildAgentOutputActivity({ outputEntries: [send({ command: 'echo SendMessage' })] })[0]).toHaveProperty("communication", undefined);
  });
  it("shows OmniHarness peer sends from Claude and Codex as communication", () => {
    const [claude] = buildAgentOutputActivity({ outputEntries: [{
      id: "claude-send", type: "tool_call", text: "send_message", toolCallId: "c1", timestamp, status: "completed",
      raw: { _meta: { claudeCode: { toolName: "mcp__omni-peers__send_message" } }, rawInput: { to: "run-b", message: "Run the tests" } },
    }] });
    expect(claude).toMatchObject({ kind: "tool", communication: { peer: "run-b", text: "Run the tests" } });
    const [codex] = buildAgentOutputActivity({ outputEntries: [{
      id: "codex-send", type: "tool_call", text: "Tool: omni-peers/send_message", toolCallId: "c2", timestamp, status: "completed",
      raw: { title: "Tool: omni-peers/send_message", rawInput: { server: "omni-peers", tool: "send_message", arguments: { to: "run-a", message: "Done" } } },
    }] });
    expect(codex).toMatchObject({ kind: "tool", communication: { peer: "run-a", text: "Done" } });
  });
  it("renders a delivered peer message as communication, not as the user's words", () => {
    const text = formatPeerMessageEnvelope({ fromConversation: "run-a", fromAgent: "codex", fromTitle: "Fix \"login\" <bug>", body: "All green." });
    expect(parsePeerMessageEnvelope(text)).toEqual({ fromConversation: "run-a", fromAgent: "codex", fromTitle: "Fix \"login\" <bug>", body: "All green." });
    const [activity] = buildAgentOutputActivity({ outputEntries: [{ id: "peer", type: "user_input" as AgentOutputEntry["type"], timestamp, text }] });
    expect(activity).toMatchObject({ kind: "agent_communication", peer: "Fix \"login\" <bug>", text: "All green.", senderSessionId: "run-a" });
    expect(parsePeerMessageEnvelope(`Quoted: ${text}`)).toBeUndefined();
  });
});
