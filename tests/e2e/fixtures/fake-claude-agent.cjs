// Stands in for claude-agent-acp in browser tests: no model, no account, no cost.
// It answers "Reply <n>", then suggests the text after "suggest:" in the message,
// or "suggestion <n>", in the form and order the real adapter uses.
const sessionId = "fake-claude-session";
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
const suggest = (...texts) => update({
  sessionUpdate: "prompt_suggestions_update",
  suggestions: texts.map((text) => ({ prompt: [{ type: "text", text }] })),
});

// OmniHarness won't start a Claude that can't say which model it is running.
const select = (id, currentValue, values) => ({
  id, name: id, category: id, type: "select", currentValue, options: values.map((value) => ({ value, name: value })),
});
const configOptions = [
  // The real one starts on the model named here, and OmniHarness checks that it did.
  select("model", process.env.ANTHROPIC_MODEL || "claude-opus-5-6", ["claude-opus-5-6", "claude-sonnet-5-6"]),
  select("effort", "high", ["low", "medium", "high"]),
];

let turn = 0;
let offersSuggestions = false;
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop();
  for (const line of lines.filter(Boolean)) handle(JSON.parse(line));
});

function handle({ id, method, params }) {
  if (id === undefined) return;
  if (method === "initialize") {
    offersSuggestions = Boolean(params.clientCapabilities?.session?.promptSuggestions);
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === "session/prompt") {
    const current = ++turn;
    const said = params.prompt.map((block) => block.text ?? "").join("");
    if (offersSuggestions) suggest();
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Reply ${current}` } });
    setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 300);
    // The real one arrives a second or two after the reply has ended.
    if (offersSuggestions) setTimeout(() => suggest(said.match(/suggest: ([^\n<]+)/)?.[1] ?? `suggestion ${current}`), 900);
  } else if (method === "session/set_config_option") {
    const option = configOptions.find((candidate) => candidate.id === params.configId);
    if (option) option.currentValue = params.value;
    send({ id, result: { configOptions } });
  } else {
    send({ id, result: method === "session/new" ? { sessionId, configOptions } : { configOptions } });
  }
}
