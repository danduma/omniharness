/**
 * Display order for model pickers, shared by every CLI.
 *
 * GPT models sort newest version first, then by tier (Astra before Sol before
 * Terra before Luna): 6.3 Astra, 6.3 Sol, 6.2 Astra, 6.2 Sol, ...
 * Claude models are separate lines, so they group by family (Fable, Opus,
 * Sonnet, Haiku) and sort newest first within each: Fable 5.2, Fable 5.1,
 * Opus 5.5, ...
 * GPT comes before Claude; anything else keeps the order its CLI reported,
 * after both.
 */

const GPT_TIER_RANK: Record<string, number> = {
  astra: 0,
  "": 1,
  sol: 2,
  terra: 3,
  luna: 4,
  codex: 5,
  mini: 6,
};
const GPT_OTHER_TIER_RANK = 7;

const CLAUDE_FAMILY_RANK: Record<string, number> = {
  fable: 0,
  opus: 1,
  sonnet: 2,
  haiku: 3,
};

type ModelSortKey = {
  vendor: number;
  /** Compared in order; lower sorts first. */
  parts: number[];
};

function bareModelId(value: string) {
  // Gateway ids (`cliproxyapi:gpt-...`) and provider paths (`openai/gpt-...`,
  // `openrouter/openai/gpt-...`) sort by the model they name.
  const withoutGateway = value.includes(":") ? value.slice(value.lastIndexOf(":") + 1) : value;
  return withoutGateway.slice(withoutGateway.lastIndexOf("/") + 1).trim().toLowerCase();
}

function negatedVersion(version: string, width = 3) {
  const numbers = version.split(".").map(Number);
  return Array.from({ length: width }, (_, index) => -(numbers[index] ?? 0));
}

function modelSortKey(value: string): ModelSortKey | null {
  const id = bareModelId(value);

  const gpt = /^gpt-(\d+(?:\.\d+)*)(?:-([a-z0-9]+))?/.exec(id);
  if (gpt) {
    const tier = gpt[2] ?? "";
    return { vendor: 0, parts: [...negatedVersion(gpt[1]!), GPT_TIER_RANK[tier] ?? GPT_OTHER_TIER_RANK] };
  }

  const claude = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?=-|$)/.exec(id);
  if (claude) {
    return {
      vendor: 1,
      parts: [CLAUDE_FAMILY_RANK[claude[1]!]!, -Number(claude[2]), -Number(claude[3] ?? 0)],
    };
  }

  return null;
}

export function sortModelOptions<T extends { value: string }>(options: readonly T[]): T[] {
  const keyed = options.map((option, index) => ({
    option,
    index,
    key: modelSortKey(option.value) ?? { vendor: 2, parts: [] },
  }));
  keyed.sort((left, right) => {
    if (left.key.vendor !== right.key.vendor) return left.key.vendor - right.key.vendor;
    const length = Math.max(left.key.parts.length, right.key.parts.length);
    for (let index = 0; index < length; index += 1) {
      const diff = (left.key.parts[index] ?? 0) - (right.key.parts[index] ?? 0);
      if (diff !== 0) return diff;
    }
    return left.index - right.index;
  });
  return keyed.map((entry) => entry.option);
}

export function sortModelCatalog<C extends Partial<Record<string, Array<{ value: string }>>>>(catalog: C): C {
  const sorted = { ...catalog };
  for (const key of Object.keys(sorted) as Array<keyof C>) {
    const options = sorted[key];
    if (Array.isArray(options)) {
      sorted[key] = sortModelOptions(options) as C[keyof C];
    }
  }
  return sorted;
}
