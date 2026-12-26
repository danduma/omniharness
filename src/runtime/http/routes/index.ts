import { createOmniHttpRegistry } from "@/runtime/http/registry";
import { handleAuthSessionRequest } from "./auth-session";
import { handleAuthLoginRequest } from "./auth-login";
import { handleAuthLogoutRequest } from "./auth-logout";
import { handleAuthPairRequest } from "./auth-pair";
import { handleAuthPairRedeemRequest } from "./auth-pair-redeem";
import {
  handleBrowserAuthorizationApproveRequest,
  handleBrowserAuthorizationExchangeRequest,
} from "./auth-browser-authorization";
import { handleAuthStreamTicketRequest } from "./auth-stream-ticket";
import { handleSettingsRequest } from "./settings";
import { handleClaudeModelGatewayRequest } from "./claude-model-gateway";
import { handleSubscriptionUsage } from "./subscriptions";
import { handleAccountDetailRequest, handleAccountStatusRequest, handleAccountsRequest } from "./accounts";
import {
  handleAccountAuthOperationRequest,
  handleClaudeAccountConnectRequest,
  handleClaudeAccountLogoutRequest,
  handleClaudeAccountPurgeRequest,
} from "./account-auth";
import { handleAgentsRequest } from "./agents";
import { handleAgentClisRequest } from "./agent-clis";
import { handleVoiceCallRequest, handleVoiceCallsRequest, handleVoiceRequest, handleVoiceTranscriptionRequest } from "./voice";
import { handleAgentsCatalogRequest } from "./agents-catalog";
import { handleAgentAcpRequest, handleAgentDetailRequest, handleAgentElicitationRequest, handleAgentPermissionRequest } from "./agent-detail";
import { handlePrewarmWorkerRequest } from "./prewarm-worker";
import { handleRuntimeBootstrapRequest } from "./runtime-bootstrap";
import { handleHealthRequest } from "./health";
import {
  handleRunnerRekeyRequest,
  handleRunnerRestartRequest,
  handleRunnerSettingsRequest,
} from "./runner-settings";
import { handleNotificationsRequest } from "./notifications";
import { handleAttachmentsRequest } from "./attachments";
import { handleBrowseFilesystemRequest, handleCreateDirectoryRequest, handleProjectFilesRequest, handleProjectImageRequest, handleSaveProjectFileRequest } from "./filesystem";
import { handleCreateSitePreviewRequest, handleSitePreviewRequest } from "./site-preview";
import { handleShareLocalPortRequest } from "./local-ports";
import { handleGitRequest } from "./git";
import { handleMessagesRequest } from "./messages";
import { handleConversationsRequest } from "./conversations";
import {
  handleConversationMessagesRequest,
  handleQueuedConversationMessageRequest,
  handleQueuedConversationMessageInterruptRequest,
  handleQueuedConversationMessageInterruptNextRequest,
} from "./conversation-messages";
import { handleWorkerEntriesRequest } from "./worker-entries";
import { handleConversationTranscriptRequest } from "./conversation-transcript";
import { handleEventsLogRequest } from "./events-log";
import { handleEventsRequest } from "./events";
import { handleRunDeleteRequest, handleRunPatchRequest, handleRunPostRequest } from "./runs";
import { handleGoalRequest } from "./goals";
import { handleExternalSessionsRequest } from "./external-sessions";
import { handleAgentPeersListRequest, handleAgentPeersMessageRequest } from "./agent-peers";
import { handleHandoffCancelRequest, handleHandoffLaunchRequest, handleHandoffRequest, handleRunHandoffsRequest } from "./handoffs";
import { handleRunResumeRequest } from "./run-resume";
import {
  handleTerminalCreateRequest,
  handleTerminalDeleteRequest,
  handleTerminalInputRequest,
  handleTerminalResizeRequest,
  handleTerminalStreamRequest,
} from "./terminals";
import {
  handlePublicChatRequest,
  handlePublicChatStatusRequest,
  handlePublicChatStreamRequest,
  handlePublicApiDiscoveryRequest,
  handlePublicProjectChatMessageRequest,
  handlePublicProjectChatRequest,
  handlePublicProjectChatStopRequest,
  handlePublicProjectChatStreamRequest,
  handlePublicProjectChatsRequest,
  handlePublicProjectsRequest,
} from "./public-chat";

