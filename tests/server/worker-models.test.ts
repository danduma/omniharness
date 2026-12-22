import { describe, expect, it, vi } from "vitest";
import { buildWorkerModelCatalog, mergeClaudeGatewayModelsIntoCatalog, WorkerModelCatalogManager } from "@/server/worker-models";
import type { WorkerModelCatalog } from "@/server/worker-models";
import { getEventCursor, getNamedEventsSince } from "@/server/events/named-events";

describe("worker model catalog", () => {
  it("retries without --refresh on OpenCode versions that reject the flag", async () => {
    const cursor = getEventCursor();
    const runCommand = vi.fn(async (command: string, args: string[]) => {
      if (command !== "opencode") return "";
      if (args.includes("--refresh")) {
        throw new Error("Unrecognized flag: --refresh in command opencode models");
      }
      return "refuseless/glm-5.3-abliterated\nopenrouter/~anthropic/claude-fable-latest\nopenrouter/openai/gpt-6.2-sol\n";
    });
    const catalog = await buildWorkerModelCatalog({ runCommand });
    expect(runCommand).toHaveBeenCalledWith("opencode", ["models"]);
    expect(catalog.opencode.map((model) => model.value)).toEqual(expect.arrayContaining([
      "refuseless/glm-5.3-abliterated",
      "openrouter/~anthropic/claude-fable-latest",
      "openrouter/openai/gpt-6.2-sol",
    ]));
    const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
    expect(events).toContainEqual({ kind: "worker.models_refresh_unsupported", workerType: "opencode" });
    expect(events).toContainEqual({ kind: "worker.models_discovered", workerType: "opencode", count: 3 });
  });

  it("preserves complete OpenRouter ids and ignores diagnostics in model output", async () => {
    const catalog = await buildWorkerModelCatalog({
      runCommand: async (command) => command === "opencode" ? [
        "INFO loaded config /Users/test/.config/opencode/opencode.jsonc",
        "\u001b[32mopenrouter/~deepseek/deepseek-flash-latest:tee\u001b[0m",
        "openrouter/anthropic/claude-opus-5.5",
        "openrouter/anthropic/claude-opus-5.5",
      ].join("\n") : "",
    });
    const discovered = catalog.opencode.map((model) => model.value);
    expect(discovered).toContain("openrouter/~deepseek/deepseek-flash-latest:tee");
    expect(discovered).toContain("openrouter/anthropic/claude-opus-5.5");
    expect(discovered).not.toContain("openrouter/anthropic");
    expect(discovered).not.toContain("Users/test");
    expect(discovered.filter((value) => value === "openrouter/anthropic/claude-opus-5.5")).toHaveLength(1);
  });

  it("reports failed OpenCode discovery while preserving cached models without retrying unrelated errors", async () => {
    const cursor = getEventCursor();
    const runCommand = vi.fn(async (command: string) => {
      if (command === "opencode") throw new Error("Authentication failed");
      return "";
    });
    const manager = new WorkerModelCatalogManager({
      runCommand,
      loadCachedCatalog: async () => ({ opencode: [{ value: "custom/existing", label: "Existing" }] }),
    });
    const catalog = await manager.refreshCatalog();
    expect(catalog.opencode).toContainEqual({ value: "custom/existing", label: "Existing" });
    expect(runCommand).not.toHaveBeenCalledWith("opencode", ["models"]);
    const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
    expect(events).toContainEqual(expect.objectContaining({ kind: "worker.models_discovery_failed", workerType: "opencode" }));
    expect(events).toContainEqual(expect.objectContaining({ kind: "error.surfaced", code: "worker.models.discovery_failed", workerType: "opencode" }));
  });

  it("adds encoded gateway models after native Claude models without duplicates", async () => {
    const catalog = await buildWorkerModelCatalog({ runCommand: async () => "" });
    const merged = mergeClaudeGatewayModelsIntoCatalog(catalog, {
      custom: [
        { id: "gpt-5.6-sol", label: "GPT-5.6 SOL" },
        { id: "team/custom", label: "Team Custom" },
      ],
      discovered: [
        { id: "gpt-5.6-sol", label: "Duplicate" },
        { id: "new/model" },
      ],
    });
    expect(merged.claude.slice(0, catalog.claude.length)).toEqual(catalog.claude);
    expect(merged.claude.slice(catalog.claude.length)).toEqual([
      { value: "cliproxyapi:gpt-5.6-sol", label: "GPT-5.6 SOL", source: "gateway" },
      { value: "cliproxyapi:team/custom", label: "Team Custom", source: "gateway" },
      { value: "cliproxyapi:new/model", label: "new/model", source: "gateway" },
    ]);
    expect(catalog.claude.some((model) => model.value.startsWith("cliproxyapi:"))).toBe(false);
  });

  it("keeps hardcoded models and adds newly discovered Codex and OpenCode models", async () => {
    const catalog = await buildWorkerModelCatalog({
      runCommand: async (command, args) => {
        if (command === "codex" && args.join(" ") === "debug models") {
          return JSON.stringify({
            models: [
              { slug: "gpt-5.4", display_name: "GPT-5.4" },
              { slug: "gpt-5.5", display_name: "GPT-5.5" },
            ],
          });
        }

        if (command === "opencode" && args.join(" ") === "models --refresh") {
          return [
            "openai/gpt-5.4",
            "openai/gpt-5.5",
            "anthropic/claude-sonnet-4",
          ].join("\n");
        }

        return "";
      },
    });

    expect(catalog.codex.map((model) => model.value)).toEqual(expect.arrayContaining([
      "gpt-6.2-sol",
      "gpt-5.4",
      "gpt-5.5",
    ]));
    // Retired from the Codex catalog; discovery did not report it either.
    expect(catalog.codex.map((model) => model.value)).not.toContain("gpt-5.4-mini");
    expect(catalog.opencode.map((model) => model.value)).toEqual(expect.arrayContaining([
      "openai/gpt-5.4",
      "openai/gpt-5.4-mini",
      "openai/gpt-5.5",
      "anthropic/claude-sonnet-4",
    ]));
    expect(catalog.gemini).toEqual([]);
  });

  it("lists only the signed-in account's reported Antigravity models", async () => {
    const catalog = await buildWorkerModelCatalog({
      runCommand: async (command, args) => {
        if (command === "agy" && args.join(" ") === "models") {
          return "gemini-3.1-pro\ngemini-4-neon-xhigh\n";
        }
        throw new Error(`unexpected ${command}`);
      },
    });

    expect(catalog.antigravity.map((model) => model.value)).toEqual([
      "gemini-3.1-pro",
      "gemini-4-neon",
    ]);
  });

  it("groups the CLI variants and preserves effort metadata in snapshots", async () => {
    const manager = new WorkerModelCatalogManager({
      runCommand: async command => command === "agy" ? [
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-pro-orchestrator-neon",
        "gemini-pro-orchestrator-argon",
      ].join("\n") : "",
    });
    await manager.refreshCatalog();
    expect((await manager.getCatalogSnapshot()).catalog.antigravity).toEqual([
      { value: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["xhigh", "low"] },
      { value: "gemini-pro-orchestrator-neon", label: "gemini-pro-orchestrator-neon", efforts: [] },
      { value: "gemini-pro-orchestrator-argon", label: "gemini-pro-orchestrator-argon", efforts: [] },
    ]);
  });

  it("does not offer persisted Antigravity models before CLI discovery confirms them", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({ antigravity: [{ value: "gemini-4-neon-xhigh", label: "Cached model" }] }),
      runCommand: async () => "",
    });

    expect((await manager.getCatalogSnapshot()).catalog.antigravity).toEqual([]);
  });

  it.each(["failure", "empty"])("clears previously discovered Antigravity models after a %s result", async (result) => {
    const cursor = getEventCursor();
    let output = "gemini-4-neon-high";
    const saveCachedCatalog = vi.fn();
    const manager = new WorkerModelCatalogManager({
      saveCachedCatalog,
      runCommand: async (command) => {
        if (command !== "agy") return "";
        if (!output && result === "failure") throw new Error("Please sign in to view available models.");
        return output;
      },
    });
    expect((await manager.refreshCatalog()).antigravity.map((model) => model.value)).toEqual(["gemini-4-neon"]);
    expect((await manager.getCatalogSnapshot()).catalog.antigravity).toHaveLength(1);

    output = "";
    expect((await manager.refreshCatalog()).antigravity).toEqual([]);
    expect((await manager.getCatalogSnapshot()).catalog.antigravity).toEqual([]);
    expect(saveCachedCatalog).toHaveBeenLastCalledWith(expect.objectContaining({ antigravity: [] }));
    const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
    expect(events).toContainEqual({ kind: "worker.models_discovery_failed", workerType: "antigravity" });
    expect(events).toContainEqual(expect.objectContaining({ kind: "error.surfaced", code: "worker.models.discovery_failed", workerType: "antigravity" }));
  });

  it("orders Codex models by capability priority with GPT-5.6 Sol first", async () => {
    const catalog = await buildWorkerModelCatalog({
      runCommand: async (command, args) => {
        if (command === "codex" && args.join(" ") === "debug models") {
          return JSON.stringify({
            models: [
              { slug: "gpt-5.5", display_name: "GPT-5.5", priority: 7, visibility: "list" },
              { slug: "codex-auto-review", display_name: "Codex Auto Review", priority: 0, visibility: "hide" },
              { slug: "gpt-5.6-luna", display_name: "GPT-5.6-Luna", priority: 3, visibility: "list" },
              { slug: "gpt-5.6-sol", display_name: "GPT-5.6-Sol", priority: 1, visibility: "list" },
              { slug: "gpt-5.6-terra", display_name: "GPT-5.6-Terra", priority: 2, visibility: "list" },
            ],
          });
        }
        return "";
      },
    });

    expect(catalog.codex.slice(0, 4)).toEqual([
      { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
      { value: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
      { value: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
      { value: "gpt-5.5", label: "GPT-5.5" },
    ]);
    expect(catalog.codex.some((model) => model.value === "codex-auto-review")).toBe(false);
  });

  it("lists GPT-6.3 Astra first in the Codex fallback when discovery is unavailable", async () => {
    const catalog = await buildWorkerModelCatalog({ runCommand: async () => "" });

    expect(catalog.codex.slice(0, 8)).toEqual([
      { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
      { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
      { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
      { value: "gpt-6-sol", label: "GPT-6 Sol" },
      { value: "gpt-6-luna", label: "GPT-6 Luna" },
      { value: "gpt-6-astra", label: "GPT-6 Astra" },
    ]);
    expect(catalog.codex.some((model) => model.value.startsWith("claude-") || model.value.startsWith("anthropic/"))).toBe(false);
  });

  it("drops incompatible Claude models from a cached Codex catalog", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        codex: [
          { value: "claude-sonnet-5", label: "Sonnet 5" },
          { value: "anthropic/claude-sonnet-4", label: "Sonnet 4" },
          { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
        ],
      }),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.codex).toContainEqual({ value: "gpt-5.6-sol", label: "GPT-5.6 Sol" });
    expect(snapshot.catalog.codex.some((model) => model.value.startsWith("claude-") || model.value.startsWith("anthropic/"))).toBe(false);
  });

  it("keeps GPT-6 Astra available when discovery is unavailable", async () => {
    const catalog = await buildWorkerModelCatalog({ runCommand: async () => "" });

    expect(catalog.codex).toContainEqual({ value: "gpt-6-astra", label: "GPT-6 Astra" });
  });

  it("falls back to the built-in Claude list when the adapter cannot be asked", async () => {
    const catalog = await buildWorkerModelCatalog({
      runCommand: async () => "",
    });

    expect(catalog.claude).toEqual([
      { value: "claude-opus-5-6", label: "Opus 5.6" },
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-fable-5-2", label: "Fable 5.2" },
      { value: "claude-fable-5-1", label: "Fable 5.1" },
      { value: "claude-fable-5", label: "Fable 5" },
      { value: "claude-opus-5", label: "Opus 5" },
      { value: "claude-sonnet-5-6", label: "Sonnet 5.6" },
      { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { value: "claude-sonnet-5", label: "Sonnet 5" },
      { value: "claude-haiku-5-5", label: "Haiku 5.5" },
    ]);
  });

  it("replaces the Claude list with what the adapter reports for the account", async () => {
    const cursor = getEventCursor();
    const saved: WorkerModelCatalog[] = [];
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        claude: [{ value: "claude-sonnet-4", label: "Sonnet 4" }],
      }),
      saveCachedCatalog: async (catalog) => { saved.push(catalog); },
      runCommand: async () => "",
      discoverClaudeModels: async (candidates) => [
        ...(candidates.includes("claude-fable-5-1") ? [] : [{ value: "unexpected", label: "candidates missing" }]),
        { value: "claude-opus-5-5", label: "Opus 5.5" },
        { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
        { value: "claude-opus-4-8", label: "Opus 4.8" },
      ],
    });

    const catalog = await manager.refreshCatalog();

    expect(catalog.claude).toEqual([
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
      { value: "claude-opus-4-8", label: "Opus 4.8" },
    ]);
    expect(saved.at(-1)?.claude).toEqual(catalog.claude);
    const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
    expect(events).toContainEqual({ kind: "worker.models_discovered", workerType: "claude", count: 3 });
  });

  it("keeps the last reported Claude list, plus the built-in one, when the adapter cannot be asked", async () => {
    const cursor = getEventCursor();
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        claude: [
          { value: "claude-opus-5-5", label: "Opus 5.5" },
          { value: "claude-opus-4-8", label: "Opus 4.8" },
        ],
      }),
      runCommand: async () => "",
      discoverClaudeModels: async () => { throw new Error("adapter missing"); },
    });

    const snapshot = await manager.getCatalogSnapshot();
    expect(snapshot.catalog.claude.map((model) => model.value)).toEqual(["claude-opus-5-5", "claude-opus-4-8"]);

    const catalog = await manager.refreshCatalog();
    // The built-in list joins the cache so models added since are not lost.
    expect(catalog.claude.map((model) => model.value)).toEqual([
      "claude-opus-5-6",
      "claude-opus-5-5",
      "claude-fable-5-2",
      "claude-fable-5-1",
      "claude-fable-5",
      "claude-opus-5",
      "claude-sonnet-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5",
      "claude-haiku-5-5",
      "claude-opus-4-8",
    ]);
    const events = getNamedEventsSince(cursor).events.map((entry) => entry.event);
    expect(events).toContainEqual({ kind: "worker.models_discovery_failed", workerType: "claude" });
  });

  it("drops the Claude vendor prefix from cached labels", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        claude: [{ value: "claude-opus-4-9", label: "Claude Opus 4.9" }],
      }),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.claude).toEqual(expect.arrayContaining([
      { value: "claude-opus-4-9", label: "Opus 4.9" },
    ]));
  });

  // The cache is arbitrary JSON out of the settings table, so a stored entry may
  // carry no label at all and the manager has to derive one from the id.
  const unlabelledCache = (values: string[]) => async () => ({
    claude: values.map((value) => ({ value })),
  } as unknown as Partial<WorkerModelCatalog>);

  it("rejoins hyphenated version segments when deriving a label", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: unlabelledCache([
        "claude-fable-5-2",
        "claude-opus-4-9",
        "claude-opus-6",
        "claude-haiku-4-9-20260101",
      ]),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.claude).toEqual(expect.arrayContaining([
      { value: "claude-fable-5-2", label: "Fable 5.2" },
      { value: "claude-opus-4-9", label: "Opus 4.9" },
      { value: "claude-opus-6", label: "Opus 6" },
      // The snapshot date is not a version component, so it stays a separate word.
      { value: "claude-haiku-4-9-20260101", label: "Haiku 4.9 20260101" },
    ]));
  });

  it("leaves a four-digit year out of the version join", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        opencode: [{ value: "google/deep-research-preview-04-2026" }],
      } as unknown as Partial<WorkerModelCatalog>),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.opencode).toEqual(expect.arrayContaining([
      { value: "google/deep-research-preview-04-2026", label: "Deep Research Preview 04 2026" },
    ]));
  });

  it("keeps the vendor prefix when no word follows it", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: unlabelledCache(["claude-3"]),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.claude).toEqual(expect.arrayContaining([
      { value: "claude-3", label: "Claude 3" },
    ]));
  });

  it("returns the cached catalog immediately while refreshing models in the background", async () => {
    let resolveCodexModels: (output: string) => void = () => {};
    let resolveOpenCodeModels: (output: string) => void = () => {};
    const codexModels = new Promise<string>((resolve) => {
      resolveCodexModels = resolve;
    });
    const openCodeModels = new Promise<string>((resolve) => {
      resolveOpenCodeModels = resolve;
    });
    const saveCachedCatalog = vi.fn();
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        codex: [
          { value: "gpt-6.3-preview", label: "GPT-6.3 Preview" },
        ],
        opencode: [
          { value: "openai/gpt-5.5", label: "GPT-5.5" },
        ],
      }),
      saveCachedCatalog,
      runCommand: async (command, args) => {
        if (command === "codex" && args.join(" ") === "debug models") {
          return codexModels;
        }

        if (command === "opencode" && args.join(" ") === "models --refresh") {
          return openCodeModels;
        }

        return "";
      },
    });

    const snapshot = await manager.getCatalogSnapshot({ refreshOnFirstLoad: true });

    expect(snapshot.refreshing).toBe(true);
    expect(snapshot.catalog.codex).toEqual(expect.arrayContaining([
      { value: "gpt-6.3-preview", label: "GPT-6.3 Preview" },
    ]));
    expect(snapshot.catalog.opencode).toEqual(expect.arrayContaining([
      { value: "openai/gpt-5.5", label: "GPT-5.5" },
    ]));
    expect(saveCachedCatalog).not.toHaveBeenCalled();

    resolveCodexModels(JSON.stringify({
      models: [
        { slug: "gpt-5.6", display_name: "GPT-5.6" },
      ],
    }));
    resolveOpenCodeModels("openai/gpt-5.6");

    const refreshedCatalog = await manager.refreshCatalog();

    expect(refreshedCatalog.codex).toEqual(expect.arrayContaining([
      { value: "gpt-5.6", label: "GPT-5.6" },
    ]));
    expect(saveCachedCatalog).toHaveBeenCalledWith(refreshedCatalog);
  });

  it("filters deprecated Gemini models from cached catalogs", async () => {
    const manager = new WorkerModelCatalogManager({
      loadCachedCatalog: async () => ({
        gemini: [
          { value: "gemini-3.5-flash", label: "Gemini 3.1 Pro Preview" },
          { value: "gemini-3.5-flash", label: "Gemini 3.5 Flash" },
        ],
      }),
      runCommand: async () => "",
    });

    const snapshot = await manager.getCatalogSnapshot();

    expect(snapshot.catalog.gemini).toEqual([]);
  });
});
