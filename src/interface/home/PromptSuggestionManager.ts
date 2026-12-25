import { parseBooleanSetting } from "@/lib/commit-workflow";
import { StateManager } from "@/lib/state-manager";
import { PROMPT_SUGGESTIONS_SETTING, type PromptSuggestion } from "@/shared/prompt-suggestion";

/** Suggestions the user turned down or that a sent message already answered. */
export class PromptSuggestionManager extends StateManager<{ dismissedIds: ReadonlySet<string> }> {
  constructor() {
    super({ dismissedIds: new Set() });
  }

  dismiss = (id: string) => {
    if (this.getSnapshot().dismissedIds.has(id)) return;
    this.patch(({ dismissedIds }) => ({ dismissedIds: new Set([...dismissedIds, id]) }));
  };
}

export const promptSuggestionManager = new PromptSuggestionManager();

/** What the open conversation's agent suggests, while it is the user's turn to speak. */
export function selectPromptSuggestion(args: {
  settings: Record<string, string>;
  isDirectConversation: boolean;
  isBusy: boolean;
  agent: { promptSuggestion?: PromptSuggestion | null; pendingPermissions?: unknown[]; pendingElicitations?: unknown[] } | null;
}): PromptSuggestion | null {
  if (!args.isDirectConversation || args.isBusy) return null;
  if (args.agent?.pendingPermissions?.length || args.agent?.pendingElicitations?.length) return null;
  if (!parseBooleanSetting(args.settings[PROMPT_SUGGESTIONS_SETTING], true)) return null;
  return args.agent?.promptSuggestion ?? null;
}
