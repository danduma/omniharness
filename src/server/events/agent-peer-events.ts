export type AgentPeerRefusalCode =
  | "unknown_token"
  | "caller_not_found"
  | "invalid_request"
  | "target_not_found"
  | "target_is_self"
  | "target_other_project"
  | "target_unavailable";

export type AgentPeerEvent =
  | { kind: "agent_peer.listed"; runId: string; workerId: string; peerCount: number }
  | { kind: "agent_peer.message_sent"; runId: string; workerId: string; targetRunId: string; queuedMessageId: string | null; length: number }
  | { kind: "agent_peer.refused"; runId: string | null; workerId: string | null; targetRunId: string | null; code: AgentPeerRefusalCode; reason: string }
  | { kind: "agent_peer.dismissal_notified"; runId: string; targetRunId: string; queuedMessageId: string }
  | { kind: "agent_peer.dismissal_notice_skipped"; runId: string; targetRunId: string; queuedMessageId: string; reason: string }
  | { kind: "agent_peer.delivery_failed"; runId: string; workerId: string; targetRunId: string; reason: string };
