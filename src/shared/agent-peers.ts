/** Name agents see the peer-messaging MCP server under (`mcp__omni-peers__*` in Claude). */
export const AGENT_PEERS_MCP_SERVER_NAME = "omni-peers";
/** Per-process secret the runtime adds to the MCP server's environment. */
export const AGENT_PEERS_TOKEN_ENV = "OMNIHARNESS_PEER_TOKEN";
/** Runner origin the MCP server calls back into. */
export const AGENT_PEERS_URL_ENV = "OMNIHARNESS_PEER_URL";
/** Upper bound on one peer message body, in characters. */
export const AGENT_PEER_MESSAGE_MAX_LENGTH = 100_000;
