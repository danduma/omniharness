"use client";

import { memo, useCallback, useLayoutEffect, useMemo, useRef, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { ALargeSmall, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, ExternalLink, LoaderCircle, Menu } from "lucide-react";
import { incomingAgentCommunication, parsePeerMessageEnvelope } from "@/lib/agent-communication";
import { dropResolvedAuthFailureEntries } from "@/lib/resolved-auth-failure-entries";
import { AgentCommunicationCard } from "@/components/terminal/AgentCommunicationCard";
import { MarkdownContent } from "@/components/MarkdownContent";
import { ProjectFileContextMenu } from "@/components/ProjectFileContextMenu";
import { conversationCopyNoticeManager, terminalUiManager } from "@/components/component-state-managers";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  appearancePreferencesManager,
  getConversationTerminalTextSizeStyle,
  getTerminalTextSizeStyle,
  TERMINAL_TEXT_SIZE_LEVELS,
  type TerminalTextSizeLevel,
} from "@/interface/home/AppearancePreferencesManager";
import { buildAgentOutputActivity, formatActivityStatus, reconcileActivityIdentity, type AgentActivityItem, type AgentOutputEntry, type AgentToolGroupCounts } from "@/lib/agent-output";
import type { WorkerEntry } from "@/shared/worker-entries";
import type { PlanSurfaceOwner } from "@/shared/acp-plan";
import type { ChatAttachment } from "@/lib/chat-attachments";
import { parseProjectFileReference, type ProjectFileReference } from "@/lib/project-file-links";
import { cn } from "@/lib/utils";
import { useManagerSelector, useManagerSnapshot } from "@/lib/use-manager-snapshot";
import { t, useI18nSnapshot } from "@/lib/i18n";
import { UserMessageAttachments } from "@/components/terminal/UserMessageAttachments";
import {
  resolveTerminalPrependedScrollTop,
  shouldTerminalKeepFollowingLatest,
  shouldTerminalResetInitialPosition,
} from "@/components/terminal/scroll-state";
import { useWorkerEntryContent, type WorkerEntryContentReference } from "@/interface/home/WorkerEntryContentUrlManager";
import {
  buildGeneratedImagesActivity,
  isGeneratedImageEntry,
  type GeneratedImageItem,
  type GeneratedImagesActivity,
} from "@/components/terminal/generated-image-activity";
import {
  buildMessageModelAttribution,
  formatMessageModelAttribution,
} from "@/components/terminal/model-attribution";

export {
  resolveTerminalPrependedScrollTop,
  shouldTerminalFollowLatest,
  shouldTerminalKeepFollowingLatest,
  shouldTerminalResetInitialPosition,
} from "@/components/terminal/scroll-state";

interface TerminalProps {
  agent?: AgentTerminalPayload | null;
  userMessages?: TerminalUserMessage[];
  /**
   * Unified worker conversation stream entries. When provided, the
   * Terminal renders directly from these and ignores `agent` /
   * `userMessages`. Phase 4 of the unified stream rollout flips
   * ConversationMain to pass this prop. See
   * docs/architecture/worker-conversation-stream.md.
   */
  entries?: WorkerEntry[];
  /** Worker owner for per-worker streams whose entries do not carry workerId. */
  workerId?: string;
  /**
   * True when the conversation ran across more than one worker, so `seq` (which
   * restarts per worker) cannot order it. Pass the run's worker count rather
   * than letting the Terminal guess from the entries it has loaded — the guess
   * changes as pages arrive and re-sorts the list mid-read.
   */
  multiWorkerOrdering?: boolean;
  allowUserMessageFallback?: boolean;
  /**
   * Ids of user messages this client sent itself (this session). They bypass
   * `allowUserMessageFallback`: the gate protects against *stale historical*
   * `messages` rows rendering ahead of unloaded stream content, which cannot
   * apply to a message the user just typed here. Without this, the just-sent
   * bubble vanishes every time the gate closes during stream catch-up.
   */
  ungatedUserMessageIds?: ReadonlySet<string>;
  /** Ids of user messages whose send request is still in flight. */
  sendingUserMessageIds?: ReadonlySet<string>;
  getUserMessageActions?: (message: TerminalUserMessage) => TerminalUserMessageAction[];
  /** Extra hover actions for an assistant reply, shown beside Copy. */
  getAssistantMessageActions?: (message: TerminalAssistantMessage) => TerminalUserMessageAction[];
  editingUserMessageId?: string | null;
  editingUserMessageValue?: string;
  isEditingUserMessageSaving?: boolean;
  onEditingUserMessageValueChange?: (value: string) => void;
  onCancelEditingUserMessage?: () => void;
  onSaveEditedUserMessage?: (messageId: string) => void;
  hasMoreHistory?: boolean;
  onRequestMoreHistory?: () => void;
  variant?: "terminal" | "native";
  textSizeScope?: "terminal" | "conversation";
  conversationMessageTextSize?: boolean;
  className?: string;
  showTextSizeControl?: boolean;
  showPendingAssistantIndicator?: boolean;
  pendingAssistantStatus?: TerminalPendingAssistantStatus;
  activityFilter?: (activity: TerminalActivityItem) => boolean;
  thoughtsDefaultOpen?: boolean;
  toolGroupsDefaultOpen?: boolean;
  emptyState?: ReactNode;
  isLoading?: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
  scrollAnchorKey?: string | null;
  summarizeWorkBlocks?: boolean;
  planSurfaceOwner?: PlanSurfaceOwner;
}

export interface TerminalUserMessage {
  id: string;
  content: string;
  createdAt: string;
  editedFromMessageId?: string | null;
  attachments?: ChatAttachment[];
}

export interface TerminalAssistantMessage {
  id: string;
  content: string;
}

export interface TerminalUserMessageAction {
  label: string;
  title?: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  menuItems?: TerminalUserMessageActionItem[];
  feedback?: "copy-message";
}

export interface TerminalUserMessageActionItem {
  label: string;
  title?: string;
  icon: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}

export interface AgentTerminalPayload {
  outputEntries?: AgentOutputEntry[];
  state?: string | null;
  currentText?: string;
  lastText?: string;
  displayText?: string;
  /** Live session selections, used to attribute messages older than the loaded window. */
  effectiveModel?: string | null;
  effectiveEffort?: string | null;
}

export type TerminalActivityItem = AgentActivityItem | {
  id: string;
  kind: "user_message";
  messageId: string;
  text: string;
  timestamp: string;
  attachments: ChatAttachment[];
  actions: TerminalUserMessageAction[];
  sending?: boolean;
} | {
  id: string;
  kind: "pending_assistant";
  status: TerminalPendingAssistantStatus;
  timestamp: string;
} | GeneratedImagesActivity;
type TerminalActivityItemWithOrder = TerminalActivityItem & { streamSeq?: number };
export type TerminalActivityKind = TerminalActivityItem["kind"];
export type TerminalPendingAssistantStatus = "connecting" | "thinking" | "working";

const TOOL_OUTPUT_PREVIEW_LINES = 3;
const TOOL_OUTPUT_COLLAPSED_MAX_HEIGHT = "calc(var(--terminal-pane-size) * 4.65 + 1rem)";
const TOOL_OUTPUT_EXPANDED_MAX_HEIGHT = "min(72vh, 42rem)";
const TERMINAL_REVEAL_CLASS = "grid transition-[grid-template-rows,opacity,transform] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none";
const TERMINAL_REVEAL_OPEN_CLASS = "grid-rows-[1fr] opacity-100 translate-y-0";
const TERMINAL_REVEAL_CLOSED_CLASS = "grid-rows-[0fr] opacity-0 -translate-y-1 pointer-events-none";
const TERMINAL_TOOL_STATUSES = new Set(["completed", "done", "failed", "error", "cancelled"]);
const TERMINAL_TOP_THRESHOLD_PX = 4;
export { TERMINAL_TEXT_SIZE_LEVELS };
export type TerminalZoomLevel = TerminalTextSizeLevel;
export const getTerminalZoomStyle = getTerminalTextSizeStyle;

export function getTerminalActivityVersion(activity: TerminalActivityItem[]) {
  return activity.map((item) => {
    switch (item.kind) {
      case "pending_assistant":
        return `${item.id}:${item.kind}:${item.status}`;
      case "thinking":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.inProgress}:${item.thoughts.join("\n").length}`;
      case "agent_communication":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.peer}:${item.text}`;
      case "tool":
        return `${item.communication?.peer ?? ""}:${item.communication?.text ?? ""}:${item.id}:${item.kind}:${item.timestamp}:${item.status}:${item.title.length}:${item.inputPane?.text.length ?? 0}:${item.outputPane?.text.length ?? 0}`;
      case "tool_group":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.status}:${item.tools.length}:${item.tools.map((tool) => `${tool.id}:${tool.status}:${tool.title.length}:${tool.inputPane?.text.length ?? 0}:${tool.outputPane?.text.length ?? 0}`).join(",")}`;
      case "permission":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.status}:${item.title.length}:${item.text.length}:${item.detail?.length ?? 0}`;
      case "message":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.text.length}:${item.model ?? ""}:${item.effort ?? ""}`;
      case "user_message":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.text.length}`;
      case "generated_images":
        return `${item.id}:${item.kind}:${item.timestamp}:${item.images.map((image) => image.id).join(",")}`;
      case "work_summary":
        return `${item.id}:${item.kind}:${item.durationMs}:${item.inProgress}:${item.items.length}`;
    }
  }).join("|");
}

export function shouldTerminalConnectorExtend(
  activityKind: TerminalActivityKind,
  adjacentActivityKind: TerminalActivityKind | undefined,
) {
  return activityKind !== "user_message"
    && adjacentActivityKind !== undefined
    && adjacentActivityKind !== "user_message";
}

