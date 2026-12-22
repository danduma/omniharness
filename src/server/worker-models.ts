import { execFile } from "child_process";
import { promisify, stripVTControlCharacters } from "util";
import { emitNamedEvent } from "@/server/events/named-events";
import { t } from "@/lib/i18n-core";
import type { SupportedWorkerType } from "@/shared/worker-types";
import { mergeClaudeGatewayModels, type ClaudeGatewayModelInput } from "@/lib/claude-model-gateway";
import { labelFromModelId, normalizeWorkerModelLabel as normalizeLabel } from "@/shared/model-label";
import {
  resolveCodexCommand,
  resolveCommand,
  withManagedPath,
  type EnvLike,
} from "@/server/agent-runtime/tool-env";
import { ANTIGRAVITY_COMMAND, groupAntigravityModels } from "@/server/agent-runtime/antigravity";

const execFileAsync = promisify(execFile);

export type WorkerModelOption = {
  value: string;
  label: string;
  source?: "gateway";
  efforts?: string[];
};

export type WorkerModelCatalog = Record<SupportedWorkerType | "gemini", WorkerModelOption[]>;

type RunCommand = (command: string, args: string[]) => Promise<string>;
/** Receives the model ids OmniHarness offers; returns the ones the CLI confirms plus its own. */
type DiscoverClaudeModels = (candidateModels: string[]) => Promise<WorkerModelOption[]>;
type LoadCachedCatalog = () => Promise<Partial<WorkerModelCatalog> | null>;
type SaveCachedCatalog = (catalog: WorkerModelCatalog) => Promise<void>;

export type WorkerModelCatalogSnapshot = {
  catalog: WorkerModelCatalog;
  refreshing: boolean;
};

type WorkerModelCatalogManagerOptions = {
  runCommand?: RunCommand;
  /**
   * Asks the Claude ACP adapter for the signed-in account's models. Claude
   * has no CLI subcommand that lists them, so the agent runtime probes the
   * adapter instead (see AgentRuntimeManager.discoverClaudeModels).
   */
  discoverClaudeModels?: DiscoverClaudeModels;
  env?: EnvLike;
  loadCachedCatalog?: LoadCachedCatalog;
  saveCachedCatalog?: SaveCachedCatalog;
};

