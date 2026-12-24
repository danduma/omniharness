import { useMemo } from "react";
import { type AppErrorDescriptor, appErrorKey, isAppErrorInScope, mergeAppErrors } from "@/lib/app-errors";
import type { EventStreamState } from "./types";
import { buildInlineError } from "./utils";

interface UseAppErrorsProps {
  state: EventStreamState;
  selectedRunId: string | null;
  runtimeErrors: AppErrorDescriptor[];
  dismissedErrorKeys?: ReadonlySet<string>;
  /** Epoch ms of the selected conversation's latest observed activity. */
  selectedRunActivityAt?: number | null;
  hasStuckWorker?: boolean;
  projectFilesError: unknown;
  settingsError: unknown;
  commitWorkflowSettingsError?: unknown;
  runCommandError: unknown;
  sendConversationMessageError?: unknown;
  cancelQueuedMessageError?: unknown;
  editQueuedMessageError?: unknown;
  autoCommitChatError?: unknown;
  runPresetCommandError?: unknown;
  recoverRunError: unknown;
  archiveRunError?: unknown;
  deleteRunError: unknown;
  stopConversationError?: unknown;
  stopWorkerError?: unknown;
}

function isUnsupportedRecoverRunError(error: unknown) {
  return buildInlineError(error).message === "Recovery actions are only available in direct control conversations";
}

export function useAppErrors({
  state,
  selectedRunId,
  runtimeErrors,
  dismissedErrorKeys,
  selectedRunActivityAt,
  hasStuckWorker,
  projectFilesError,
  settingsError,
  commitWorkflowSettingsError,
  runCommandError,
  sendConversationMessageError,
  cancelQueuedMessageError,
  editQueuedMessageError,
  autoCommitChatError,
  runPresetCommandError,
  recoverRunError,
  archiveRunError,
  deleteRunError,
  stopConversationError,
  stopWorkerError,
}: UseAppErrorsProps) {
  return useMemo(() => {
    const errors: AppErrorDescriptor[] = [];

    errors.push(...(state.frontendErrors ?? []).map((error) => buildInlineError(error)));
    // A conversation error retires once that conversation shows activity
    // after it: the worker is working again, so the failure is history. It
    // stays only while a worker is stuck, when it may explain why.
    errors.push(...runtimeErrors.filter((error) => !(
      !hasStuckWorker
      && error.runId
      && error.runId === selectedRunId
      && error.occurredAt !== undefined
      && selectedRunActivityAt != null
      && selectedRunActivityAt > error.occurredAt
    )));

    if (projectFilesError) {
      errors.push(buildInlineError(projectFilesError, {
        source: "Filesystem",
        action: "Load project files",
      }));
    }

    if (settingsError) {
      errors.push(buildInlineError(settingsError, {
        source: "Settings",
        action: "Load saved settings",
      }));
    }

    if (commitWorkflowSettingsError) {
      errors.push(buildInlineError(commitWorkflowSettingsError, {
        source: "Settings",
        action: "Save commit workflow settings",
      }));
    }

    if (runCommandError) {
      errors.push(buildInlineError(runCommandError, {
        source: "Supervisor",
        action: "Start a run",
      }));
    }

    if (sendConversationMessageError) {
      errors.push(buildInlineError(sendConversationMessageError, {
        source: "Conversations",
        action: "Send a conversation message",
      }));
    }

    if (cancelQueuedMessageError) {
      errors.push(buildInlineError(cancelQueuedMessageError, {
        source: "Conversations",
        action: "Cancel queued message",
      }));
    }

    if (editQueuedMessageError) {
      errors.push(buildInlineError(editQueuedMessageError, {
        source: "Conversations",
        action: "Edit queued message",
      }));
    }

    if (autoCommitChatError) {
      errors.push(buildInlineError(autoCommitChatError, {
        source: "Conversations",
        action: "Commit chat",
      }));
    }

    if (runPresetCommandError) {
      errors.push(buildInlineError(runPresetCommandError, {
        source: "Conversations",
        action: "Run preset command",
      }));
    }

    if (recoverRunError && !isUnsupportedRecoverRunError(recoverRunError)) {
      errors.push(buildInlineError(recoverRunError, {
        source: "Runs",
        action: "Recover conversation",
      }));
    }

    if (archiveRunError) {
      errors.push(buildInlineError(archiveRunError, {
        source: "Runs",
        action: "Archive",
      }));
    }

    if (deleteRunError) {
      errors.push(buildInlineError(deleteRunError, {
        source: "Runs",
        action: "Delete",
      }));
    }

    if (stopConversationError) {
      errors.push(buildInlineError(stopConversationError, {
        source: "Runs",
        action: "Stop conversation",
      }));
    }

    if (stopWorkerError) {
      errors.push(buildInlineError(stopWorkerError, {
        source: "Runs",
        action: "Stop worker",
      }));
    }

    // A conversation's failure belongs to that conversation. Errors tagged
    // with a `runId` are dropped everywhere else instead of trailing the user
    // through every session they open afterwards.
    return mergeAppErrors([], errors).filter((error) => (
      isAppErrorInScope(error, selectedRunId)
      && !dismissedErrorKeys?.has(appErrorKey(error))
    ));
  }, [
    selectedRunId,
    dismissedErrorKeys,
    selectedRunActivityAt,
    hasStuckWorker,
    autoCommitChatError,
    runPresetCommandError,
    archiveRunError,
    cancelQueuedMessageError,
    editQueuedMessageError,
    commitWorkflowSettingsError,
    deleteRunError,
    projectFilesError,
    recoverRunError,
    runCommandError,
    sendConversationMessageError,
    settingsError,
    stopConversationError,
    stopWorkerError,
    runtimeErrors,
    state.frontendErrors,
  ]);
}