export function TerminalTextSizeControl({ className }: { className?: string }) {
  const { terminalTextSize } = useManagerSnapshot(appearancePreferencesManager);
  useI18nSnapshot();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "inline-flex h-7 w-7 items-center justify-center rounded-full border border-border/70 bg-background/95 text-muted-foreground shadow-sm transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45 dark:border-white/10 dark:bg-[#15181d]/95 dark:text-zinc-400 dark:hover:bg-[#1d2128] dark:hover:text-zinc-100 dark:focus-visible:ring-cyan-300/45",
          className,
        )}
        aria-label={t("settings.appearance.terminalFontSize")}
        title={t("settings.appearance.terminalFontSize")}
      >
        <ALargeSmall className="h-4 w-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-36">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("settings.appearance.terminalFontSize")}</DropdownMenuLabel>
          {TERMINAL_TEXT_SIZE_LEVELS.map((level) => (
            <DropdownMenuItem
              key={level.value}
              onClick={() => appearancePreferencesManager.setTerminalTextSize(level.value)}
              className="text-xs"
            >
              <span className="w-4">
                {terminalTextSize === level.value ? <Check className="h-3.5 w-3.5" /> : null}
              </span>
              <span>{t(level.labelKey)}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function shouldTerminalRequestMoreHistory(
  metrics: Pick<HTMLDivElement, "scrollTop">,
) {
  return metrics.scrollTop <= TERMINAL_TOP_THRESHOLD_PX;
}

export function shouldTerminalRequestMoreHistoryFromWheel(
  metrics: Pick<HTMLDivElement, "scrollTop">,
  deltaY: number,
) {
  return deltaY < 0 && shouldTerminalRequestMoreHistory(metrics);
}

function getTerminalScrollElement(container: HTMLDivElement, variant: "terminal" | "native") {
  if (variant === "terminal") {
    return container;
  }

  return (container.closest('[data-slot="scroll-area-viewport"], [data-radix-scroll-area-viewport]') as HTMLDivElement | null) ?? container;
}

function scrollTerminalToBottom(container: HTMLDivElement, behavior: ScrollBehavior = "smooth") {
  if (container.scrollHeight <= container.clientHeight) {
    return false;
  }
  container.scrollTo({
    top: container.scrollHeight,
    behavior,
  });
  return true;
}

export function shouldTerminalScrollToLatest({
  variant,
  isFirstRenderedActivity,
  latestActivityKind,
}: {
  variant: "terminal" | "native";
  isFirstRenderedActivity: boolean;
  latestActivityKind: TerminalActivityKind | undefined;
}) {
  if (variant !== "native") {
    return true;
  }

  if (latestActivityKind === "pending_assistant") {
    return false;
  }

  return !(isFirstRenderedActivity && latestActivityKind === "user_message");
}

function activityTimestampMs(timestamp: string) {
  const value = new Date(timestamp).getTime();
  return Number.isFinite(value) ? value : 0;
}

function formatMessageTime(timestamp: string) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

/**
 * Position the `messages`-table rows the loaded stream window has no entry for.
 *
 * The stream's `seq` is the only ordering authority in this transcript, and a
 * database row carries none, so it has to borrow one from the entry it
 * precedes. The whole batch is placed in one pass: placing each row on its own
 * gave every row that anchored to the same entry the identical fractional seq,
 * so a window that postdated several messages stacked all of them into a
 * single block instead of leaving them in send order.
 *
 * Each anchor's rows are spread across the open interval `(anchor - 1, anchor)`,
 * which is empty of real entries by construction — integer seqs are unique.
 */
function assignFallbackUserMessageSeqs(
  messages: ReadonlyArray<TerminalUserMessage>,
  entries: WorkerEntry[],
): Map<string, number> {
  const placements = new Map<string, number>();
  const orderedEntries = entries
    .filter((entry) => typeof entry.seq === "number")
    .sort((left, right) => left.seq - right.seq);
  const latestSeq = orderedEntries.at(-1)?.seq;
  if (typeof latestSeq !== "number") {
    return placements;
  }

  const byAnchor = new Map<number, TerminalUserMessage[]>();
  for (const message of messages) {
    const messageTime = activityTimestampMs(message.createdAt);
    const nextEntry = orderedEntries.find((entry) => activityTimestampMs(entry.timestamp) >= messageTime);
    // No entry is newer than the message: it belongs after everything loaded.
    const anchor = nextEntry ? nextEntry.seq : latestSeq + 1;
    const bucket = byAnchor.get(anchor);
    if (bucket) {
      bucket.push(message);
    } else {
      byAnchor.set(anchor, [message]);
    }
  }

  for (const [anchor, bucket] of byAnchor) {
    const ordered = [...bucket].sort((left, right) => (
      activityTimestampMs(left.createdAt) - activityTimestampMs(right.createdAt)
      || left.id.localeCompare(right.id)
    ));
    const step = 1 / (ordered.length + 1);
    ordered.forEach((message, index) => {
      placements.set(message.id, anchor - 1 + step * (index + 1));
    });
  }
  return placements;
}

function normalizeUserMessageText(text: string | null | undefined) {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function timestampDistanceMs(left: string | null | undefined, right: string | null | undefined) {
  const leftTime = left ? new Date(left).getTime() : Number.NaN;
  const rightTime = right ? new Date(right).getTime() : Number.NaN;
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.abs(leftTime - rightTime);
}

function workerEntryMatchesUserMessage(entry: WorkerEntry, message: TerminalUserMessage) {
  if (entry.type !== "user_input") {
    return false;
  }
  if (entry.id === message.id) {
    return true;
  }
  return normalizeUserMessageText(entry.text) === normalizeUserMessageText(message.content)
    && timestampDistanceMs(entry.timestamp, message.createdAt) <= 5_000;
}

function activityKindOrder(activity: TerminalActivityItem) {
  switch (activity.kind) {
    case "user_message":
      return 0;
    case "pending_assistant":
      return 1;
    case "thinking":
    case "work_summary":
      return 2;
    case "tool":
    case "tool_group":
      return 3;
    case "permission":
      return 4;
    case "generated_images":
      return 5;
    case "message":
      return 6;
    default:
      return 7;
  }
}

/**
 * Keep one activity item per message id: the last delivery wins. Items without
 * a messageId (or without a duplicate) pass through untouched, and the survivor
 * keeps the position of the newest copy so a re-delivered message renders where
 * it was actually sent again, not where it was originally sent.
 */
function dedupeUserActivityByMessageId<T extends TerminalActivityItemWithOrder>(items: T[]): T[] {
  // Last occurrence wins: the entries feeding this list arrive oldest-first
  // (the transcript is sorted server-side), so the final copy of a message id
  // is its most recent delivery. `streamSeq` cannot break the tie — it is
  // per-worker, and the re-delivery starts a new worker's numbering.
  const lastIndexByMessageId = new Map<string, number>();
  items.forEach((item, index) => {
    if (item.kind === "user_message") {
      lastIndexByMessageId.set(item.messageId, index);
    }
  });

  return items.filter((item, index) => (
    item.kind !== "user_message" || lastIndexByMessageId.get(item.messageId) === index
  ));
}

function activityStreamSeq(
  activity: TerminalActivityItemWithOrder,
  seqByActivityId: Map<string, number>,
): number | null {
  if (typeof activity.streamSeq === "number") {
    return activity.streamSeq;
  }
  if (activity.kind === "tool_group") {
    const seqs = activity.tools
      .map((tool) => seqByActivityId.get(tool.id))
      .filter((seq): seq is number => typeof seq === "number");
    return seqs.length > 0 ? Math.min(...seqs) : null;
  }
  if (activity.id.startsWith("message-fragment-run:")) {
    const parts = activity.id.split(":");
    const firstId = parts[1];
    if (firstId) {
      return seqByActivityId.get(firstId) ?? null;
    }
  }
  return seqByActivityId.get(activity.id) ?? null;
}

/**
 * Give every activity item one scalar order key, resolved before any
 * comparison happens.
 *
 * The comparator used to decide per *pair* whether seq or timestamp applied,
 * falling back to timestamp whenever either side had no seq. That is not a
 * total order: with items A(seq 1, late), B(no seq, mid) and C(seq 5, early),
 * A sorts before C by seq, C before B by timestamp, and B before A by
 * timestamp — a cycle, so the result depended on which pairs `sort` happened
 * to compare. Items that carry a seq keep it; items that do not borrow one
 * from the seq-carrying item they precede, the same rule fallback user
 * messages are placed by, so the whole list is ordered by a single quantity.
 */
function assignActivityOrderKeys(
  items: ReadonlyArray<TerminalActivityItemWithOrder>,
  seqByActivityId: Map<string, number>,
): Map<string, number> {
  const resolved = items.map((item) => ({ item, seq: activityStreamSeq(item, seqByActivityId) }));
  const anchors = resolved
    .filter((candidate): candidate is { item: TerminalActivityItemWithOrder; seq: number } => (
      candidate.seq !== null
    ))
    .sort((left, right) => left.seq - right.seq);

  const orderKeys = new Map<string, number>();
  for (const { item, seq } of resolved) {
    if (seq !== null) {
      orderKeys.set(item.id, seq);
    }
  }
  if (anchors.length === 0) {
    // Nothing carries a seq (legacy `agent` rendering): timestamps order the
    // list on their own.
    for (const { item } of resolved) {
      orderKeys.set(item.id, activityTimestampMs(item.timestamp));
    }
    return orderKeys;
  }

  const latestAnchorSeq = anchors.at(-1)!.seq;
  const byAnchor = new Map<number, TerminalActivityItemWithOrder[]>();
  for (const { item, seq } of resolved) {
    if (seq !== null) {
      continue;
    }
    const itemTime = activityTimestampMs(item.timestamp);
    const nextAnchor = anchors.find((anchor) => activityTimestampMs(anchor.item.timestamp) >= itemTime);
    const anchorSeq = nextAnchor ? nextAnchor.seq : latestAnchorSeq + 1;
    const bucket = byAnchor.get(anchorSeq);
    if (bucket) {
      bucket.push(item);
    } else {
      byAnchor.set(anchorSeq, [item]);
    }
  }

  for (const [anchorSeq, bucket] of byAnchor) {
    const ordered = [...bucket].sort((left, right) => (
      activityTimestampMs(left.timestamp) - activityTimestampMs(right.timestamp)
      || left.id.localeCompare(right.id)
    ));
    const step = 1 / (ordered.length + 1);
    ordered.forEach((item, index) => {
      orderKeys.set(item.id, anchorSeq - 1 + step * (index + 1));
    });
  }
  return orderKeys;
}

export function shouldRenderUnifiedStreamEntry(entry: WorkerEntry, suppressAcceptedPlanRows = false) {
  if (entry.diagnosticOnly || entry.type === "lifecycle") return false;
  return !(suppressAcceptedPlanRows && entry.planProjection === "accepted_core");
}

function isTerminalToolStatus(status: string) {
  return TERMINAL_TOOL_STATUSES.has(status);
}

function formatThoughtDuration(durationMs: number | undefined) {
  if (durationMs == null) {
    return null;
  }

  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 1) {
    return null;
  }
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }

  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function formatThoughtLabel(activity: Extract<AgentActivityItem, { kind: "thinking" }>) {
  if (activity.inProgress) {
    return "Thinking";
  }

  const duration = formatThoughtDuration(activity.durationMs);
  return duration ? `Thought for ${duration}` : "Thought";
}

function formatWorkDuration(durationMs: number): string {
  const totalSeconds = Math.max(1, Math.round(durationMs / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? "hour" : "hours"}`);
  if (minutes > 0) parts.push(`${minutes} ${minutes === 1 ? "minute" : "minutes"}`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds} ${seconds === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

function countBlockToolCalls(block: TerminalActivityItemWithOrder[]): number {
  let count = 0;
  for (const item of block) {
    if (item.kind === "tool") count += 1;
    else if (item.kind === "tool_group") count += item.counts.total;
  }
  return count;
}

function summarizeWorkIntervals(items: TerminalActivityItemWithOrder[]): TerminalActivityItemWithOrder[] {
  const result: TerminalActivityItemWithOrder[] = [];
  let workBlock: TerminalActivityItemWithOrder[] = [];

  const flushWorkBlock = (nextItem: TerminalActivityItemWithOrder | null) => {
    if (workBlock.length === 0) {
      return;
    }
    const followedByMessage = nextItem?.kind === "message";
    const toolCallCount = countBlockToolCalls(workBlock);
    const shouldSummarize = followedByMessage && toolCallCount > 1;

    if (!shouldSummarize) {
      result.push(...workBlock);
      workBlock = [];
      return;
    }

    const generatedImages = workBlock.filter((item) => item.kind === "generated_images");
    const workItems = workBlock.filter((item) => item.kind !== "generated_images");
    const firstItem = workItems[0] ?? workBlock[0]!;
    const lastItem = workItems.at(-1) ?? workBlock[workBlock.length - 1]!;
    const firstTs = Date.parse(firstItem.timestamp);
    const endTs = nextItem ? Date.parse(nextItem.timestamp) : null;
    const lastTs = Date.parse(lastItem.timestamp);
    const durationMs = Number.isFinite(firstTs) && endTs != null && Number.isFinite(endTs)
      ? Math.max(0, endTs - firstTs)
      : (Number.isFinite(firstTs) && Number.isFinite(lastTs) ? Math.max(0, lastTs - firstTs) : 0);
    const inProgress = workBlock.some((item) => {
      if (item.kind === "thinking") return item.inProgress;
      if (item.kind === "tool" || item.kind === "tool_group") return isRunningActivityStatus(item.status);
      return false;
    });
    result.push({
      id: `work-summary:${firstItem.id}`,
      kind: "work_summary",
      durationMs,
      timestamp: firstItem.timestamp,
      inProgress,
      items: workItems as AgentActivityItem[],
      streamSeq: firstItem.streamSeq,
    });
    // Generated media is a result of the turn, not implementation detail. Keep
    // it immediately after the collapsed work summary so it never disappears
    // inside the disclosure that contains the tool calls.
    result.push(...generatedImages);
    workBlock = [];
  };

  for (const item of items) {
    if (item.kind === "thinking" || (item.kind === "tool" && !item.communication) || item.kind === "tool_group" || item.kind === "permission" || item.kind === "generated_images") {
      workBlock.push(item);
    } else {
      flushWorkBlock(item);
      result.push(item);
    }
  }
  flushWorkBlock(null);
  return result;
}

function shouldShowToolStatusBadge(status: string) {
  return !["completed", "done", "in_progress", "working"].includes(status);
}

function shouldShowToolSpinner(status: string) {
  return ["in_progress", "working"].includes(status);
}

function isRunningActivityStatus(status: string) {
  return ["pending", "in_progress", "working"].includes(status);
}

function isErrorActivityStatus(status: string) {
  return ["failed", "error", "cancelled"].includes(status);
}

function formatCountSegment(count: number, singleKey: string, pluralKey: string) {
  if (count <= 0) {
    return null;
  }
  return t(count === 1 ? singleKey : pluralKey, { count });
}

function capitalizeFirstCharacter(value: string) {
  if (!value) {
    return value;
  }
  return value.charAt(0).toLocaleUpperCase() + value.slice(1);
}

function formatToolGroupSummary(counts: AgentToolGroupCounts) {
  const segments = [
    formatCountSegment(counts.editedFiles, "conversation.toolGroup.editedFile", "conversation.toolGroup.editedFiles"),
    formatCountSegment(counts.readFiles, "conversation.toolGroup.readFile", "conversation.toolGroup.readFiles"),
    formatCountSegment(counts.searches, "conversation.toolGroup.searchedTime", "conversation.toolGroup.searchedTimes"),
    formatCountSegment(counts.commands, "conversation.toolGroup.ranCommand", "conversation.toolGroup.ranCommands"),
    formatCountSegment(counts.agents, "conversation.toolGroup.usedAgent", "conversation.toolGroup.usedAgents"),
    formatCountSegment(counts.tools, "conversation.toolGroup.usedTool", "conversation.toolGroup.usedTools"),
  ].filter((segment): segment is string => Boolean(segment));

  const summary = segments.length > 0
    ? segments.join(t("conversation.toolGroup.summarySeparator"))
    : t(counts.total === 1 ? "conversation.toolGroup.usedTool" : "conversation.toolGroup.usedTools", { count: counts.total });

  return capitalizeFirstCharacter(summary);
}

function statusBadgeClass(status: string, variant: "terminal" | "native") {
  if (variant === "native") {
    switch (status) {
      case "completed":
      case "done":
        return "border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300";
      case "failed":
      case "error":
      case "cancelled":
        return "border-destructive/25 bg-destructive/8 text-destructive";
      case "in_progress":
      case "working":
        return "border-primary/25 bg-primary/8 text-primary";
      default:
        return "border-border bg-muted/40 text-muted-foreground";
    }
  }

  switch (status) {
    case "completed":
    case "done":
      return "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:border-emerald-400/25 dark:bg-emerald-400/8 dark:text-emerald-100";
    case "failed":
    case "error":
    case "cancelled":
      return "border-red-500/25 bg-red-500/10 text-red-700 dark:border-red-400/25 dark:bg-red-400/8 dark:text-red-100";
    case "in_progress":
    case "working":
      return "border-cyan-600/25 bg-cyan-600/10 text-cyan-700 dark:border-cyan-400/25 dark:bg-cyan-400/8 dark:text-cyan-100";
    default:
      return "border-border bg-muted/40 text-muted-foreground dark:border-white/10 dark:bg-white/5 dark:text-zinc-300";
  }
}

function TimelineMarker({
  running = false,
  tone,
  variant,
  before = false,
  after = false,
}: {
  running?: boolean;
  before?: boolean;
  after?: boolean;
  tone: "thought" | "tool" | "error" | "user" | "permission";
  variant: "terminal" | "native";
}) {
  const toneClass = {
    thought: variant === "native"
      ? "border-muted-foreground/55 bg-muted-foreground/75"
      : "border-muted-foreground/55 bg-muted-foreground/75 dark:border-zinc-400/60 dark:bg-zinc-400/80",
    tool: variant === "native"
      ? "border-emerald-500/75 bg-emerald-500"
      : "border-emerald-500/75 bg-emerald-500 dark:border-emerald-400/75 dark:bg-emerald-400",
    error: variant === "native"
      ? "border-destructive/80 bg-destructive"
      : "border-red-500/80 bg-red-500 dark:border-red-400/80 dark:bg-red-400",
    user: variant === "native"
      ? "border-primary/75 bg-primary"
      : "border-cyan-600/75 bg-cyan-600 dark:border-cyan-400/75 dark:bg-cyan-400",
    permission: variant === "native"
      ? "border-amber-500/75 bg-amber-500"
      : "border-amber-500/75 bg-amber-500 dark:border-amber-300/75 dark:bg-amber-300",
  }[tone];
  const runningClass = {
    thought: variant === "native"
      ? "border-muted-foreground/55 bg-transparent"
      : "border-muted-foreground/55 bg-transparent dark:border-zinc-400/60",
    tool: variant === "native"
      ? "border-emerald-500/75 bg-transparent"
      : "border-emerald-500/75 bg-transparent dark:border-emerald-400/75",
    error: variant === "native"
      ? "border-destructive/80 bg-transparent"
      : "border-red-500/80 bg-transparent dark:border-red-400/80",
    user: variant === "native"
      ? "border-primary/75 bg-transparent"
      : "border-cyan-600/75 bg-transparent dark:border-cyan-400/75",
    permission: variant === "native"
      ? "border-amber-500/75 bg-transparent"
      : "border-amber-500/75 bg-transparent dark:border-amber-300/75",
  }[tone];

  return (
    <TimelineRailDot
      cellClassName="w-4"
      dotClassName={cn("h-2 w-2", running ? runningClass : toneClass)}
      railClassName={variant === "native" ? "bg-border/80" : "bg-border/80 dark:bg-white/14"}
      before={before}
      after={after}
    />
  );
}

/**
 * A rail dot that sits on the first line of its row's text whatever that
 * text is: any text size, a heading's padding or line height, a padded
 * permission card. A fixed `margin-top` only matched one of those. The cell
 * is baseline-aligned with the row content (rows use `items-baseline`), and
 * `align-middle` centres the dot on that baseline plus half an x-height.
 *
 * The rail segments hang off the dot itself, so they always meet it, and run
 * far past it; `timelineRowClass` clips them at the row's edges and moves the
 * gap to the next row inside the row so the rail still bridges it.
 */
function TimelineRailDot({
  cellClassName,
  dotClassName,
  railClassName,
  before = false,
  after = false,
}: {
  cellClassName: string;
  dotClassName: string;
  railClassName: string;
  before?: boolean;
  after?: boolean;
}) {
  return (
    <div className={cn(
      "relative z-10 shrink-0 self-baseline text-center text-[length:var(--terminal-message-size)] leading-none",
      cellClassName,
    )}>
      <span className="relative inline-block align-middle">
        {before ? (
          <span aria-hidden="true" className={cn("absolute bottom-1/2 left-[calc(50%-0.5px)] h-[100vh] w-px", railClassName)} />
        ) : null}
        {after ? (
          <span aria-hidden="true" className={cn("absolute left-[calc(50%-0.5px)] top-1/2 h-[100vh] w-px", railClassName)} />
        ) : null}
        <span className={cn("relative block rounded-full border", dotClassName)} />
      </span>
    </div>
  );
}

function timelineRowClass(gapClassName: string, after: boolean) {
  return cn(
    "relative flex items-baseline overflow-y-clip",
    gapClassName,
    // The parent's 0.5rem gap becomes padding here, inside the clip, so the
    // trailing rail segment reaches the next row's dot.
    after && "-mb-2 pb-2",
  );
}

function ActivityPane({
  label,
  text,
  variant,
  projectRoot,
  onOpenProjectFile,
  preview = false,
  expanded = true,
  interactive = true,
  onClick,
}: {
  label: string;
  text: string;
  variant: "terminal" | "native";
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
  preview?: boolean;
  expanded?: boolean;
  interactive?: boolean;
  onClick?: () => void;
}) {
  const lines = text.split("\n");
  const canExpand = preview && lines.length > TOOL_OUTPUT_PREVIEW_LINES;
  const canInteract = canExpand && interactive;
  const clipped = canExpand && !expanded;
  const previewStyle: CSSProperties | undefined = canExpand
    ? { maxHeight: clipped ? TOOL_OUTPUT_COLLAPSED_MAX_HEIGHT : TOOL_OUTPUT_EXPANDED_MAX_HEIGHT }
    : undefined;

  return (
    <div
      style={previewStyle}
      className={cn(
        "overflow-hidden",
        canInteract && "cursor-pointer",
        canExpand && "transition-[max-height,background-color,border-color,box-shadow] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
        variant === "native"
          ? "rounded border border-border/60 bg-muted/25"
          : "rounded border border-border/70 bg-background shadow-sm dark:border-white/10 dark:bg-[#111318] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.02)]",
      )}
      onClick={canInteract ? onClick : undefined}
      role={canInteract ? "button" : undefined}
      tabIndex={canInteract ? 0 : undefined}
      title={canInteract ? (expanded ? "Click to collapse output preview" : "Click to expand full output") : undefined}
      onKeyDown={canInteract ? (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick?.();
        }
      } : undefined}
    >
      <div className="flex items-stretch">
        <div className={cn(
          "flex w-8 shrink-0 items-start justify-center border-r px-1 py-2 font-mono text-[length:var(--terminal-pane-label-size)] font-semibold uppercase tracking-[0.18em]",
          variant === "native"
            ? "border-border/60 bg-background/40 text-muted-foreground"
            : "border-border/60 bg-muted/40 text-muted-foreground dark:border-white/8 dark:bg-black/20 dark:text-zinc-500",
        )}>
          {label}
        </div>
        <pre className={cn(
          "min-w-0 flex-1 overflow-auto px-2.5 py-2 font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
          "touch-pan-y touch-pinch-zoom lg:touch-auto",
          "text-[length:var(--terminal-pane-size)]",
          variant === "native" ? "leading-[1.5]" : "leading-[1.55]",
          clipped && "line-clamp-[3]",
          variant === "native" ? "text-foreground" : "text-foreground dark:text-zinc-200",
        )}>
          <ProjectFileReferenceText
            text={text}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        </pre>
      </div>
    </div>
  );
}

type DiffDisplayRow = {
  id: string;
  kind: "context" | "add" | "remove" | "separator";
  visible: string;
  lineNumber: number | null;
};

type ParsedDiffPane = {
  fileName: string | null;
  added: number;
  removed: number;
  rows: DiffDisplayRow[];
};

function basenameDiffPath(value: string): string {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  const cleaned = trimmed.replace(/^(?:a|b)\//, "");
  const segments = cleaned.split(/[/\\]/).filter(Boolean);
  return segments[segments.length - 1] || cleaned || trimmed;
}

function extractDiffFileName(line: string): string | null {
  if (line.startsWith("diff --")) {
    const parts = line.trim().split(/\s+/);
    return basenameDiffPath(parts[parts.length - 1] ?? "");
  }

  if (line.startsWith("*** Update File:") || line.startsWith("*** Add File:") || line.startsWith("*** Delete File:")) {
    return basenameDiffPath(line.slice(line.indexOf(":") + 1));
  }

  if (line.startsWith("+++ ") && !line.startsWith("+++ /dev/null")) {
    return basenameDiffPath(line.slice(4));
  }

  if (line.startsWith("--- ") && !line.startsWith("--- /dev/null")) {
    return basenameDiffPath(line.slice(4));
  }

  return null;
}

function parseHunkStart(line: string): { oldLine: number; newLine: number } | null {
  const match = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?/);
  if (!match) {
    return null;
  }

  return {
    oldLine: Number(match[1]),
    newLine: Number(match[2]),
  };
}

function isDiffMetadataLine(line: string): boolean {
  return line.startsWith("diff --")
    || line.startsWith("+++")
    || line.startsWith("---")
    || line.startsWith("***")
    || line.startsWith("index ")
    || line.startsWith("\\ No newline");
}

function parseDiffPane(text: string): ParsedDiffPane {
  const rows: DiffDisplayRow[] = [];
  let fileName: string | null = null;
  let oldLine: number | null = null;
  let newLine: number | null = null;
  let added = 0;
  let removed = 0;
  let pendingSeparator = false;

  const addSeparator = (id: string) => {
    if (rows.length > 0 && rows[rows.length - 1]?.kind !== "separator") {
      rows.push({ id, kind: "separator", visible: "", lineNumber: null });
    }
  };

  text.split("\n").forEach((line, index) => {
    fileName = fileName || extractDiffFileName(line);

    if (/^\[\d+ unchanged lines omitted\]$/.test(line.trim())) {
      addSeparator(`${index}:omitted`);
      return;
    }

    const hunkStart = parseHunkStart(line);
    if (hunkStart) {
      oldLine = hunkStart.oldLine;
      newLine = hunkStart.newLine;
      pendingSeparator = rows.length > 0;
      return;
    }

    if (isDiffMetadataLine(line)) {
      return;
    }

    if (pendingSeparator) {
      addSeparator(`${index}:hunk`);
      pendingSeparator = false;
    }

    if (line.startsWith("+")) {
      rows.push({
        id: `${index}:add:${line}`,
        kind: "add",
        visible: line.slice(1),
        lineNumber: newLine,
      });
      added += 1;
      newLine = newLine == null ? null : newLine + 1;
      return;
    }

    if (line.startsWith("-")) {
      rows.push({
        id: `${index}:remove:${line}`,
        kind: "remove",
        visible: line.slice(1),
        lineNumber: oldLine,
      });
      removed += 1;
      oldLine = oldLine == null ? null : oldLine + 1;
      return;
    }

    const visible = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({
      id: `${index}:context:${line}`,
      kind: "context",
      visible,
      lineNumber: newLine ?? oldLine,
    });
    oldLine = oldLine == null ? null : oldLine + 1;
    newLine = newLine == null ? null : newLine + 1;
  });

  return { fileName, added, removed, rows };
}

function diffRowClass(kind: DiffDisplayRow["kind"], variant: "terminal" | "native") {
  if (kind === "add") {
    return variant === "native"
      ? "bg-emerald-500/13 text-emerald-900 dark:text-emerald-200"
      : "bg-emerald-500/14 text-emerald-900 dark:bg-emerald-400/12 dark:text-emerald-100";
  }
  if (kind === "remove") {
    return variant === "native"
      ? "bg-red-500/13 text-red-900 dark:text-red-200"
      : "bg-red-500/14 text-red-900 dark:bg-red-400/12 dark:text-red-100";
  }
  if (kind === "separator") {
    return variant === "native"
      ? "bg-muted/45 text-muted-foreground"
      : "bg-muted/35 text-muted-foreground dark:bg-white/7 dark:text-zinc-500";
  }
  return variant === "native" ? "text-foreground" : "text-foreground dark:text-zinc-200";
}

function diffLineNumberClass(kind: DiffDisplayRow["kind"], variant: "terminal" | "native") {
  if (kind === "add") {
    return variant === "native"
      ? "text-emerald-700 dark:text-emerald-300"
      : "text-emerald-700 dark:text-emerald-300";
  }
  if (kind === "remove") {
    return variant === "native"
      ? "text-red-700 dark:text-red-300"
      : "text-red-700 dark:text-red-300";
  }
  return variant === "native"
    ? "text-muted-foreground"
    : "text-muted-foreground dark:text-zinc-500";
}

function diffChangeRailClass(kind: DiffDisplayRow["kind"], variant: "terminal" | "native") {
  if (kind === "add") {
    return variant === "native" ? "bg-emerald-500" : "bg-emerald-400";
  }
  if (kind === "remove") {
    return variant === "native" ? "bg-red-500" : "bg-red-400";
  }
  return "bg-transparent";
}

function DiffPane({
  text,
  variant,
  preview = false,
  expanded = true,
  interactive = true,
  onClick,
}: {
  text: string;
  variant: "terminal" | "native";
  preview?: boolean;
  expanded?: boolean;
  interactive?: boolean;
  onClick?: () => void;
}) {
  const diff = useMemo(() => parseDiffPane(text), [text]);
  const canExpand = preview && diff.rows.length > TOOL_OUTPUT_PREVIEW_LINES;
  const canInteract = canExpand && interactive;
  const clipped = canExpand && !expanded;
  const previewStyle: CSSProperties | undefined = canExpand
    ? { maxHeight: clipped ? TOOL_OUTPUT_COLLAPSED_MAX_HEIGHT : TOOL_OUTPUT_EXPANDED_MAX_HEIGHT }
    : undefined;
  const copyDiff = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    void navigator.clipboard?.writeText(text);
  };

  return (
    <div
      style={previewStyle}
      className={cn(
        "overflow-hidden rounded-lg border",
        canInteract && "cursor-pointer",
        canExpand && "transition-[max-height,background-color,border-color,box-shadow] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
        variant === "native"
          ? "border-border/70 bg-muted/20 shadow-sm"
          : "border-border/70 bg-background shadow-sm dark:border-white/10 dark:bg-[#111318] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.02)]",
      )}
      onClick={canInteract ? onClick : undefined}
      role={canInteract ? "button" : undefined}
      tabIndex={canInteract ? 0 : undefined}
      title={canInteract ? (expanded ? "Click to collapse diff preview" : "Click to expand full diff") : undefined}
      onKeyDown={canInteract ? (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onClick?.();
        }
      } : undefined}
    >
      <div className={cn(
        "flex min-h-8 items-center gap-1.5 border-b px-2.5 py-1",
        variant === "native"
          ? "border-border/70 bg-muted/25"
          : "border-border/70 bg-muted/20 dark:border-white/10 dark:bg-white/5",
      )}>
        <div className="min-w-0 flex-1">
          <div className={cn(
            "truncate font-mono text-[length:var(--terminal-pane-size)] font-medium",
            variant === "native" ? "text-foreground/75" : "text-foreground/75 dark:text-zinc-300",
          )}>
            {diff.fileName ?? t("terminal.diff.unknownFile")}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 font-mono text-[length:var(--terminal-pane-size)] font-semibold">
          <span className={variant === "native" ? "text-emerald-700 dark:text-emerald-300" : "text-emerald-600 dark:text-emerald-300"}>
            +{diff.added}
          </span>
          <span className={variant === "native" ? "text-red-700 dark:text-red-300" : "text-red-600 dark:text-red-300"}>
            -{diff.removed}
          </span>
        </div>
        <button
          type="button"
          className={cn(
            "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/45",
            variant === "native"
              ? "text-muted-foreground hover:bg-muted hover:text-foreground"
              : "text-muted-foreground hover:bg-white/8 hover:text-foreground dark:text-zinc-500 dark:hover:text-zinc-200",
          )}
          aria-label={t("terminal.diff.copyAria")}
          title={t("terminal.diff.copyAria")}
          onClick={copyDiff}
        >
          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
      <div className="overflow-auto">
        <div className={cn(
          "min-w-max py-1 font-mono font-medium text-[length:var(--terminal-pane-size)]",
          variant === "native" ? "leading-[1.55]" : "leading-[1.6]",
        )}>
          {diff.rows.map((line) => (
            line.kind === "separator" ? (
              <div
                key={line.id}
                className={cn("h-2 border-y", variant === "native" ? "border-border/45 bg-muted/30" : "border-border/45 bg-muted/25 dark:border-white/8 dark:bg-white/5")}
                aria-hidden="true"
              />
            ) : (
              <div
                key={line.id}
                className={cn("grid grid-cols-[4px_5.5rem_minmax(0,1fr)]", diffRowClass(line.kind, variant))}
              >
                <span className={cn("block", diffChangeRailClass(line.kind, variant))} aria-hidden="true" />
                <span className={cn("select-none border-r px-3 text-right tabular-nums", variant === "native" ? "border-border/50" : "border-border/50 dark:border-white/8", diffLineNumberClass(line.kind, variant))}>
                  {line.lineNumber ?? ""}
                </span>
                <span className="whitespace-pre px-4">
                  {line.visible.length > 0 ? line.visible : " "}
                </span>
              </div>
            )
          ))}
        </div>
      </div>
    </div>
  );
}

function ThinkingDots({ variant }: { variant: "terminal" | "native" }) {
  return (
    <span className="inline-flex items-center gap-0.5" aria-hidden="true">
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className={cn(
            "h-1 w-1 rounded-full animate-pulse",
            variant === "native" ? "bg-muted-foreground" : "bg-muted-foreground dark:bg-zinc-400",
          )}
          style={{ animationDelay: `${index * 160}ms` }}
        />
      ))}
    </span>
  );
}

const PENDING_ASSISTANT_LABEL_KEYS: Record<TerminalPendingAssistantStatus, string> = {
  connecting: "terminal.pending.connecting",
  thinking: "terminal.pending.thinking",
  working: "terminal.pending.working",
};

function PendingAssistantActivity({ status }: { status: TerminalPendingAssistantStatus }) {
  const text = t(PENDING_ASSISTANT_LABEL_KEYS[status]);
  return (
    <div
      className="inline-flex items-baseline text-[calc(var(--terminal-message-size)+1px)] font-medium leading-5 text-muted-foreground/55"
      aria-label={text}
    >
      {Array.from(text).map((character, index) => (
        <span
          key={index}
          className="inline-block animate-pulse text-foreground/80"
          style={{
            animationDelay: `${index * 90}ms`,
            animationDuration: "1.15s",
          }}
        >
          {character === " " ? "\u00a0" : character}
        </span>
      ))}
    </div>
  );
}

function UserMessageEditForm({
  messageId,
  value,
  isSaving,
  conversationMessageTextSize,
  onValueChange,
  onCancel,
  onSave,
}: {
  messageId: string;
  value: string;
  isSaving: boolean;
  conversationMessageTextSize: boolean;
  onValueChange: (value: string) => void;
  onCancel: () => void;
  onSave: (messageId: string) => void;
}) {
  useI18nSnapshot();

  return (
    <div className="w-full max-w-[min(72ch,calc(100%-1rem))] rounded-xl border border-primary/30 bg-background p-3 shadow-sm sm:max-w-[min(78ch,calc(100%-1.5rem))]">
      <textarea
        value={value}
        aria-label={t("conversation.messageEdit.ariaLabel")}
        onChange={(event) => onValueChange(event.target.value)}
        className={cn(
          "min-h-28 w-full resize-y rounded-lg border border-border bg-background p-3 outline-none focus:ring-1 focus:ring-primary/40",
          conversationMessageTextSize
            ? "text-sm leading-6"
            : "text-[length:var(--terminal-message-size)] leading-[1.55]",
        )}
      />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">{t("conversation.messageEdit.notice")}</p>
        <div className="flex gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          <Button type="button" size="sm" disabled={isSaving || !value.trim()} onClick={() => onSave(messageId)}>
            {t("conversation.messageEdit.saveAndRerun")}
          </Button>
        </div>
      </div>
    </div>
  );
}

const PROJECT_FILE_REFERENCE_TOKEN_PATTERN = /(https?:\/\/[^\s<>()]+|\/[A-Za-z0-9._~/%+-][^\s<>()]*:\d+(?::\d+)?)/g;

function ProjectFileReferenceText({
  text,
  projectRoot,
  onOpenProjectFile,
}: {
  text: string;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  if (!projectRoot || !onOpenProjectFile) {
    return text;
  }

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  PROJECT_FILE_REFERENCE_TOKEN_PATTERN.lastIndex = 0;
  while ((match = PROJECT_FILE_REFERENCE_TOKEN_PATTERN.exec(text))) {
    const token = match[0];
    const reference = parseProjectFileReference(token, projectRoot);
    if (!reference) {
      continue;
    }

    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    nodes.push(
      <ProjectFileContextMenu
        key={`${match.index}:${token}`}
        reference={reference}
        onOpen={onOpenProjectFile}
      >
        <button
          type="button"
          className="inline font-mono text-inherit underline decoration-current/35 underline-offset-4 hover:decoration-current"
          onClick={(event) => {
            event.stopPropagation();
            onOpenProjectFile(reference);
          }}
        >
          {token}
        </button>
      </ProjectFileContextMenu>,
    );
    lastIndex = match.index + token.length;
  }

  if (nodes.length === 0) {
    return text;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function ToolActivity({
  activity,
  variant,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: Extract<AgentActivityItem, { kind: "tool" }>;
  variant: "terminal" | "native";
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const isDone = isTerminalToolStatus(activity.status);
  const showToolLabel = activity.label !== "Tool";
  // Per-id selectors, not a whole-state read. `terminalUiManager` is a single
  // flat store shared by every tool, thought, group and summary in the
  // transcript, and its broadcast is unconditional — reading the whole state
  // meant one disclosure click re-rendered every row on screen, each one
  // re-parsing its markdown and diffs. That was the click latency.
  const detailsOpenOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.toolDetailsOpenById[activity.id], [activity.id]),
  );
  const outputExpandedOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.toolOutputExpandedById[activity.id], [activity.id]),
  );
  const detailsOpen = detailsOpenOverride ?? !isDone;
  const outputIsDiff = activity.outputPane?.kind === "diff";
  const outputExpanded = outputExpandedOverride ?? outputIsDiff;
  const hasToolPanes = Boolean(activity.inputPane || activity.outputPane);

  if (activity.communication) {
    return <AgentCommunicationCard communication={activity.communication} direction="outgoing" status={activity.status}
      projectRoot={projectRoot} onOpenProjectFile={onOpenProjectFile}
      details={hasToolPanes ? <>{activity.inputPane ? <pre>{activity.inputPane.text}</pre> : null}{activity.outputPane ? <pre>{activity.outputPane.text}</pre> : null}</> : undefined} />;
  }

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        className="group/tool flex w-full flex-wrap items-center gap-1.5 text-left"
        onClick={() => {
          const nextDetailsOpen = !detailsOpen;
          if (nextDetailsOpen && outputIsDiff) {
            terminalUiManager.setToolOutputExpanded(activity.id, true);
          } else if (detailsOpen) {
            terminalUiManager.setToolOutputExpanded(activity.id, false);
          }
          terminalUiManager.setToolDetailsOpen(activity.id, nextDetailsOpen);
        }}
        aria-expanded={detailsOpen}
      >
        {showToolLabel ? (
          <span className={cn("text-[length:var(--terminal-tool-label-size)] font-semibold tracking-tight", variant === "native" ? "text-foreground" : "text-foreground dark:text-zinc-100")}>{activity.label}</span>
        ) : null}
        <span
          className={cn(
            // `min-w-0` + `anywhere` together, not `break-words`. A tool title is
            // usually a file path, and a path has no soft wrap opportunity a
            // browser will take on its own. `overflow-wrap: break-word` does not
            // feed into min-content sizing, so as a flex item in this wrapping
            // row the span kept its full max-content width and ran straight off
            // the viewport — nothing to scroll to on touch, text simply lost.
            "min-w-0 [overflow-wrap:anywhere] font-mono leading-[1.45]",
            showToolLabel ? "text-[length:var(--terminal-tool-title-size)]" : "text-[length:var(--terminal-tool-label-size)]",
            variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-300/95",
          )}
        >
          {activity.title}
        </span>
        {shouldShowToolSpinner(activity.status) ? (
          <LoaderCircle
            className={cn(
              "h-3 w-3 shrink-0 animate-spin",
              variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-400",
            )}
            aria-label={formatActivityStatus(activity.status)}
          />
        ) : null}
        {shouldShowToolStatusBadge(activity.status) ? (
          <span
            className={cn(
              "rounded-full border px-1.5 py-0.5 font-mono text-[length:var(--terminal-badge-size)] font-semibold uppercase tracking-[0.1em]",
              statusBadgeClass(activity.status, variant),
            )}
          >
            {formatActivityStatus(activity.status)}
          </span>
        ) : null}
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-200 ease-out",
            detailsOpen && "rotate-180",
            variant === "native" ? "text-muted-foreground group-hover/tool:text-foreground" : "text-muted-foreground group-hover/tool:text-foreground dark:text-zinc-500 dark:group-hover/tool:text-zinc-200",
          )}
          aria-hidden="true"
        />
      </button>
      {hasToolPanes ? (
        <div
          className={cn(
            TERMINAL_REVEAL_CLASS,
            detailsOpen ? TERMINAL_REVEAL_OPEN_CLASS : TERMINAL_REVEAL_CLOSED_CLASS,
          )}
          aria-hidden={!detailsOpen}
        >
          <div className="min-h-0 overflow-hidden">
            <div className="space-y-1.5 pb-0.5 pt-0.5">
              {activity.inputPane ? (
                <ActivityPane
                  label={activity.inputPane.label}
                  text={activity.inputPane.text}
                  variant={variant}
                  projectRoot={projectRoot}
                  onOpenProjectFile={onOpenProjectFile}
                />
              ) : null}
              {activity.outputPane?.kind === "diff" ? (
                <DiffPane
                  text={activity.outputPane.text}
                  variant={variant}
                  preview
                  expanded={outputExpanded}
                  interactive={detailsOpen}
                  onClick={() => terminalUiManager.setToolOutputExpanded(activity.id, !outputExpanded)}
                />
              ) : activity.outputPane ? (
                <ActivityPane
                  label={activity.outputPane.label}
                  text={activity.outputPane.text}
                  variant={variant}
                  projectRoot={projectRoot}
                  onOpenProjectFile={onOpenProjectFile}
                  preview
                  expanded={outputExpanded}
                  interactive={detailsOpen}
                  onClick={() => terminalUiManager.setToolOutputExpanded(activity.id, !outputExpanded)}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function NestedToolActivityRow({
  tool,
  isFirst,
  isLast,
  variant,
  projectRoot,
  onOpenProjectFile,
}: {
  tool: Extract<AgentActivityItem, { kind: "tool" }>;
  isFirst: boolean;
  isLast: boolean;
  variant: "terminal" | "native";
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const running = isRunningActivityStatus(tool.status);
  const markerTone = isErrorActivityStatus(tool.status) ? "error" : "tool";

  return (
    <div className={timelineRowClass("gap-2.5", !isLast)}>
      <TimelineRailDot
        cellClassName="w-3"
        railClassName={variant === "native" ? "bg-border/70" : "bg-border/70 dark:bg-white/12"}
        before={!isFirst}
        after={!isLast}
        dotClassName={cn(
            "h-1.5 w-1.5",
            running
              ? markerTone === "error"
                ? variant === "native" ? "border-destructive/80 bg-transparent" : "border-red-500/80 bg-transparent dark:border-red-400/80"
                : variant === "native" ? "border-emerald-500/75 bg-transparent" : "border-emerald-500/75 bg-transparent dark:border-emerald-400/75"
              : markerTone === "error"
                ? variant === "native" ? "border-destructive/80 bg-destructive" : "border-red-500/80 bg-red-500 dark:border-red-400/80 dark:bg-red-400"
                : variant === "native" ? "border-emerald-500/75 bg-emerald-500" : "border-emerald-500/75 bg-emerald-500 dark:border-emerald-400/75 dark:bg-emerald-400",
          )}
      />
      <div className="min-w-0 flex-1 pb-0.5">
        <ToolActivity
          activity={tool}
          variant={variant}
          projectRoot={projectRoot}
          onOpenProjectFile={onOpenProjectFile}
        />
      </div>
    </div>
  );
}

function ToolGroupActivity({
  activity,
  variant,
  toolGroupsDefaultOpen,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: Extract<AgentActivityItem, { kind: "tool_group" }>;
  variant: "terminal" | "native";
  toolGroupsDefaultOpen: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  useI18nSnapshot();
  const openOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.toolGroupOpenById[activity.id], [activity.id]),
  );
  const open = openOverride ?? toolGroupsDefaultOpen;
  const summary = formatToolGroupSummary(activity.counts);

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        className="group/tool-group flex w-full flex-wrap items-center gap-1.5 text-left"
        onClick={() => terminalUiManager.setToolGroupOpen(activity.id, !open)}
        aria-expanded={open}
        aria-label={t("conversation.toolGroup.toggleAriaLabel", { summary })}
        title={open ? t("conversation.toolGroup.collapseTitle") : t("conversation.toolGroup.expandTitle")}
      >
        <span
          className={cn(
            "font-mono font-semibold leading-[1.45] text-[length:var(--terminal-tool-title-size)]",
            variant === "native" ? "text-foreground" : "text-foreground dark:text-zinc-100",
          )}
        >
          {summary}
        </span>
        {shouldShowToolSpinner(activity.status) ? (
          <LoaderCircle
            className={cn(
              "h-3 w-3 shrink-0 animate-spin",
              variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-400",
            )}
            aria-label={formatActivityStatus(activity.status)}
          />
        ) : null}
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-200 ease-out",
            open && "rotate-180",
            variant === "native" ? "text-muted-foreground group-hover/tool-group:text-foreground" : "text-muted-foreground group-hover/tool-group:text-foreground dark:text-zinc-500 dark:group-hover/tool-group:text-zinc-200",
          )}
          aria-hidden="true"
        />
      </button>
      <div
        className={cn(
          TERMINAL_REVEAL_CLASS,
          open ? TERMINAL_REVEAL_OPEN_CLASS : TERMINAL_REVEAL_CLOSED_CLASS,
        )}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="flex flex-col gap-2 pb-0.5 pt-0.5">
            {activity.tools.map((tool, index) => (
              <NestedToolActivityRow
                key={tool.id}
                tool={tool}
                isFirst={index === 0}
                isLast={index === activity.tools.length - 1}
                variant={variant}
                projectRoot={projectRoot}
                onOpenProjectFile={onOpenProjectFile}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function ThoughtActivity({
  activity,
  variant,
  thoughtsDefaultOpen,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: Extract<AgentActivityItem, { kind: "thinking" }>;
  variant: "terminal" | "native";
  thoughtsDefaultOpen: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const openOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.thoughtOpenById[activity.id], [activity.id]),
  );
  const open = (openOverride ?? thoughtsDefaultOpen) || activity.inProgress;

  return (
    <div className="space-y-1">
      <button
        type="button"
        className="group/thought flex w-full items-center gap-1.5 text-left"
        onClick={() => terminalUiManager.setThoughtOpen(activity.id, !open)}
        aria-expanded={open}
      >
        <span className={cn("shrink-0 text-[length:var(--terminal-thought-label-size)] font-semibold tracking-tight", variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-400")}>
          {formatThoughtLabel(activity)}
        </span>
        {activity.thoughts.length > 0 && (
          <span className="truncate text-[length:var(--terminal-thought-size)] font-normal text-muted-foreground/60 dark:text-zinc-500/60">
            {activity.thoughts.join(" ").replace(/\s+/g, " ").trim()}
          </span>
        )}
        {activity.inProgress ? <ThinkingDots variant={variant} /> : null}
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-200 ease-out",
            open && "rotate-180",
            variant === "native" ? "text-muted-foreground group-hover/thought:text-foreground" : "text-muted-foreground group-hover/thought:text-foreground dark:text-zinc-500 dark:group-hover/thought:text-zinc-300",
          )}
          aria-hidden="true"
        />
      </button>
      <div
        className={cn(
          TERMINAL_REVEAL_CLASS,
          open ? TERMINAL_REVEAL_OPEN_CLASS : TERMINAL_REVEAL_CLOSED_CLASS,
        )}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="space-y-1 pb-0.5 pt-0.5">
            {activity.thoughts.map((thought, index) => (
              <MarkdownContent
                key={`${activity.id}:${index}`}
                content={thought}
                inheritTextColor
                projectRoot={projectRoot}
                onOpenProjectFile={onOpenProjectFile}
                className={cn(
                  "space-y-1 text-[length:var(--terminal-thought-size)] leading-[1.5]",
                  variant === "native"
                    ? "text-muted-foreground [&_code]:bg-muted/70 [&_pre]:bg-muted/35"
                    : "text-muted-foreground [&_blockquote]:border-border/70 [&_blockquote]:bg-muted/30 [&_code]:bg-muted/70 [&_pre]:border-border/70 [&_pre]:bg-muted/30 dark:text-zinc-500 dark:[&_blockquote]:border-white/10 dark:[&_blockquote]:bg-white/5 dark:[&_code]:bg-white/10 dark:[&_pre]:border-white/10 dark:[&_pre]:bg-white/5",
                )}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkSummaryNestedItem({
  item,
  isFirst,
  isLast,
  variant,
  thoughtsDefaultOpen,
  toolGroupsDefaultOpen,
  projectRoot,
  onOpenProjectFile,
}: {
  item: Extract<AgentActivityItem, { kind: "thinking" | "tool" | "tool_group" | "permission" }>;
  isFirst: boolean;
  isLast: boolean;
  variant: "terminal" | "native";
  thoughtsDefaultOpen: boolean;
  toolGroupsDefaultOpen: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const running = item.kind === "thinking"
    ? item.inProgress
    : item.kind === "permission"
      ? item.status === "pending"
      : isRunningActivityStatus(item.status);
  const isError = (item.kind === "tool" || item.kind === "tool_group") && isErrorActivityStatus(item.status);
  const markerTone = item.kind === "thinking" ? "thought" : item.kind === "permission" ? "permission" : isError ? "error" : "tool";
  const markerColorClass = {
    thought: variant === "native"
      ? (running ? "border-muted-foreground/55 bg-transparent" : "border-muted-foreground/55 bg-muted-foreground/75")
      : (running ? "border-muted-foreground/55 bg-transparent dark:border-zinc-400/60" : "border-muted-foreground/55 bg-muted-foreground/75 dark:border-zinc-400/60 dark:bg-zinc-400/80"),
    tool: variant === "native"
      ? (running ? "border-emerald-500/75 bg-transparent" : "border-emerald-500/75 bg-emerald-500")
      : (running ? "border-emerald-500/75 bg-transparent dark:border-emerald-400/75" : "border-emerald-500/75 bg-emerald-500 dark:border-emerald-400/75 dark:bg-emerald-400"),
    error: variant === "native"
      ? "border-destructive/80 bg-destructive"
      : "border-red-500/80 bg-red-500 dark:border-red-400/80 dark:bg-red-400",
    permission: variant === "native"
      ? (running ? "border-amber-500/75 bg-transparent" : "border-amber-500/75 bg-amber-500")
      : (running ? "border-amber-500/75 bg-transparent dark:border-amber-400/75" : "border-amber-500/75 bg-amber-500 dark:border-amber-400/75 dark:bg-amber-400"),
  }[markerTone];

  return (
    <div className={timelineRowClass("gap-2.5", !isLast)}>
      <TimelineRailDot
        cellClassName="w-3"
        railClassName={variant === "native" ? "bg-border/70" : "bg-border/70 dark:bg-white/12"}
        before={!isFirst}
        after={!isLast}
        dotClassName={cn("h-1.5 w-1.5", markerColorClass)}
      />
      <div className="min-w-0 flex-1 pb-0.5">
        {item.kind === "thinking" ? (
          <ThoughtActivity
            activity={item}
            variant={variant}
            thoughtsDefaultOpen={thoughtsDefaultOpen}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {item.kind === "tool" ? (
          <ToolActivity
            activity={item}
            variant={variant}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {item.kind === "tool_group" ? (
          <ToolGroupActivity
            activity={item}
            variant={variant}
            toolGroupsDefaultOpen={toolGroupsDefaultOpen}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {item.kind === "permission" ? (
          item.status === "pending" ? (
            <div className={cn(
              "rounded border px-2 py-1.5",
              variant === "native"
                ? "border-amber-500/35 bg-amber-500/10"
                : "border-amber-500/25 bg-amber-500/10 dark:border-amber-400/20 dark:bg-[rgba(96,67,22,0.34)]",
            )}>
              <div className={cn("break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-title-size)] font-semibold tracking-tight", variant === "native" ? "text-amber-800 dark:text-amber-300" : "text-amber-800 dark:text-amber-100")}>{item.title}</div>
              {item.detail ? (
                <p className={cn("mt-0.5 break-words [overflow-wrap:anywhere] font-mono text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-amber-900/85 dark:text-amber-100/85" : "text-amber-900/85 dark:text-amber-50/85")}>{item.detail}</p>
              ) : null}
              {item.text ? (
                <p className={cn("mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-amber-900/75 dark:text-amber-100/75" : "text-amber-900/75 dark:text-amber-50/75")}>{item.text}</p>
              ) : null}
            </div>
          ) : (
            <div className="py-0.5">
              <div className={cn("break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-title-size)] font-medium", variant === "native" ? "text-foreground/80 dark:text-zinc-300" : "text-foreground/80 dark:text-zinc-300")}>{item.title}</div>
              {item.detail ? (
                <p className={cn("mt-0.5 break-words [overflow-wrap:anywhere] font-mono text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-500")}>{item.detail}</p>
              ) : null}
              {item.text ? (
                <p className={cn("mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-500")}>{item.text}</p>
              ) : null}
            </div>
          )
        ) : null}
      </div>
    </div>
  );
}

function WorkSummaryActivity({
  activity,
  variant,
  thoughtsDefaultOpen,
  toolGroupsDefaultOpen,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: Extract<AgentActivityItem, { kind: "work_summary" }>;
  variant: "terminal" | "native";
  thoughtsDefaultOpen: boolean;
  toolGroupsDefaultOpen: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const openOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.workSummaryOpenById[activity.id], [activity.id]),
  );
  const open = openOverride ?? false;
  const nestedItems = activity.items.filter(
    (item): item is Extract<AgentActivityItem, { kind: "thinking" | "tool" | "tool_group" | "permission" }> =>
      item.kind === "thinking" || item.kind === "tool" || item.kind === "tool_group" || item.kind === "permission",
  );

  return (
    // No `space-y` here: the reveal panel below collapses to zero height when
    // closed, but a sibling margin would still be paid, leaving a sliver of
    // dead space under every collapsed "Worked for …" row. The gap belongs
    // inside the panel (see `pt-2`), where the clip removes it too.
    <div>
      <button
        type="button"
        className="group/work-summary flex w-full items-center gap-1.5 text-left"
        onClick={() => terminalUiManager.setWorkSummaryOpen(activity.id, !open)}
        aria-expanded={open}
      >
        <span className={cn(
          "shrink-0 text-[length:var(--terminal-thought-label-size)] font-semibold tracking-tight",
          variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-400",
        )}>
          {activity.inProgress ? "Working" : `Worked for ${formatWorkDuration(activity.durationMs)}`}
        </span>
        {activity.inProgress ? <ThinkingDots variant={variant} /> : null}
        <ChevronDown
          className={cn(
            "h-3 w-3 shrink-0 transition-transform duration-200 ease-out",
            open && "rotate-180",
            variant === "native"
              ? "text-muted-foreground group-hover/work-summary:text-foreground"
              : "text-muted-foreground group-hover/work-summary:text-foreground dark:text-zinc-500 dark:group-hover/work-summary:text-zinc-300",
          )}
          aria-hidden="true"
        />
      </button>
      <div
        className={cn(TERMINAL_REVEAL_CLASS, open ? TERMINAL_REVEAL_OPEN_CLASS : TERMINAL_REVEAL_CLOSED_CLASS)}
        aria-hidden={!open}
      >
        <div className="min-h-0 overflow-hidden">
          <div className="flex flex-col gap-2 pb-0.5 pt-2">
            {nestedItems.map((item, index) => (
              <WorkSummaryNestedItem
                key={item.id}
                item={item}
                isFirst={index === 0}
                isLast={index === nestedItems.length - 1}
                variant={variant}
                thoughtsDefaultOpen={thoughtsDefaultOpen}
                toolGroupsDefaultOpen={toolGroupsDefaultOpen}
                projectRoot={projectRoot}
                onOpenProjectFile={onOpenProjectFile}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function ProtocolActivityContent({
  activity,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: Extract<AgentActivityItem, { kind: "protocol" }>;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  const raw = typeof activity.raw === "object" && activity.raw !== null
    ? activity.raw as Record<string, unknown>
    : null;
  const content = raw && typeof raw.content === "object" && raw.content !== null
    ? raw.content as Record<string, unknown>
    : null;

  const workerContentReference = content
    && typeof content.omniWorkerContent === "object"
    && content.omniWorkerContent !== null
    ? content.omniWorkerContent as Record<string, unknown>
    : null;
  if (
    activity.protocolType === "content"
    && content?.type === "image"
    && typeof workerContentReference?.workerId === "string"
    && typeof workerContentReference.entryId === "string"
  ) {
    return <WorkerEntryContentImage reference={{
      workerId: workerContentReference.workerId,
      entryId: workerContentReference.entryId,
    }} />;
  }

  if (activity.protocolType === "content" && content?.type === "image" && typeof content.data === "string") {
    const mimeType = typeof content.mimeType === "string" ? content.mimeType : "image/png";
    return (
      <img
        src={`data:${mimeType};base64,${content.data}`}
        alt={t("terminal.protocol.content")}
        width={960}
        height={640}
        className="mt-2 max-h-[32rem] w-auto max-w-full rounded-lg border border-border object-contain"
      />
    );
  }
  if (activity.protocolType === "content" && content?.type === "audio" && typeof content.data === "string") {
    const mimeType = typeof content.mimeType === "string" ? content.mimeType : "audio/mpeg";
    return <audio aria-label={t("terminal.protocol.content")} className="mt-2 w-full" controls src={`data:${mimeType};base64,${content.data}`} />;
  }
  if (activity.protocolType === "content" && content?.type === "terminal") {
    const output = typeof content.output === "string" ? content.output : activity.text;
    return <pre className="mt-2 max-h-80 overflow-auto touch-pan-y touch-pinch-zoom lg:touch-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border bg-background p-3 font-mono text-xs">{output}</pre>;
  }
  if (activity.protocolType === "content" && content?.type === "resource_link") {
    const uri = typeof content.uri === "string" ? content.uri : activity.text;
    const name = typeof content.name === "string" ? content.name : uri;
    return /^https?:\/\//i.test(uri)
      ? <a href={uri} target="_blank" rel="noreferrer noopener" className="mt-1 block break-all font-mono text-xs text-sky-700 underline dark:text-sky-300">{name}</a>
      : <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{name}{name !== uri ? ` — ${uri}` : ""}</p>;
  }
  if (activity.protocolType === "content" && content?.type === "resource") {
    const resource = typeof content.resource === "object" && content.resource !== null
      ? content.resource as Record<string, unknown>
      : null;
    const resourceText = typeof resource?.text === "string" ? resource.text : activity.text;
    return <pre className="mt-2 max-h-80 overflow-auto touch-pan-y touch-pinch-zoom lg:touch-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border bg-muted/30 p-3 text-xs">{resourceText}</pre>;
  }
  if (activity.protocolType === "plan" || activity.protocolType === "plan_update") {
    return (
      <MarkdownContent
        content={activity.text}
        projectRoot={projectRoot}
        onOpenProjectFile={onOpenProjectFile}
        className="mt-1 text-sm leading-6 text-foreground"
      />
    );
  }
  return activity.text ? <p className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm leading-6 text-muted-foreground">{activity.text}</p> : null;
}

function WorkerEntryContentImage({
  reference,
  alt = t("terminal.protocol.content"),
  className = "mt-2 max-h-[32rem] w-auto max-w-full rounded-lg border border-border object-contain",
  openable = false,
}: {
  reference: WorkerEntryContentReference;
  alt?: string;
  className?: string;
  openable?: boolean;
}) {
  const content = useWorkerEntryContent(reference);
  if (content.status === "error") {
    return (
      <p className="mt-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive" role="alert">
        {t("terminal.protocol.contentUnavailable", { error: content.error ?? "" })}
      </p>
    );
  }
  if (!content.url) {
    return (
      <div
        className="mt-2 h-40 w-full max-w-2xl animate-pulse rounded-lg border border-border bg-muted/30"
        role="status"
        aria-label={t("terminal.protocol.content")}
      />
    );
  }
  const image = (
    <img
      src={content.url}
      alt={alt}
      width={960}
      height={640}
      className={className}
    />
  );
  return openable ? (
    <a
      href={content.url}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={t("terminal.images.openFullSize", { image: alt })}
      title={t("terminal.images.openFullSize", { image: alt })}
      className="group/image relative block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {image}
      <span className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/20 bg-black/55 text-white opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-visible/image:opacity-100">
        <ExternalLink className="h-4 w-4" aria-hidden="true" />
      </span>
    </a>
  ) : image;
}

function GeneratedImageMedia({ image, label }: { image: GeneratedImageItem; label: string }) {
  const imageClassName = "mx-auto block max-h-[34rem] min-h-48 w-auto max-w-full object-contain sm:min-h-64";
  if (image.reference) {
    return (
      <WorkerEntryContentImage
        reference={image.reference}
        alt={label}
        className={imageClassName}
        openable
      />
    );
  }
  if (!image.data) {
    return (
      <p className="px-4 py-16 text-center text-sm text-destructive" role="alert">
        {t("terminal.protocol.contentUnavailable", { error: t("terminal.images.missingData") })}
      </p>
    );
  }

  const source = `data:${image.mimeType};base64,${image.data}`;
  return (
    <a
      href={source}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={t("terminal.images.openFullSize", { image: label })}
      title={t("terminal.images.openFullSize", { image: label })}
      className="group/image relative block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <img src={source} alt={label} width={960} height={640} className={imageClassName} />
      <span className="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-full border border-white/20 bg-black/55 text-white opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-hover/image:opacity-100 group-focus-visible/image:opacity-100">
        <ExternalLink className="h-4 w-4" aria-hidden="true" />
      </span>
    </a>
  );
}

function GeneratedImagesCarousel({ activity }: { activity: GeneratedImagesActivity }) {
  const selectedOverride = useManagerSelector(
    terminalUiManager,
    useCallback((state) => state.generatedImageIndexByGalleryId[activity.id], [activity.id]),
  );
  const selectedIndex = Math.min(selectedOverride ?? 0, activity.images.length - 1);
  const selectedImage = activity.images[selectedIndex];
  if (!selectedImage) {
    return null;
  }

  // Only claim generation when every image in the turn actually came from an
  // image-generating tool; screenshots and other read-back files are just
  // images.
  const title = activity.images.every((image) => image.generated)
    ? t("terminal.images.generatedTitle")
    : t("terminal.images.title");
  const imageLabel = selectedImage.name
    ?? t("terminal.images.imageLabel", { number: selectedIndex + 1 });
  const selectImage = (index: number) => terminalUiManager.setGeneratedImageIndex(
    activity.id,
    index,
    activity.images.length,
  );

  return (
    <section
      className="overflow-hidden rounded-2xl border border-border/80 bg-card shadow-sm dark:border-white/10 dark:bg-[#111317]"
      aria-label={title}
    >
      <div className="flex items-center justify-between gap-3 border-b border-border/70 px-3.5 py-2.5 dark:border-white/10">
        <h3 className="text-sm font-semibold tracking-tight text-foreground">
          {title}
        </h3>
        <span className="font-mono text-xs text-muted-foreground" aria-live="polite">
          {t("terminal.images.position", {
            number: selectedIndex + 1,
            count: activity.images.length,
          })}
        </span>
      </div>
      <div className="relative bg-muted/25 p-2 dark:bg-black/25 sm:p-3">
        <GeneratedImageMedia image={selectedImage} label={imageLabel} />
        {activity.images.length > 1 ? (
          <>
            <button
              type="button"
              className="absolute left-4 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-black/60 text-white shadow-sm backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 disabled:cursor-not-allowed disabled:opacity-35"
              onClick={() => selectImage(selectedIndex - 1)}
              disabled={selectedIndex === 0}
              aria-label={t("terminal.images.previous")}
              title={t("terminal.images.previous")}
            >
              <ChevronLeft className="h-5 w-5" aria-hidden="true" />
            </button>
            <button
              type="button"
              className="absolute right-4 top-1/2 inline-flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-full border border-white/20 bg-black/60 text-white shadow-sm backdrop-blur-sm transition-colors hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 disabled:cursor-not-allowed disabled:opacity-35"
              onClick={() => selectImage(selectedIndex + 1)}
              disabled={selectedIndex === activity.images.length - 1}
              aria-label={t("terminal.images.next")}
              title={t("terminal.images.next")}
            >
              <ChevronRight className="h-5 w-5" aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center justify-center gap-1.5 border-t border-border/70 px-3 py-2.5 dark:border-white/10">
        {activity.images.map((image, index) => {
          const label = image.name ?? t("terminal.images.imageLabel", { number: index + 1 });
          const selected = index === selectedIndex;
          return (
            <button
              key={image.id}
              type="button"
              className={cn(
                "max-w-[12rem] truncate rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                selected
                  ? "border-foreground/20 bg-foreground text-background"
                  : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground dark:border-white/10 dark:bg-white/5",
              )}
              onClick={() => selectImage(index)}
              aria-pressed={selected}
              aria-label={label}
            >
              {label}
            </button>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Touch-only stand-in for the hover toolbar on assistant messages. Phones never
 * hover, so the overlay stayed invisible and untappable there; this puts copy,
 * the message actions, and the model/time behind one button overlaid on the
 * message's bottom-right corner, so it costs no row of its own.
 *
 * Deliberately not an ellipsis: a "…" under the last line of an agent message
 * reads as "the model is still typing" or "the reply was cut off".
 */
function AssistantMessageTouchMenu({
  actions,
  metaLabel,
  copied,
  onCopy,
}: {
  actions: TerminalUserMessageAction[];
  metaLabel: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="pointer-events-none absolute bottom-0 right-0 z-10 hidden items-center gap-1 text-muted-foreground/70 touch:flex">
      {copied ? (
        <span
          role="status"
          aria-live="polite"
          className="pointer-events-none whitespace-nowrap rounded-md border border-border/70 bg-popover px-2 py-1 text-[11px] font-medium leading-none text-popover-foreground shadow-sm"
        >
          {t("conversation.message.copiedNotice")}
        </span>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={t("conversation.message.actionsAria")}
          title={t("conversation.message.actionsAria")}
          className="pointer-events-auto inline-flex h-8 w-8 items-center justify-center rounded-md bg-background/80 shadow-sm backdrop-blur-[2px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-muted data-popup-open:text-foreground"
        >
          <Menu className="h-4 w-4" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top">
          {metaLabel ? (
            <DropdownMenuLabel className="whitespace-nowrap font-normal tabular-nums">{metaLabel}</DropdownMenuLabel>
          ) : null}
          <DropdownMenuItem className="min-h-10 cursor-pointer" onClick={onCopy}>
            <Copy className="h-4 w-4" aria-hidden="true" />
            {t("conversation.message.copyAria")}
          </DropdownMenuItem>
          {actions.map((action) => (
            action.menuItems?.length ? (
              <DropdownMenuSub key={action.label}>
                <DropdownMenuSubTrigger className="min-h-10 cursor-pointer" disabled={action.disabled}>
                  <span className="inline-flex h-4 w-4 items-center justify-center">{action.icon}</span>
                  {action.label}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {action.menuItems.map((item) => (
                    <DropdownMenuItem
                      key={item.label}
                      className="min-h-10 cursor-pointer whitespace-nowrap"
                      disabled={item.disabled}
                      onClick={item.onClick}
                    >
                      <span className="inline-flex h-4 w-4 items-center justify-center">{item.icon}</span>
                      {item.label}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            ) : (
              <DropdownMenuItem
                key={action.label}
                className="min-h-10 cursor-pointer"
                disabled={action.disabled}
                onClick={action.onClick}
              >
                <span className="inline-flex h-4 w-4 items-center justify-center">{action.icon}</span>
                {action.label}
              </DropdownMenuItem>
            )
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * Memoized: this is the per-entry component, rendered once for every item in
 * the transcript. Combined with the per-id `terminalUiManager` selectors above
 * and the memoized `MarkdownContent`, a single streamed entry now re-renders
 * only the rows whose own props changed, instead of every row re-running its
 * markdown and diff parsing.
 *
 * The props are all scalars, stable callbacks, or entries from Terminal's
 * memoized `activity` array, so the shallow comparison is meaningful.
 */
function MessageActionMenu({
  action,
  menuItems,
  align = "end",
}: {
  action: TerminalUserMessageAction;
  menuItems: TerminalUserMessageActionItem[];
  align?: "start" | "end";
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={action.label}
        title={action.title ?? action.label}
        disabled={action.disabled}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
      >
        {action.icon}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align}>
        {menuItems.map((item) => (
          <DropdownMenuItem
            key={item.label}
            className="cursor-pointer whitespace-nowrap"
            disabled={item.disabled}
            onClick={item.onClick}
          >
            <span className="mr-2 inline-flex h-4 w-4 items-center justify-center">{item.icon}</span>
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const ActivityRow = memo(function ActivityRow({
  activity,
  connectorExtendsAfter = false,
  connectorExtendsBefore = false,
  variant,
  editingUserMessageId = null,
  editingUserMessageValue = "",
  isEditingUserMessageSaving = false,
  conversationMessageTextSize = false,
  onEditingUserMessageValueChange,
  onCancelEditingUserMessage,
  onSaveEditedUserMessage,
  getAssistantMessageActions,
  thoughtsDefaultOpen,
  toolGroupsDefaultOpen,
  projectRoot,
  onOpenProjectFile,
}: {
  activity: TerminalActivityItem;
  connectorExtendsAfter?: boolean;
  connectorExtendsBefore?: boolean;
  variant: "terminal" | "native";
  editingUserMessageId?: string | null;
  editingUserMessageValue?: string;
  isEditingUserMessageSaving?: boolean;
  conversationMessageTextSize?: boolean;
  onEditingUserMessageValueChange?: (value: string) => void;
  onCancelEditingUserMessage?: () => void;
  onSaveEditedUserMessage?: (messageId: string) => void;
  getAssistantMessageActions?: (message: TerminalAssistantMessage) => TerminalUserMessageAction[];
  thoughtsDefaultOpen: boolean;
  toolGroupsDefaultOpen: boolean;
  projectRoot?: string | null;
  onOpenProjectFile?: (file: ProjectFileReference) => void;
}) {
  useI18nSnapshot();
  // Narrowed to "the copied id, but only if it is one of THIS row's ids".
  // Every ActivityRow subscribes here, so selecting the raw id re-rendered the
  // whole transcript whenever any single message was copied. Non-matching rows
  // now select a stable `null` and are skipped.
  const rowAgentMessageId = activity.id;
  const rowUserMessageId = "messageId" in activity ? activity.messageId : undefined;
  const copiedIdForThisRow = useManagerSelector(
    conversationCopyNoticeManager,
    useCallback((state) => {
      const copied = state.copiedMessageId;
      if (copied == null) {
        return null;
      }
      return copied === rowAgentMessageId || copied === rowUserMessageId ? copied : null;
    }, [rowAgentMessageId, rowUserMessageId]),
  );

  const copyAgentMessage = async (content: string, messageId: string) => {
    try {
      await navigator.clipboard.writeText(content);
      conversationCopyNoticeManager.showCopiedMessage(messageId);
    } catch (error) {
      console.error("Copy message failed:", error);
    }
  };

  const modelAttributionLabel = activity.kind === "message"
    ? formatMessageModelAttribution(activity.model, activity.effort)
    : null;
  const messageTimeLabel = activity.kind === "message"
    ? formatMessageTime(activity.timestamp)
    : "";
  // A live fallback bubble has no stream entry behind it to act on.
  const assistantMessageActions = activity.kind === "message" && !activity.live && activity.text.trim()
    ? getAssistantMessageActions?.({ id: activity.id, content: activity.text }) ?? []
    : [];

  if (activity.kind === "user_message") {
    const isEditing = activity.messageId === editingUserMessageId
      && onEditingUserMessageValueChange
      && onCancelEditingUserMessage
      && onSaveEditedUserMessage;

    return (
      <div className="relative z-10 flex w-full flex-col items-end">
        {isEditing ? (
          <UserMessageEditForm
            messageId={activity.messageId}
            value={editingUserMessageValue}
            isSaving={isEditingUserMessageSaving}
            conversationMessageTextSize={conversationMessageTextSize}
            onValueChange={onEditingUserMessageValueChange}
            onCancel={onCancelEditingUserMessage}
            onSave={onSaveEditedUserMessage}
          />
        ) : (
          <div data-sending={activity.sending ? "true" : undefined} className={cn(
            "max-w-[min(72ch,calc(100%-1rem))] overflow-hidden rounded-[1.55rem] bg-[#f3f3f3] px-5 py-3.5 text-[#202124] dark:bg-[#3a3a3a] dark:text-[#d8d8d8] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.03)] sm:max-w-[min(78ch,calc(100%-1.5rem))]",
            conversationMessageTextSize
              ? "text-sm leading-6"
              : "text-[length:var(--terminal-message-size)] leading-[1.55]",
            activity.sending && "opacity-70",
          )}>
            {activity.text ? <p className="max-w-none whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{activity.text}</p> : null}
            {activity.attachments.length > 0 ? <UserMessageAttachments attachments={activity.attachments} /> : null}
          </div>
        )}
        {!isEditing && activity.actions.length > 0 ? (
          <div className="mt-1 flex items-center justify-end gap-1 pr-1 text-muted-foreground/70">
            {activity.actions.map((action) => {
              const showCopiedNotice = action.feedback === "copy-message" && copiedIdForThisRow === activity.messageId;

              return action.menuItems?.length ? (
                <MessageActionMenu key={action.label} action={action} menuItems={action.menuItems} />
              ) : (
                <span key={action.label} className="relative inline-flex flex-col items-center">
                  <button
                    type="button"
                    aria-label={action.label}
                    title={action.title ?? action.label}
                    disabled={action.disabled}
                    onClick={action.onClick}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {action.icon}
                  </button>
                  {showCopiedNotice ? (
                    <span
                      role="status"
                      aria-live="polite"
                      className="pointer-events-none absolute top-full z-20 mt-1 whitespace-nowrap rounded-md border border-border/70 bg-popover px-2 py-1 text-[11px] font-medium leading-none text-popover-foreground shadow-sm"
                    >
                      {t("conversation.message.copiedNotice")}
                    </span>
                  ) : null}
                </span>
              );
            })}
          </div>
        ) : null}
      </div>
    );
  }

  if (activity.kind === "pending_assistant") {
    return (
      <div className="relative z-10 mt-3 flex w-full justify-start px-1" aria-live="polite">
        <PendingAssistantActivity status={activity.status} />
      </div>
    );
  }

  const running = activity.kind === "thinking" || activity.kind === "work_summary"
    ? activity.inProgress
    : (activity.kind === "tool" || activity.kind === "tool_group") && isRunningActivityStatus(activity.status);
  const markerTone = activity.kind === "generated_images"
    ? "tool"
    : activity.kind === "tool" || activity.kind === "tool_group"
      ? isErrorActivityStatus(activity.status) ? "error" : "tool"
    : activity.kind === "permission"
      ? "permission"
    : "thought";

  return (
    <div className={timelineRowClass("gap-3", connectorExtendsAfter)}>
      <TimelineMarker
        running={running}
        tone={markerTone}
        variant={variant}
        before={connectorExtendsBefore}
        after={connectorExtendsAfter}
      />
      <div className="min-w-0 flex-1">
        {activity.kind === "message" ? (
          <div className="relative group/agent-message">
            <MarkdownContent
              content={activity.text}
              projectRoot={projectRoot}
              onOpenProjectFile={onOpenProjectFile}
              className={cn(
                conversationMessageTextSize
                  ? "text-sm leading-6"
                  : "text-[length:var(--terminal-message-size)] leading-[1.55]",
                variant === "native"
                  ? "text-foreground"
                  : "text-foreground [&_blockquote]:border-border/70 [&_blockquote]:bg-muted/30 [&_blockquote]:text-muted-foreground [&_code]:bg-muted/70 [&_code]:text-inherit [&_h3]:text-inherit [&_h4]:text-inherit [&_pre]:border-border/70 [&_pre]:bg-muted/30 [&_pre]:text-inherit [&_strong]:text-inherit dark:text-zinc-100/95 dark:[&_blockquote]:border-white/10 dark:[&_blockquote]:bg-white/5 dark:[&_blockquote]:text-zinc-300 dark:[&_code]:bg-white/10 dark:[&_pre]:border-white/10 dark:[&_pre]:bg-white/5",
              )}
            />
            {activity.text.trim() ? (
              // Overlaid, not stacked. As an in-flow row this reserved
              // mt-1 + h-6 = 28px of blank, non-interactive space under every
              // single assistant message — `opacity-0` hides a control but
              // never takes it out of layout — which read as unexplained gaps
              // between the transcript's rows. Absolute positioning keeps the
              // button exactly where it was on hover while costing no height,
              // and `pointer-events` stay off until it is actually revealed so
              // the corner never eats a click or a text selection.
              //
              // Narrow viewports pin it to the left instead: the right corner
              // is where a thumb rests and where the composer's own controls
              // sit, so the bottom-right overlay was the hardest thing on the
              // screen to hit deliberately.
              //
              // Touch screens never fire `group-hover`, so there the overlay
              // is dropped for the always-visible touch menu below.
              <div className="pointer-events-none absolute bottom-0 left-0 z-10 flex items-center text-muted-foreground/70 touch:hidden sm:left-auto sm:right-0">
                <span className={cn(
                  "pointer-events-none relative inline-flex items-center gap-1 rounded-md bg-background/80 opacity-0 shadow-sm backdrop-blur-[2px] transition-opacity focus-within:pointer-events-auto focus-within:opacity-100 group-hover/agent-message:pointer-events-auto group-hover/agent-message:opacity-100",
                  (modelAttributionLabel || messageTimeLabel) && "pr-1.5",
                )}>
                  <button
                    type="button"
                    aria-label={t("conversation.message.copyAria")}
                    title={t("conversation.message.copyAria")}
                    onClick={() => void copyAgentMessage(activity.text, activity.id)}
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Copy className="h-4 w-4" />
                  </button>
                  {assistantMessageActions.map((action) => (
                    action.menuItems?.length ? (
                      <MessageActionMenu key={action.label} action={action} menuItems={action.menuItems} align="start" />
                    ) : (
                      <button
                        key={action.label}
                        type="button"
                        aria-label={action.label}
                        title={action.title ?? action.label}
                        disabled={action.disabled}
                        onClick={action.onClick}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {action.icon}
                      </button>
                    )
                  ))}
                  {modelAttributionLabel ? (
                    <span className="whitespace-nowrap text-[11px] font-medium leading-none">
                      {modelAttributionLabel}
                    </span>
                  ) : null}
                  {messageTimeLabel ? (
                    <time dateTime={activity.timestamp} className="whitespace-nowrap text-[11px] leading-none tabular-nums">
                      {messageTimeLabel}
                    </time>
                  ) : null}
                  {copiedIdForThisRow === activity.id ? (
                    <span
                      role="status"
                      aria-live="polite"
                      className="pointer-events-none absolute left-0 top-full z-20 mt-1 whitespace-nowrap rounded-md border border-border/70 bg-popover px-2 py-1 text-[11px] font-medium leading-none text-popover-foreground shadow-sm"
                    >
                      {t("conversation.message.copiedNotice")}
                    </span>
                  ) : null}
                </span>
              </div>
            ) : null}
            {activity.text.trim() ? (
              <AssistantMessageTouchMenu
                actions={assistantMessageActions}
                metaLabel={[modelAttributionLabel, messageTimeLabel].filter(Boolean).join(" · ")}
                copied={copiedIdForThisRow === activity.id}
                onCopy={() => void copyAgentMessage(activity.text, activity.id)}
              />
            ) : null}
          </div>
        ) : null}
        {activity.kind === "agent_communication" ? (
          <AgentCommunicationCard communication={activity} direction="incoming"
            projectRoot={projectRoot} onOpenProjectFile={onOpenProjectFile}
            details={activity.raw ? <pre>{JSON.stringify(activity.raw, null, 2)}</pre> : undefined} />
        ) : null}
        {activity.kind === "thinking" ? (
          <ThoughtActivity
            activity={activity}
            variant={variant}
            thoughtsDefaultOpen={thoughtsDefaultOpen}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {activity.kind === "tool" ? (
          <ToolActivity
            activity={activity}
            variant={variant}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {activity.kind === "tool_group" ? (
          <ToolGroupActivity
            activity={activity}
            variant={variant}
            toolGroupsDefaultOpen={toolGroupsDefaultOpen}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {activity.kind === "work_summary" ? (
          <WorkSummaryActivity
            activity={activity}
            variant={variant}
            thoughtsDefaultOpen={thoughtsDefaultOpen}
            toolGroupsDefaultOpen={toolGroupsDefaultOpen}
            projectRoot={projectRoot}
            onOpenProjectFile={onOpenProjectFile}
          />
        ) : null}
        {activity.kind === "generated_images" ? (
          <GeneratedImagesCarousel activity={activity} />
        ) : null}
        {activity.kind === "permission" ? (
          activity.status === "pending" ? (
            <div className={cn(
              "rounded-[0.85rem] border px-2.5 py-2",
              variant === "native"
                ? "border-amber-500/25 bg-amber-500/8"
                : "border-amber-500/25 bg-amber-500/10 dark:border-amber-400/20 dark:bg-[rgba(96,67,22,0.34)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.02)]",
            )}>
              <div className={cn("break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-title-size)] font-semibold tracking-tight", variant === "native" ? "text-amber-800 dark:text-amber-300" : "text-amber-800 dark:text-amber-100")}>{t(activity.title)}</div>
              {activity.detail ? (
                <p className={cn("mt-0.5 break-words [overflow-wrap:anywhere] font-mono text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-amber-900/85 dark:text-amber-100/85" : "text-amber-900/85 dark:text-amber-50/85")}>{t("terminal.permission.for", { detail: activity.detail })}</p>
              ) : null}
              {activity.text ? (
                <p className={cn("mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-amber-900/75 dark:text-amber-100/75" : "text-amber-900/75 dark:text-amber-50/75")}>{activity.text}</p>
              ) : null}
            </div>
          ) : (
            <div className="py-0.5">
              <div className={cn("break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-title-size)] font-medium", variant === "native" ? "text-foreground/80 dark:text-zinc-300" : "text-foreground/80 dark:text-zinc-300")}>{t(activity.title)}</div>
              {activity.detail ? (
                <p className={cn("mt-0.5 break-words [overflow-wrap:anywhere] font-mono text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-500")}>{t("terminal.permission.for", { detail: activity.detail })}</p>
              ) : null}
              {activity.text ? (
                <p className={cn("mt-0.5 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-[length:var(--terminal-permission-text-size)] leading-[1.45]", variant === "native" ? "text-muted-foreground" : "text-muted-foreground dark:text-zinc-500")}>{activity.text}</p>
              ) : null}
            </div>
          )
        ) : null}
        {activity.kind === "protocol" ? (
          <div className="rounded-xl border border-border bg-muted/20 px-3 py-2.5">
            <div className="text-xs font-semibold text-foreground">{t(activity.title)}</div>
            <ProtocolActivityContent
              activity={activity}
              projectRoot={projectRoot}
              onOpenProjectFile={onOpenProjectFile}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
});

export function Terminal({
  agent,
  userMessages = [],
  entries,
  workerId,
  multiWorkerOrdering,
  allowUserMessageFallback = false,
  ungatedUserMessageIds,
  sendingUserMessageIds,
  getUserMessageActions,
  getAssistantMessageActions,
  editingUserMessageId = null,
  editingUserMessageValue = "",
  isEditingUserMessageSaving = false,
  onEditingUserMessageValueChange,
  onCancelEditingUserMessage,
  onSaveEditedUserMessage,
  hasMoreHistory = false,
  onRequestMoreHistory,
  variant = "terminal",
  textSizeScope = "terminal",
  conversationMessageTextSize = false,
  className,
  showTextSizeControl = true,
  showPendingAssistantIndicator = false,
  pendingAssistantStatus = "thinking",
  activityFilter,
  thoughtsDefaultOpen: thoughtsDefaultOpenProp = false,
  toolGroupsDefaultOpen = false,
  emptyState,
  isLoading = false,
  projectRoot,
  onOpenProjectFile: handleProjectFileReferenceClick,
  scrollAnchorKey = null,
  summarizeWorkBlocks = false,
  planSurfaceOwner,
}: TerminalProps) {
  useI18nSnapshot();
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const shouldFollowLatestRef = useRef(true);
  const previousScrollTopRef = useRef(0);
  const previousActivityVersionRef = useRef<string | null>(null);
  const previousScrollAnchorKeyRef = useRef<string | null>(null);
  const hasPositionedFirstActivityRef = useRef(false);
  const firstActivityIdRef = useRef<string | null>(null);
  // `scrollHeight` as of the last commit, so a prepend can be measured by how
  // much taller the content got.
  const previousScrollHeightRef = useRef(0);
  const { conversationTextSize, terminalTextSize, alwaysExpandThoughts } = useManagerSnapshot(appearancePreferencesManager);
  const thoughtsDefaultOpen = thoughtsDefaultOpenProp || alwaysExpandThoughts;
  const suppressAcceptedPlanRows = Boolean(
    planSurfaceOwner?.ready
      && planSurfaceOwner.ownsWidget
      && planSurfaceOwner.suppressAcceptedPlanRows
      && planSurfaceOwner.runId
      && planSurfaceOwner.workerId,
  );

  // Identity cache for the activity list. Read and written inside the memo
  // below so unchanged rows keep the object they were last rendered with.
  const previousActivityRef = useRef<TerminalActivityItemWithOrder[] | null>(null);

  const activity = useMemo(() => {
    // When the unified worker stream provides actual `entries`, the legacy
    // `agent` / `userMessages` props are ignored. Split the entries by
    // type and route them through the same renderers — bridge-typed
    // entries feed `buildAgentOutputActivity`, server-produced
    // user_input/supervisor_input entries become user-message
    // activity items, and visible lifecycle/system entries fall
    // through to the agent activity builder as plain messages.
    const usingUnifiedStream = Array.isArray(entries) && entries.length > 0;
    const visibleEntries = usingUnifiedStream
      ? dropResolvedAuthFailureEntries((entries ?? []).filter((entry) => shouldRenderUnifiedStreamEntry(entry, suppressAcceptedPlanRows)))
      : undefined;
    const bridgeEntries = usingUnifiedStream
      ? (visibleEntries ?? [])
        .flatMap((entry) => {
          if (
            entry.type === "message"
            || ((entry.type === "usage" || entry.type === "user_input") && Boolean(incomingAgentCommunication(entry.type, entry.text, entry.raw)))
            || entry.type === "session_message"
            || entry.type === "user_message_chunk"
            || entry.type === "thought"
            || entry.type === "tool_call"
            || entry.type === "tool_call_update"
            || entry.type === "permission"
            || entry.type === "agent_content"
          ) {
            if (isGeneratedImageEntry(entry)) {
              return [];
            }
            return [entry as unknown as AgentOutputEntry];
          }
          if (entry.type === "system_note" || entry.type === "lifecycle") {
            return [{
              id: entry.id,
              type: "message",
              text: entry.text,
              timestamp: entry.timestamp,
              raw: entry.raw,
            } satisfies AgentOutputEntry];
          }
          return [];
        })
      : agent?.outputEntries;
    const seqByActivityId = new Map<string, number>();
    if (usingUnifiedStream) {
      for (const entry of visibleEntries ?? []) {
        if (typeof entry.seq !== "number") {
          continue;
        }
        if (!seqByActivityId.has(entry.id)) {
          seqByActivityId.set(entry.id, entry.seq);
        }
        if (entry.toolCallId) {
          const previousSeq = seqByActivityId.get(entry.toolCallId) ?? entry.seq;
          seqByActivityId.set(entry.toolCallId, Math.min(previousSeq, entry.seq));
        }
      }
    }
    // `config_option` rows never reach `buildAgentOutputActivity` on the
    // unified path — they are protocol metadata, not conversation — so the
    // attribution is read off the entries themselves and stamped onto the
    // message items afterwards.
    const modelAttributionByEntryId = buildMessageModelAttribution(
      usingUnifiedStream ? visibleEntries ?? [] : agent?.outputEntries ?? [],
      {
        workerId: workerId ?? null,
        model: agent?.effectiveModel ?? null,
        effort: agent?.effectiveEffort ?? null,
      },
    );
    const agentActivity: TerminalActivityItemWithOrder[] = buildAgentOutputActivity({
      outputEntries: bridgeEntries,
      state: usingUnifiedStream ? "idle" : agent?.state,
      currentText: usingUnifiedStream ? "" : agent?.currentText,
      lastText: usingUnifiedStream ? "" : agent?.lastText,
      displayText: usingUnifiedStream ? "" : agent?.displayText,
    }).map((item): TerminalActivityItemWithOrder => {
      const attribution = item.kind === "message" ? modelAttributionByEntryId.get(item.id) : undefined;
      const attributed: TerminalActivityItem = item.kind === "message" && attribution
        ? { ...item, model: attribution.model, effort: attribution.effort }
        : item;
      return usingUnifiedStream
        ? { ...attributed, streamSeq: activityStreamSeq(item, seqByActivityId) ?? undefined }
        : attributed;
    });
    const generatedImagesActivity: TerminalActivityItemWithOrder[] = usingUnifiedStream
      ? buildGeneratedImagesActivity(visibleEntries ?? [], workerId)
      : [];
    // `seq` is per-worker, so it only orders a conversation that ran on a
    // single worker; across workers we have to fall back to timestamps.
    //
    // Which rule applies must NOT be read off the entries that happen to be
    // loaded. Only transcript entries carry `workerId`, so a cold conversation
    // looked single-worker (seq order) until the transcript page landed and
    // flipped it to timestamp order, visibly re-shuffling the list under the
    // reader. `multiWorkerOrdering` comes from the run's worker list, which is
    // known before any page is fetched; the entry scan is only a fallback for
    // callers that render a stream without one.
    const entriesArr = (entries ?? []) as unknown as Array<{ workerId?: unknown }>;
    const workerIdsInEntries = new Set<string>();
    for (const entry of entriesArr) {
      if (typeof entry.workerId === "string" && entry.workerId.length > 0) {
        workerIdsInEntries.add(entry.workerId);
      }
    }
    const isMultiWorkerOrdering = multiWorkerOrdering ?? workerIdsInEntries.size > 1;
    const canPlaceFallbackUserMessages = usingUnifiedStream && allowUserMessageFallback;
    // The loaded window is a bounded tail page whenever `hasMoreHistory` is
    // set, and the "already in the stream?" test below can only see the page
    // we hold. A row older than the oldest loaded entry already exists as a
    // `user_input` entry in a page nobody has fetched, so that test says
    // "missing" and the row gets re-injected here with no seq of its own —
    // landing next to whatever entry the window happens to start with. Every
    // such row anchors to that same entry, which is how a whole conversation's
    // user messages ended up stacked above the agent output instead of
    // interleaved with it. They stay hidden until their page loads and brings
    // the real entry, carrying the real seq, with it.
    const oldestLoadedEntryMs = (entries ?? []).reduce((oldest, entry) => {
      const value = activityTimestampMs(entry.timestamp);
      if (value <= 0) {
        return oldest;
      }
      return oldest === 0 ? value : Math.min(oldest, value);
    }, 0);
    const isPlaceableFallbackMessage = (message: TerminalUserMessage) => {
      // A message this client just sent cannot be hiding in an older page.
      if (ungatedUserMessageIds?.has(message.id)) {
        return true;
      }
      if (!canPlaceFallbackUserMessages) {
        return false;
      }
      if (!hasMoreHistory || oldestLoadedEntryMs === 0) {
        return true;
      }
      return activityTimestampMs(message.createdAt) >= oldestLoadedEntryMs;
    };
    const fallbackUserMessages = userMessages
      .filter(isPlaceableFallbackMessage)
      // A peer agent's message renders from its stream entry as communication.
      .filter((message) => !parsePeerMessageEnvelope(message.content))
      .filter((message) => !(entries ?? []).some((entry) => workerEntryMatchesUserMessage(entry, message)));
    // Across workers the seqs come from different counters, so a borrowed one
    // would sort this message against an unrelated sequence. Leave it out and
    // let the timestamp place it.
    const fallbackUserMessageSeqs = isMultiWorkerOrdering
      ? new Map<string, number>()
      : assignFallbackUserMessageSeqs(fallbackUserMessages, entries ?? []);
    const userActivity: TerminalActivityItemWithOrder[] = usingUnifiedStream
      ? [
        ...(visibleEntries ?? [])
          .filter((entry) => entry.type === "supervisor_input" || ((entry.type === "user_input" || entry.type === "user_message_chunk") && !incomingAgentCommunication(entry.type, entry.text, entry.raw)))
          .map((entry) => ({ source: "stream" as const, entry })),
        ...fallbackUserMessages.map((message) => ({ source: "fallback" as const, message })),
      ]
        .map((entry) => {
          if (entry.source === "fallback") {
            const messageSeq = fallbackUserMessageSeqs.get(entry.message.id);
            return {
              id: `user:${entry.message.id}`,
              kind: "user_message" as const,
              messageId: entry.message.id,
              text: entry.message.content,
              timestamp: entry.message.createdAt,
              attachments: entry.message.attachments ?? [],
              streamSeq: messageSeq,
              actions: getUserMessageActions?.(entry.message) ?? [],
              sending: sendingUserMessageIds?.has(entry.message.id) ?? false,
            };
          }

          // Two different questions, two different answers:
          //
          //  - Where does this message belong in the thread? The stream entry
          //    knows: it is the delivery that produced the output around it.
          //    A rewind re-delivers a message with its original `createdAt`
          //    intact, so preferring the database row used to drag the message
          //    back above output it had already been rewound past.
          //  - When did the user send it? The database row, which is what
          //    retry/edit/fork act on.
          //
          // History backfilled into a newer worker's stream is appended with
          // the original `createdAt` as its timestamp, so the two agree there.
          const matchingUserMessage = entry.entry.type === "user_input"
            ? userMessages.find((m) => m.id === entry.entry.id)
            : null;
          const mirroredAttachments = matchingUserMessage?.attachments ?? [];
          const mirroredAttachmentsById = new Map(
            mirroredAttachments.map((attachment) => [attachment.id, attachment]),
          );
          const streamAttachments = entry.entry.attachments ?? [];
          // Stream content and ordering stay authoritative. The message mirror
          // only fills durable attachment resolver metadata omitted by legacy
          // stream rows written before `storagePath` joined the schema.
          const attachments = streamAttachments.length > 0
            ? streamAttachments.map((attachment) => ({
                id: attachment.id,
                kind: attachment.mimeType.startsWith("image/") ? "image" as const : "file" as const,
                name: attachment.filename,
                mimeType: attachment.mimeType,
                size: attachment.sizeBytes,
                storagePath: attachment.storagePath ?? mirroredAttachmentsById.get(attachment.id)?.storagePath,
              }))
            : mirroredAttachments;
          const authoritativeTimestamp = matchingUserMessage?.createdAt ?? entry.entry.timestamp;
          // An in-place edit updates `messages.content` + `editedFromMessageId`
          // immediately (both optimistically and in SQLite), while the old
          // worker's `user_input` stream entry intentionally stays visible
          // until the replacement worker finishes spawning and writes the new
          // copy. Preferring the edited message content closes that gap so the
          // edited wording appears on screen right away.
          const authoritativeText = (
            matchingUserMessage?.editedFromMessageId
            && matchingUserMessage.content.trim().length > 0
          )
            ? matchingUserMessage.content
            : entry.entry.text;

          return {
            id: `user:${entry.entry.id}`,
            kind: "user_message" as const,
            messageId: entry.entry.id,
            text: authoritativeText,
            timestamp: entry.entry.timestamp || authoritativeTimestamp,
            attachments,
            streamSeq: entry.entry.seq,
            actions: entry.entry.type === "user_input" ? getUserMessageActions?.({
              id: entry.entry.id,
              content: authoritativeText,
              createdAt: authoritativeTimestamp,
              attachments,
            }) ?? [] : [],
          };
        })
      : userMessages.map((message) => ({
        id: `user:${message.id}`,
        kind: "user_message",
        messageId: message.id,
        text: message.content,
        timestamp: message.createdAt,
        attachments: message.attachments ?? [],
        actions: getUserMessageActions?.(message) ?? [],
        sending: sendingUserMessageIds?.has(message.id) ?? false,
      }));
    // One message id must render exactly once. A rewind (retry / edit)
    // re-delivers the same message on a new worker, so the same id can exist on
    // two streams — and a transcript recorded before superseded ranges existed
    // still carries both. Two items sharing a React key made the list thrash
    // (rows appearing, disappearing, and jumping position as the two copies
    // sorted apart), so keep the newest delivery and drop the rewound copy.
    const dedupedUserActivity = dedupeUserActivityByMessageId(userActivity);
    const latestActivityTimestamp = [...dedupedUserActivity, ...agentActivity, ...generatedImagesActivity]
      .map((item) => activityTimestampMs(item.timestamp))
      .reduce((latest, timestamp) => Math.max(latest, timestamp), 0);
    const shouldShowPendingAssistantActivity = showPendingAssistantIndicator;
    const pendingAssistantActivity: TerminalActivityItem[] = shouldShowPendingAssistantActivity
      ? [{
          id: "pending-assistant",
          kind: "pending_assistant",
          status: pendingAssistantStatus,
          timestamp: new Date((latestActivityTimestamp || Date.now()) + 1).toISOString(),
        }]
      : [];

    const renderable = [
      ...dedupedUserActivity,
      ...agentActivity,
      ...generatedImagesActivity,
      ...pendingAssistantActivity,
    ];
    // Every item is reduced to fixed scalars before a single comparison runs,
    // so the ordering is a total order and cannot depend on the pairs `sort`
    // visits. `seq` is the authority for a conversation that ran on one
    // worker; across workers the counters are unrelated, so timestamps lead
    // and the borrowed seq only separates items that share one.
    const orderKeys = usingUnifiedStream
      ? assignActivityOrderKeys(renderable, seqByActivityId)
      : new Map<string, number>();
    const sorted = renderable.sort((a, b) => {
      if (isMultiWorkerOrdering || !usingUnifiedStream) {
        const timeDelta = activityTimestampMs(a.timestamp) - activityTimestampMs(b.timestamp);
        if (timeDelta !== 0) {
          return timeDelta;
        }
      }
      const seqDelta = (orderKeys.get(a.id) ?? 0) - (orderKeys.get(b.id) ?? 0);
      if (seqDelta !== 0) {
        return seqDelta;
      }
      const timeDelta = activityTimestampMs(a.timestamp) - activityTimestampMs(b.timestamp);
      if (timeDelta !== 0) {
        return timeDelta;
      }
      return activityKindOrder(a) - activityKindOrder(b) || a.id.localeCompare(b.id);
    });
    const built = summarizeWorkBlocks ? summarizeWorkIntervals(sorted) : sorted;
    // Hand back the previous object for every row whose content is unchanged,
    // so `ActivityRow`'s memo actually holds. Without this a single appended
    // entry re-renders the entire transcript, because the rebuild above
    // allocates a fresh object per row.
    const reconciled = reconcileActivityIdentity(previousActivityRef.current, built);
    previousActivityRef.current = reconciled;
    return reconciled;
  }, [agent, allowUserMessageFallback, entries, getUserMessageActions, hasMoreHistory, multiWorkerOrdering, pendingAssistantStatus, sendingUserMessageIds, showPendingAssistantIndicator, summarizeWorkBlocks, suppressAcceptedPlanRows, ungatedUserMessageIds, userMessages]);
  const filteredActivity = useMemo(
    () => activityFilter ? activity.filter(activityFilter) : activity,
    [activity, activityFilter],
  );
  const effectiveToolGroupsDefaultOpen = useMemo(() => {
    if (toolGroupsDefaultOpen) return true;
    const lastMeaningful = filteredActivity.filter((a) => a.kind !== "pending_assistant").at(-1);
    return lastMeaningful?.kind === "tool_group" && isRunningActivityStatus(lastMeaningful.status);
  }, [filteredActivity, toolGroupsDefaultOpen]);
  const terminalZoomStyle = useMemo(() => (
    textSizeScope === "conversation"
      ? getConversationTerminalTextSizeStyle(conversationTextSize)
      : getTerminalTextSizeStyle(terminalTextSize)
  ), [conversationTextSize, terminalTextSize, textSizeScope]);
  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }

    const scrollContainer = getTerminalScrollElement(container, variant);
    scrollContainerRef.current = scrollContainer;
    previousScrollTopRef.current = scrollContainer.scrollTop;

    const updateFollowState = () => {
      shouldFollowLatestRef.current = shouldTerminalKeepFollowingLatest(scrollContainer, previousScrollTopRef.current);
      previousScrollTopRef.current = scrollContainer.scrollTop;
    };

    const handleScroll = () => {
      updateFollowState();
      if (
        variant === "native"
        && hasMoreHistory
        && shouldTerminalRequestMoreHistory(scrollContainer)
      ) {
        onRequestMoreHistory?.();
      }
    };

    const handleWheel = (event: WheelEvent) => {
      if (
        hasMoreHistory
        && shouldTerminalRequestMoreHistoryFromWheel(scrollContainer, event.deltaY)
      ) {
        onRequestMoreHistory?.();
      }
    };

    updateFollowState();
    scrollContainer.addEventListener("scroll", handleScroll, { passive: true });
    scrollContainer.addEventListener("wheel", handleWheel, { passive: true });
    return () => {
      scrollContainer.removeEventListener("scroll", handleScroll);
      scrollContainer.removeEventListener("wheel", handleWheel);
    };
  }, [hasMoreHistory, onRequestMoreHistory, variant]);

  // Cached: this joins a fingerprint for every item in the transcript (and, for
  // tool groups, for every nested tool). It runs inside a pre-paint layout
  // effect, so recomputing it on every commit put a full transcript string scan
  // on the critical path to paint.
  const activityVersion = useMemo(() => getTerminalActivityVersion(filteredActivity), [filteredActivity]);

  useLayoutEffect(() => {
    const container = scrollContainerRef.current;
    const scrollAnchorChanged = previousScrollAnchorKeyRef.current !== scrollAnchorKey;
    previousScrollAnchorKeyRef.current = scrollAnchorKey;
    if (scrollAnchorChanged) {
      hasPositionedFirstActivityRef.current = false;
    }
    const previousActivityVersion = previousActivityVersionRef.current;
    const activityChanged = previousActivityVersionRef.current !== activityVersion;
    previousActivityVersionRef.current = activityVersion;
    const previousFirstActivityId = firstActivityIdRef.current;
    const firstActivityId = filteredActivity[0]?.id ?? null;

    // Before anything else, and before paint: a page of older history that
    // arrived above the viewport has to be paid for in `scrollTop`, or the
    // reader stays pinned at the top boundary and the next page is requested
    // immediately — repeating until the whole transcript has loaded.
    // One `scrollHeight` read for the whole effect, taken before any write.
    // This used to read `scrollHeight`, write `scrollTop`, then read
    // `scrollHeight` again — a read/write/read triple that forces two
    // synchronous layouts per commit, before paint, on every render. Writing
    // `scrollTop` cannot change `scrollHeight`, so the second read was pure
    // cost.
    const currentScrollHeight = container?.scrollHeight ?? 0;
    if (container && !scrollAnchorChanged && previousFirstActivityId !== firstActivityId) {
      const anchoredScrollTop = resolveTerminalPrependedScrollTop({
        previousFirstActivityId,
        nextFirstActivityId: firstActivityId,
        isPreviousFirstActivityStillRendered: filteredActivity.some((item) => item.id === previousFirstActivityId),
        previousScrollHeight: previousScrollHeightRef.current,
        nextScrollHeight: currentScrollHeight,
        scrollTop: container.scrollTop,
      });
      if (anchoredScrollTop !== null) {
        container.scrollTop = anchoredScrollTop;
        previousScrollTopRef.current = anchoredScrollTop;
      }
    }
    previousScrollHeightRef.current = currentScrollHeight;

    if (shouldTerminalResetInitialPosition({
      previousFirstActivityId,
      nextFirstActivityId: firstActivityId,
      scrollAnchorChanged,
    })) {
      hasPositionedFirstActivityRef.current = false;
    }
    firstActivityIdRef.current = firstActivityId;

    const isFirstRenderedActivity = filteredActivity.length > 0 && !hasPositionedFirstActivityRef.current;
    if (
      !container
      || (!activityChanged && !scrollAnchorChanged)
      || (!shouldFollowLatestRef.current && !isFirstRenderedActivity)
    ) {
      return;
    }

    const latestActivityKind = filteredActivity.at(-1)?.kind;
    if (!shouldTerminalScrollToLatest({ variant, isFirstRenderedActivity, latestActivityKind })) {
      previousScrollTopRef.current = container.scrollTop;
      return;
    }

    const scrollBehavior: ScrollBehavior = isFirstRenderedActivity ? "auto" : "smooth";

    if (isFirstRenderedActivity) {
      const didScroll = scrollTerminalToBottom(container, "auto");
      if (didScroll) {
        shouldFollowLatestRef.current = true;
        hasPositionedFirstActivityRef.current = true;
      }
      previousScrollTopRef.current = container.scrollTop;
      return;
    }

    shouldFollowLatestRef.current = true;
    if (filteredActivity.length > 0) {
      hasPositionedFirstActivityRef.current = true;
    }
    requestAnimationFrame(() => {
      if (previousActivityVersion === null) {
        scrollTerminalToBottom(container, "auto");
      } else {
        scrollTerminalToBottom(container, scrollBehavior);
      }
      previousScrollTopRef.current = container.scrollTop;
    });
  }, [filteredActivity, scrollAnchorKey, variant]);

  return (
    <div className={cn(
      "relative w-full",
      textSizeScope === "conversation" && "omni-conversation-text-scale",
      variant === "native"
        ? "flex flex-col bg-transparent text-foreground"
        : "h-full overflow-hidden rounded-[1.05rem] border border-border/70 bg-card text-foreground shadow-sm dark:border-transparent dark:bg-[#0b0d10] dark:text-zinc-100 dark:shadow-none",
      className,
    )}
      style={terminalZoomStyle}
    >
      {variant === "terminal" && showTextSizeControl ? (
        <TerminalTextSizeControl className="absolute right-2 top-2 z-20" />
      ) : null}
      <div
        ref={scrollRef}
        onScroll={(event) => {
          if (variant === "terminal") {
            shouldFollowLatestRef.current = shouldTerminalKeepFollowingLatest(event.currentTarget, previousScrollTopRef.current);
            previousScrollTopRef.current = event.currentTarget.scrollTop;
          }
          if (hasMoreHistory && shouldTerminalRequestMoreHistory(event.currentTarget)) {
            onRequestMoreHistory?.();
          }
        }}
        className={cn(
          variant === "native"
            ? "flex flex-1 flex-col overflow-visible px-1 py-2"
            : "h-full overflow-y-auto px-3 pb-2.5 pt-9 [scrollbar-color:rgba(113,113,122,0.28)_transparent] [scrollbar-width:thin] dark:[scrollbar-color:rgba(255,255,255,0.16)_transparent]",
        )}
      >
        {filteredActivity.length > 0 ? (
          <div className="relative flex flex-col gap-2">
            {filteredActivity.map((entry, index) => {
              const previousEntry = filteredActivity[index - 1];
              const nextEntry = filteredActivity[index + 1];

              return (
                <ActivityRow
                  key={entry.id}
                  activity={entry}
                  connectorExtendsBefore={shouldTerminalConnectorExtend(entry.kind, previousEntry?.kind)}
                  connectorExtendsAfter={shouldTerminalConnectorExtend(entry.kind, nextEntry?.kind)}
                  variant={variant}
                  editingUserMessageId={editingUserMessageId}
                  editingUserMessageValue={editingUserMessageValue}
                  isEditingUserMessageSaving={isEditingUserMessageSaving}
                  conversationMessageTextSize={conversationMessageTextSize}
                  onEditingUserMessageValueChange={onEditingUserMessageValueChange}
                  onCancelEditingUserMessage={onCancelEditingUserMessage}
                  onSaveEditedUserMessage={onSaveEditedUserMessage}
                  getAssistantMessageActions={getAssistantMessageActions}
                  thoughtsDefaultOpen={thoughtsDefaultOpen}
                  toolGroupsDefaultOpen={effectiveToolGroupsDefaultOpen}
                  projectRoot={projectRoot}
                  onOpenProjectFile={handleProjectFileReferenceClick}
                />
              );
            })}
          </div>
        ) : emptyState !== undefined ? (
          <>{emptyState}</>
        ) : (
          <div className={cn(
            "flex h-full min-h-full flex-1 items-center justify-center gap-2 rounded-xl border border-dashed px-4 text-center text-sm",
            variant === "native"
              ? "border-border bg-muted/20 text-muted-foreground"
              : "border-border/70 bg-muted/25 text-muted-foreground dark:border-white/10 dark:bg-black/10 dark:text-zinc-500",
          )}>
            {isLoading ? (
              <>
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                <span>{t("terminal.empty.loadingSession")}</span>
              </>
            ) : (
              <span>{t("terminal.empty.noActivity")}</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