export function createOmniRuntimeHttpRegistry() {
  return createOmniHttpRegistry()
    .route("GET", "/api/healthz", handleHealthRequest, {
      auth: "public",
      responseKind: "json",
    })
    .route("GET", "/api/agent-peers", handleAgentPeersListRequest, { auth: "public", responseKind: "json" })
    .route("POST", "/api/agent-peers/messages", handleAgentPeersMessageRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1", handlePublicApiDiscoveryRequest, { auth: "public", responseKind: "json" })
    .route("POST", "/api/public/v1/chat", handlePublicChatRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1/chat/:id", handlePublicChatStatusRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1/chat/:id/stream", handlePublicChatStreamRequest, { auth: "public", responseKind: "stream" })
    .route("GET", "/api/public/v1/projects", handlePublicProjectsRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1/projects/:projectId/chats", handlePublicProjectChatsRequest, { auth: "public", responseKind: "json" })
    .route("POST", "/api/public/v1/projects/:projectId/chats", handlePublicProjectChatsRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1/projects/:projectId/chats/:chatId", handlePublicProjectChatRequest, { auth: "public", responseKind: "json" })
    .route("PATCH", "/api/public/v1/projects/:projectId/chats/:chatId", handlePublicProjectChatRequest, { auth: "public", responseKind: "json" })
    .route("POST", "/api/public/v1/projects/:projectId/chats/:chatId/stop", handlePublicProjectChatStopRequest, { auth: "public", responseKind: "json" })
    .route("POST", "/api/public/v1/projects/:projectId/chats/:chatId/messages", handlePublicProjectChatMessageRequest, { auth: "public", responseKind: "json" })
    .route("GET", "/api/public/v1/projects/:projectId/chats/:chatId/stream", handlePublicProjectChatStreamRequest, { auth: "public", responseKind: "stream" })
    .route("GET", "/api/runtime/bootstrap", handleRuntimeBootstrapRequest)
    .route("PATCH", "/api/runner", handleRunnerSettingsRequest)
    .route("POST", "/api/runner/rekey", handleRunnerRekeyRequest)
    .route("POST", "/api/runner/restart", handleRunnerRestartRequest)
    .route("GET", "/api/auth/session", handleAuthSessionRequest)
    .route("DELETE", "/api/auth/session", handleAuthSessionRequest)
    .route("POST", "/api/auth/login", handleAuthLoginRequest)
    .route(
      "POST",
      "/api/auth/browser-authorization/approve",
      handleBrowserAuthorizationApproveRequest,
      { auth: "same-origin-session", responseKind: "json" },
    )
    .route(
      "POST",
      "/api/auth/browser-authorization/exchange",
      handleBrowserAuthorizationExchangeRequest,
      { auth: "public", responseKind: "json" },
    )
    .route(
      "OPTIONS",
      "/api/auth/browser-authorization/exchange",
      handleBrowserAuthorizationExchangeRequest,
      { auth: "public", responseKind: "empty" },
    )
    .route("POST", "/api/auth/stream-ticket", handleAuthStreamTicketRequest, {
      auth: "session",
      responseKind: "json",
    })
    .route("POST", "/api/auth/logout", handleAuthLogoutRequest)
    .route("GET", "/api/auth/pair", handleAuthPairRequest)
    .route("POST", "/api/auth/pair", handleAuthPairRequest)
    .route("POST", "/api/auth/pair/redeem", handleAuthPairRedeemRequest)
    .route("GET", "/api/settings", handleSettingsRequest)
    .route("POST", "/api/settings", handleSettingsRequest)
    .route("GET", "/api/integrations/claude-model-gateway", handleClaudeModelGatewayRequest)
    .route("POST", "/api/integrations/claude-model-gateway", handleClaudeModelGatewayRequest)
    .route("OPTIONS", "/api/integrations/claude-model-gateway", handleClaudeModelGatewayRequest)
    .route("GET", "/api/accounts", handleAccountsRequest)
    .route("POST", "/api/accounts", handleAccountsRequest)
    .route("POST", "/api/accounts/subscriptions", handleSubscriptionUsage)
    .route("PATCH", "/api/accounts/:id", handleAccountDetailRequest)
    .route("DELETE", "/api/accounts/:id", handleAccountDetailRequest)
    .route("POST", "/api/accounts/:id/status", handleAccountStatusRequest)
    .route("POST", "/api/accounts/claude/connect", handleClaudeAccountConnectRequest)
    .route("GET", "/api/accounts/:id/auth-operation", handleAccountAuthOperationRequest)
    .route("POST", "/api/accounts/:id/auth-operation", handleAccountAuthOperationRequest)
    .route("POST", "/api/accounts/:id/logout", handleClaudeAccountLogoutRequest)
    .route("POST", "/api/accounts/:id/purge", handleClaudeAccountPurgeRequest)
    .route("GET", "/api/agents", handleAgentsRequest)
    .route("GET", "/api/agents/:name", handleAgentDetailRequest)
    .route("POST", "/api/agents/:name/elicitation", handleAgentElicitationRequest)
    .route("POST", "/api/agents/:name/permission", handleAgentPermissionRequest)
    .route("POST", "/api/agents/:name/acp", handleAgentAcpRequest)
    .route("GET", "/api/agents/catalog", handleAgentsCatalogRequest)
    .route("POST", "/api/agents/prewarm-worker", handlePrewarmWorkerRequest)
    .route("GET", "/api/notifications", handleNotificationsRequest)
    .route("POST", "/api/notifications", handleNotificationsRequest)
    .route("DELETE", "/api/notifications", handleNotificationsRequest)
    .route("GET", "/api/attachments", handleAttachmentsRequest)
    .route("POST", "/api/attachments", handleAttachmentsRequest)
    .route("GET", "/api/fs", handleBrowseFilesystemRequest)
    .route("POST", "/api/fs/directories", handleCreateDirectoryRequest, {
      auth: "same-origin-session",
      responseKind: "json",
    })
    .route("GET", "/api/fs/files", handleProjectFilesRequest)
    .route("PUT", "/api/fs/files", handleSaveProjectFileRequest, {
      auth: "same-origin-session",
      responseKind: "json",
    })
    .route("GET", "/api/fs/files/image", handleProjectImageRequest, {
      auth: "same-origin-session",
    })
    .route("POST", "/api/fs/site-preview", handleCreateSitePreviewRequest, { responseKind: "json" })
    .route("GET", "/api/preview/:token/:path*", handleSitePreviewRequest, { auth: "public" })
    .route("GET", "/api/agent-clis", handleAgentClisRequest, { responseKind: "json" })
    .route("POST", "/api/agent-clis", handleAgentClisRequest, { responseKind: "json" })
    .route("GET", "/api/voice", handleVoiceRequest, { responseKind: "json" })
    .route("POST", "/api/voice", handleVoiceRequest, { responseKind: "json" })
    .route("POST", "/api/voice/transcriptions", handleVoiceTranscriptionRequest, { responseKind: "json" })
    .route("POST", "/api/voice/calls", handleVoiceCallsRequest, { responseKind: "json" })
    .route("GET", "/api/voice/calls/:id", handleVoiceCallRequest, { responseKind: "json" })
    .route("POST", "/api/voice/calls/:id", handleVoiceCallRequest, { responseKind: "json" })
    .route("DELETE", "/api/voice/calls/:id", handleVoiceCallRequest, { responseKind: "json" })
    .route("POST", "/api/local-ports/share", handleShareLocalPortRequest, { responseKind: "json" })
    .route("POST", "/api/git", handleGitRequest)
    .route("GET", "/api/messages", handleMessagesRequest)
    .route("POST", "/api/conversations", handleConversationsRequest)
    .route("POST", "/api/conversations/:id/messages", handleConversationMessagesRequest)
    .route("PATCH", "/api/conversations/:id/queued-messages/:messageId", handleQueuedConversationMessageRequest)
    .route("DELETE", "/api/conversations/:id/queued-messages/:messageId", handleQueuedConversationMessageRequest)
    .route("POST", "/api/conversations/:id/queued-messages/interrupt-next", handleQueuedConversationMessageInterruptNextRequest)
    .route("POST", "/api/conversations/:id/queued-messages/:messageId/interrupt", handleQueuedConversationMessageInterruptRequest)
    .route("GET", "/api/workers/:workerId/entries", handleWorkerEntriesRequest)
    .route("GET", "/api/conversations/:id/transcript", handleConversationTranscriptRequest)
    .route("GET", "/api/events/log", handleEventsLogRequest)
    .route("GET", "/api/events", handleEventsRequest)
    .route("PATCH", "/api/runs/:id", handleRunPatchRequest)
    .route("POST", "/api/runs/:id", handleRunPostRequest)
    .route("DELETE", "/api/runs/:id", handleRunDeleteRequest)
    .route("GET", "/api/runs/:id/goal", handleGoalRequest)
    .route("PUT", "/api/runs/:id/goal", handleGoalRequest)
    .route("POST", "/api/runs/:id/goal/actions", handleGoalRequest)
    .route("POST", "/api/runs/:id/resume", handleRunResumeRequest)
    .route("GET", "/api/runs/:id/handoffs", handleRunHandoffsRequest)
    .route("POST", "/api/runs/:id/handoffs", handleRunHandoffsRequest)
    .route("GET", "/api/handoffs/:id", handleHandoffRequest)
    .route("PATCH", "/api/handoffs/:id", handleHandoffRequest)
    .route("POST", "/api/handoffs/:id/launch", handleHandoffLaunchRequest)
    .route("POST", "/api/handoffs/:id/cancel", handleHandoffCancelRequest)
    .route("GET", "/api/external-sessions", handleExternalSessionsRequest)
    .route("POST", "/api/terminals", handleTerminalCreateRequest)
    .route("GET", "/api/terminals/:id/stream", handleTerminalStreamRequest)
    .route("POST", "/api/terminals/:id/input", handleTerminalInputRequest)
    .route("POST", "/api/terminals/:id/resize", handleTerminalResizeRequest)
    .route("DELETE", "/api/terminals/:id", handleTerminalDeleteRequest);
}

export { handleAuthSessionRequest } from "./auth-session";
export { handleAuthLoginRequest } from "./auth-login";
export { handleAuthLogoutRequest } from "./auth-logout";
export { handleAuthPairRequest } from "./auth-pair";
export { handleAuthPairRedeemRequest } from "./auth-pair-redeem";
export {
  handleBrowserAuthorizationApproveRequest,
  handleBrowserAuthorizationExchangeRequest,
} from "./auth-browser-authorization";
export { handleAuthStreamTicketRequest } from "./auth-stream-ticket";
export { handleSettingsRequest } from "./settings";
export { handleClaudeModelGatewayRequest } from "./claude-model-gateway";
export { handleAccountDetailRequest, handleAccountStatusRequest, handleAccountsRequest } from "./accounts";
export {
  handleAccountAuthOperationRequest,
  handleClaudeAccountConnectRequest,
  handleClaudeAccountLogoutRequest,
  handleClaudeAccountPurgeRequest,
} from "./account-auth";
export { handleAgentsRequest } from "./agents";
export { handleAgentsCatalogRequest } from "./agents-catalog";
export { handleAgentAcpRequest, handleAgentDetailRequest, handleAgentElicitationRequest, handleAgentPermissionRequest } from "./agent-detail";
export { handlePrewarmWorkerRequest } from "./prewarm-worker";
export { handleRuntimeBootstrapRequest } from "./runtime-bootstrap";
export {
  handleRunnerRekeyRequest,
  handleRunnerRestartRequest,
  handleRunnerSettingsRequest,
} from "./runner-settings";
export { handleHealthRequest } from "./health";
export { handleNotificationsRequest } from "./notifications";
export { handleAttachmentsRequest } from "./attachments";
export { handleBrowseFilesystemRequest, handleCreateDirectoryRequest, handleProjectFilesRequest, handleProjectImageRequest, handleSaveProjectFileRequest } from "./filesystem";
export { handleGitRequest } from "./git";
export { handleMessagesRequest } from "./messages";
export { handleConversationsRequest } from "./conversations";
export {
  handleConversationMessagesRequest,
  handleQueuedConversationMessageRequest,
  handleQueuedConversationMessageInterruptRequest,
  handleQueuedConversationMessageInterruptNextRequest,
} from "./conversation-messages";
export { handleWorkerEntriesRequest } from "./worker-entries";
export { handleConversationTranscriptRequest } from "./conversation-transcript";
export { handleEventsLogRequest } from "./events-log";
export { handleEventsRequest } from "./events";
export { handleRunDeleteRequest, handleRunPatchRequest, handleRunPostRequest } from "./runs";
export { handleGoalRequest } from "./goals";
export { handleExternalSessionsRequest } from "./external-sessions";
export { handleHandoffCancelRequest, handleHandoffLaunchRequest, handleHandoffRequest, handleRunHandoffsRequest } from "./handoffs";
export { handleRunResumeRequest } from "./run-resume";
export {
  handleTerminalCreateRequest,
  handleTerminalDeleteRequest,
  handleTerminalInputRequest,
  handleTerminalResizeRequest,
  handleTerminalStreamRequest,
} from "./terminals";
