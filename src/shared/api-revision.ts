export const RUNNER_PACKAGE_VERSION = "0.1.0";

export const RUNNER_API_REVISION = {
  minimum: 1,
  current: 1,
} as const;

export const RUNNER_CAPABILITIES = [
  "agent_cli_updates",
  "agent_peer_messaging",
  "browser_authorization_pkce",
  "claude_account_auth",
  "cross_origin_stream_tickets",
  "cross_cli_handoff",
  "filesystem_directory_creation",
  "goal_control",
  "local_port_sharing",
  "project_file_image_preview",
  "runner_administration",
  "site_preview",
  "subscription_usage",
  "unified_worker_stream",
  "voice_input",
  "voice_new_conversation",
] as const;

export type RunnerCapabilityId = typeof RUNNER_CAPABILITIES[number];

export type ApiRevisionWindow = {
  minimum: number;
  current: number;
};

export type ApiCompatibilityResult = {
  compatible: boolean;
  reason: "revision_window_mismatch" | null;
  unknownCapabilities: string[];
};

export type ApiContractChangeClassification =
  | "additive-capability"
  | "transport-breaking";

export const ROUTE_CONTRACT_DECLARATION = {
  fixtureSchemaVersion: 1,
  // Bumped by adding the Claude account auth routes (auth-operation, logout,
  // purge, connect) and the project image preview route, then by removing the
  // supervisor routes (supervisor, planning, plans, project memory, run answer,
  // Codex auth status, LLM models). The removals only take away endpoints for
  // features no client offers any more, so the revision window is unchanged
  // rather than locking out paired clients that never call them. Then by
  // recording PUT /api/fs/files (project file save), an additive route. Then by
  // the agent peer messaging routes, which only agent processes call. Then by
  // the site preview routes (create a token, serve a site folder under it).
  // Added read-only subscription usage for authenticated runner clients. Then by
  // the route that shares a localhost web server over Tailscale. Then by the
  // agent CLI routes (versions, updates and sign-in). Then by the voice routes
  // (speech models, transcription and live calls), and the one that tells a
  // call which conversation its first request started.
  fingerprint: "fnv1a32:0afb45ff",
  classification: "additive-capability",
  capability: "voice_new_conversation",
  apiRevision: 1,
} as const;

const KNOWN_CAPABILITIES = new Set<string>(RUNNER_CAPABILITIES);

export function stableRouteContractFingerprint(routes: readonly string[]) {
  let hash = 2_166_136_261;
  for (const character of [...routes].sort().join("\n")) {
    hash ^= character.charCodeAt(0);
    hash = Math.imul(hash, 16_777_619);
  }
  return `fnv1a32:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function assessApiCompatibility(remote: {
  apiRevision: ApiRevisionWindow;
  capabilities: readonly string[];
}): ApiCompatibilityResult {
  const windowsOverlap = (
    remote.apiRevision.minimum <= RUNNER_API_REVISION.current
    && RUNNER_API_REVISION.minimum <= remote.apiRevision.current
  );
  return {
    compatible: windowsOverlap,
    reason: windowsOverlap ? null : "revision_window_mismatch",
    unknownCapabilities: remote.capabilities.filter(
      (capability) => !KNOWN_CAPABILITIES.has(capability),
    ),
  };
}

export function validateApiContractChange(change: {
  classification: ApiContractChangeClassification;
  capability?: string;
  previousRevision: number;
  nextRevision: number;
}): { valid: boolean; reason: string | null } {
  if (change.classification === "additive-capability") {
    if (!change.capability || !KNOWN_CAPABILITIES.has(change.capability)) {
      return {
        valid: false,
        reason: "Additive changes must name a declared capability.",
      };
    }
    if (change.nextRevision !== change.previousRevision) {
      return {
        valid: false,
        reason: "Additive changes must not bump the transport revision.",
      };
    }
    return { valid: true, reason: null };
  }

  if (change.nextRevision <= change.previousRevision) {
    return {
      valid: false,
      reason: "Transport-breaking changes must bump the revision.",
    };
  }
  return { valid: true, reason: null };
}