const HARDCODED_WORKER_MODELS: WorkerModelCatalog = {
  codex: [
    { value: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { value: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { value: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
    { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { value: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { value: "gpt-6-sol", label: "GPT-6 Sol" },
    { value: "gpt-6-luna", label: "GPT-6 Luna" },
    { value: "gpt-6-astra", label: "GPT-6 Astra" },
    { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { value: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { value: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
  ],
  // The Claude models OmniHarness offers. Discovery sends these to the
  // adapter, which keeps the ones Claude Code still knows next to the
  // account's own models. Used as-is only until the adapter has been asked
  // once, or when asking it fails. Pickers sort with the shared model order.
  claude: [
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
  ],
  gemini: [], // Historical catalog key; the CLI is no longer supported.
  opencode: [
    { value: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol" },
    { value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol" },
    { value: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { value: "openai/gpt-6-sol", label: "GPT-6 Sol" },
    { value: "openai/gpt-6-luna", label: "GPT-6 Luna" },
    { value: "openai/gpt-5.6-sol", label: "GPT-5.6 Sol" },
    { value: "openai/gpt-5.6-terra", label: "GPT-5.6 Terra" },
    { value: "openai/gpt-5.6-luna", label: "GPT-5.6 Luna" },
    { value: "openai/gpt-5.5", label: "GPT-5.5" },
    { value: "openai/gpt-5.4", label: "GPT-5.4" },
    { value: "openai/gpt-5.4-mini", label: "GPT-5.4 Mini" },
    { value: "openai/gpt-5.3-codex", label: "GPT-5.3 Codex" },
    { value: "anthropic/claude-sonnet-5-6", label: "Sonnet 5.6" },
    { value: "anthropic/claude-sonnet-5-5", label: "Sonnet 5.5" },
    { value: "anthropic/claude-sonnet-5", label: "Sonnet 5" },
  ],
  // Only `agy models` can confirm the signed-in account's available models.
  antigravity: [],
};

const DEPRECATED_WORKER_MODELS: Partial<Record<SupportedWorkerType, Set<string>>> = {
  codex: new Set(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex"]),
};

async function defaultRunCommand(command: string, args: string[], env: EnvLike = process.env) {
  const managedEnv = withManagedPath(env, undefined, { loginShellPathMode: "cached" });
  const executable = command === "codex"
    ? resolveCodexCommand({ env: managedEnv })
    : resolveCommand(command, { env: managedEnv });
  if (!executable) {
    throw new Error(`Unable to resolve ${command} from the managed agent environment.`);
  }

  const result = await execFileAsync(executable, args, {
    env: managedEnv as NodeJS.ProcessEnv,
    // agy fetches the signed-in account’s models over the network.
    timeout: command === ANTIGRAVITY_COMMAND ? 30_000 : 5_000,
    maxBuffer: 8 * 1024 * 1024,
  });

  return result.stdout;
}

function mergeModelOptions(base: WorkerModelOption[], discovered: WorkerModelOption[]) {
  const seen = new Set<string>();
  const merged: WorkerModelOption[] = [];

  for (const model of [...base, ...discovered]) {
    const value = model.value.trim();
    if (!value || seen.has(value)) {
      continue;
    }

    seen.add(value);
    merged.push({
      value,
      label: normalizeLabel(value, model.label),
      ...(model.efforts ? { efforts: model.efforts } : {}),
      ...(model.source ? { source: model.source } : {}),
    });
  }

  return merged;
}

function buildHardcodedCatalog(): WorkerModelCatalog {
  return {
    codex: [...HARDCODED_WORKER_MODELS.codex],
    claude: [...HARDCODED_WORKER_MODELS.claude],
    gemini: [...HARDCODED_WORKER_MODELS.gemini],
    opencode: [...HARDCODED_WORKER_MODELS.opencode],
    antigravity: [...HARDCODED_WORKER_MODELS.antigravity],
  };
}

export function getBuiltInWorkerModelOptions(workerType: SupportedWorkerType): WorkerModelOption[] {
  return [...buildHardcodedCatalog()[workerType]];
}

export function mergeClaudeGatewayModelsIntoCatalog(
  catalog: WorkerModelCatalog,
  input: { custom?: ClaudeGatewayModelInput[]; discovered?: ClaudeGatewayModelInput[] },
): WorkerModelCatalog {
  const gatewayModels = mergeClaudeGatewayModels(input).map((model) => ({
    value: model.value,
    label: model.label,
    source: "gateway" as const,
  }));
  // A catalog from an older runner may predate a worker type, so copy each
  // list defensively instead of assuming every key is present.
  return {
    ...catalog,
    codex: [...(catalog.codex ?? [])],
    claude: mergeModelOptions(catalog.claude ?? [], gatewayModels),
    gemini: [],
    opencode: [...(catalog.opencode ?? [])],
    antigravity: [...(catalog.antigravity ?? [])],
  };
}

function normalizeCachedCatalog(catalog: Partial<WorkerModelCatalog> | null | undefined): Partial<WorkerModelCatalog> | null {
  if (!catalog || typeof catalog !== "object") {
    return null;
  }

  const normalized: Partial<WorkerModelCatalog> = {};
  for (const type of Object.keys(HARDCODED_WORKER_MODELS).filter((type) => type !== "gemini") as SupportedWorkerType[]) {
    const models = catalog[type];
    if (!Array.isArray(models)) {
      continue;
    }

    const options = models.flatMap((model) => {
      if (!model || typeof model !== "object") {
        return [];
      }

      const value = typeof model.value === "string" ? model.value.trim() : "";
      const isIncompatibleCodexModel = type === "codex"
        && (value.startsWith("claude-") || value.startsWith("anthropic/"));
      if (!value || isIncompatibleCodexModel || DEPRECATED_WORKER_MODELS[type]?.has(value)) {
        return [];
      }

      const label = typeof model.label === "string" ? model.label : undefined;
      return [{
        value,
        label: normalizeLabel(value, label),
        ...(model.efforts ? { efforts: model.efforts } : {}),
      }];
    });

    if (options.length > 0) {
      normalized[type] = mergeModelOptions([], options);
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

function mergeCatalogWithCache(cachedCatalog: Partial<WorkerModelCatalog> | null | undefined): WorkerModelCatalog {
  const catalog = buildHardcodedCatalog();
  const normalizedCache = normalizeCachedCatalog(cachedCatalog);

  if (!normalizedCache) {
    return catalog;
  }

  for (const type of Object.keys(HARDCODED_WORKER_MODELS).filter((type) => type !== "gemini") as SupportedWorkerType[]) {
    // A cached Claude list is what the adapter last reported for this
    // account, so it replaces the built-in fallback instead of extending it;
    // otherwise models the account cannot use would stay in the picker.
    catalog[type] = type === "claude" && normalizedCache[type]?.length
      ? mergeModelOptions([], normalizedCache[type])
      : mergeModelOptions(catalog[type], normalizedCache[type] ?? []);
  }

  return catalog;
}

function parseCodexModels(output: string) {
  const parsed = JSON.parse(output) as {
    models?: Array<{
      slug?: unknown;
      display_name?: unknown;
      visibility?: unknown;
      priority?: unknown;
    }>;
  };

  return (parsed.models ?? [])
    .filter((model) => model.visibility !== "hidden" && model.visibility !== "hide")
    .map((model) => {
      const value = typeof model.slug === "string" ? model.slug.trim() : "";
      if (!value) {
        return null;
      }

      return {
        value,
        label: normalizeLabel(value, typeof model.display_name === "string" ? model.display_name : undefined),
        priority: typeof model.priority === "number" ? model.priority : Number.MAX_SAFE_INTEGER,
      };
    })
    .filter((model): model is WorkerModelOption & { priority: number } => model !== null)
    .sort((left, right) => left.priority - right.priority);
}

function parseOpenCodeModels(output: string) {
  const modelIds = new Set<string>();
  // OpenRouter ids include an upstream provider path and sometimes a ~ alias.
  // Match whole lines so diagnostics and paths cannot become selectable models.
  const modelPattern = /^\s*([a-z][a-z0-9_-]*\/[~a-z0-9][a-z0-9._:~/-]*)\s*$/gim;

  for (const match of stripVTControlCharacters(output).matchAll(modelPattern)) {
    modelIds.add(match[1]);
  }

  return [...modelIds].map((value) => ({
    value,
    label: labelFromModelId(value),
  }));
}

export class WorkerModelCatalogManager {
  private readonly runCommand: RunCommand;
  private readonly discoverClaudeModels?: DiscoverClaudeModels;
  private readonly env: EnvLike;
  private readonly loadCachedCatalog?: LoadCachedCatalog;
  private readonly saveCachedCatalog?: SaveCachedCatalog;
  private cachedCatalog: Partial<WorkerModelCatalog> | null | undefined;
  private refreshPromise: Promise<WorkerModelCatalog> | null = null;
  private hasStartedRefresh = false;

  constructor(options: WorkerModelCatalogManagerOptions = {}) {
    this.env = options.env ?? process.env;
    this.runCommand = options.runCommand ?? ((command, args) => defaultRunCommand(command, args, this.env));
    this.discoverClaudeModels = options.discoverClaudeModels;
    this.loadCachedCatalog = options.loadCachedCatalog;
    this.saveCachedCatalog = options.saveCachedCatalog;
  }

  async getCatalogSnapshot(options: { refreshOnFirstLoad?: boolean } = {}): Promise<WorkerModelCatalogSnapshot> {
    const cachedCatalog = await this.loadCacheOnce();

    if (options.refreshOnFirstLoad && !this.hasStartedRefresh) {
      void this.refreshCatalog().catch(() => undefined);
    }

    return {
      catalog: mergeCatalogWithCache(cachedCatalog),
      refreshing: this.refreshPromise !== null,
    };
  }

  async refreshCatalog(): Promise<WorkerModelCatalog> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.hasStartedRefresh = true;
    this.refreshPromise = this.buildFreshCatalog()
      .then(async (catalog) => {
        this.cachedCatalog = catalog;
        await this.saveCachedCatalog?.(catalog);
        return catalog;
      })
      .finally(() => {
        this.refreshPromise = null;
      });

    return this.refreshPromise;
  }

  private async loadCacheOnce() {
    if (this.cachedCatalog !== undefined) {
      return this.cachedCatalog;
    }

    try {
      this.cachedCatalog = normalizeCachedCatalog(await this.loadCachedCatalog?.() ?? null);
      // Older caches include unverified fallbacks. Confirm availability again
      // after startup rather than presenting persisted options as CLI results.
      if (this.cachedCatalog) this.cachedCatalog.antigravity = [];
    } catch {
      this.cachedCatalog = null;
    }

    return this.cachedCatalog;
  }

  private async buildFreshCatalog() {
    const baseCatalog = mergeCatalogWithCache(await this.loadCacheOnce());
    const [codexResult, openCodeResult, antigravityResult, claudeResult] = await Promise.allSettled([
      this.runCommand("codex", ["debug", "models"]).then(parseCodexModels),
      this.discoverOpenCodeModels(),
      this.runCommand(ANTIGRAVITY_COMMAND, ["models"]).then(groupAntigravityModels),
      this.discoverClaudeModels
        ? this.discoverClaudeModels(HARDCODED_WORKER_MODELS.claude.map((model) => model.value))
        : Promise.reject(new Error("Claude model discovery is not configured")),
    ]);

    if (claudeResult.status === "fulfilled" && claudeResult.value.length > 0) {
      // The adapter's list is authoritative: it is what this account can run.
      baseCatalog.claude = mergeModelOptions(claudeResult.value, []);
      emitNamedEvent({ kind: "worker.models_discovered", workerType: "claude", count: claudeResult.value.length });
    } else {
      // Without an answer, the cached list may predate models added to the
      // built-in list since, so offer both rather than freezing the cache.
      baseCatalog.claude = mergeModelOptions(HARDCODED_WORKER_MODELS.claude, baseCatalog.claude);
      if (this.discoverClaudeModels) {
        emitNamedEvent({ kind: "worker.models_discovery_failed", workerType: "claude" });
      }
    }

    if (codexResult.status === "fulfilled") {
      baseCatalog.codex = mergeModelOptions(
        codexResult.value.filter((model) => !model.value.startsWith("claude-") && !model.value.startsWith("anthropic/")),
        HARDCODED_WORKER_MODELS.codex,
      );
    }

    if (openCodeResult.status === "fulfilled") {
      baseCatalog.opencode = mergeModelOptions(HARDCODED_WORKER_MODELS.opencode, openCodeResult.value);
      emitNamedEvent({ kind: "worker.models_discovered", workerType: "opencode", count: openCodeResult.value.length });
    } else {
      emitNamedEvent({ kind: "worker.models_discovery_failed", workerType: "opencode" });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "worker.models.discovery_failed",
        surface: "toast",
        workerType: "opencode",
        message: t("settings.agents.openCodeModelDiscoveryFailed"),
      });
    }

    if (antigravityResult.status === "fulfilled" && antigravityResult.value.length > 0) {
      baseCatalog.antigravity = mergeModelOptions(antigravityResult.value, []);
      emitNamedEvent({ kind: "worker.models_discovered", workerType: "antigravity", count: antigravityResult.value.length });
    } else {
      baseCatalog.antigravity = [];
      emitNamedEvent({ kind: "worker.models_discovery_failed", workerType: "antigravity" });
      emitNamedEvent({
        kind: "error.surfaced",
        code: "worker.models.discovery_failed",
        surface: "toast",
        workerType: "antigravity",
        message: t("settings.agents.antigravityModelDiscoveryFailed"),
      });
    }

    return baseCatalog;
  }

  private async discoverOpenCodeModels() {
    try {
      return parseOpenCodeModels(await this.runCommand("opencode", ["models", "--refresh"]));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/--refresh/i.test(message) || !/(?:unrecognized|unknown|unexpected|unsupported)\s+(?:flag|option|argument)/i.test(message)) {
        throw error;
      }
      emitNamedEvent({ kind: "worker.models_refresh_unsupported", workerType: "opencode" });
      return parseOpenCodeModels(await this.runCommand("opencode", ["models"]));
    }
  }
}

export async function buildWorkerModelCatalog(options: WorkerModelCatalogManagerOptions = {}): Promise<WorkerModelCatalog> {
  return new WorkerModelCatalogManager(options).refreshCatalog();
}
