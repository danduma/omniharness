import type { AgentCliAction, AgentCliSnapshot } from "@/shared/agent-clis";
import type { LiveVoiceEvent, LiveVoiceStart, LiveVoiceTiming, VoiceAction, VoiceSnapshot } from "@/shared/voice";
import type { ProjectDirectoryResponse, ProjectFileContentResponse } from "@/shared/home-types";

export type RuntimeSurface = "web" | "electron" | "vscode" | "capacitor";

export type RuntimeApiError = {
  code: string;
  message: string;
  details?: unknown;
  surface?: RuntimeSurface | string;
  runId?: string;
  workerId?: string;
  conversationId?: string;
};

export type RuntimeSubscription = {
  close(): void;
};

export type RuntimeCallOptions = {
  signal?: AbortSignal;
};

export type RuntimeSnapshotResult = {
  data: unknown;
  lastEventId: string | null;
};

export type EventStreamHandlers = {
  onOpen?(): void;
  onEvent(event: unknown): void;
  onError?(error: RuntimeApiError): void;
};

export interface RuntimeAPIs {
  runtime: {
    surface: RuntimeSurface;
    label: string;
    supportsNativeNotifications: boolean;
    supportsEditorActions: boolean;
  };
  bootstrap: {
    load(input: {
      selectedRunId?: string | null;
      draftProjectPath?: string | null;
      pairToken?: string | null;
    }): Promise<unknown>;
  };
  events: {
    snapshot(input: {
      runId?: string | null;
      persisted?: boolean;
      checksum?: string | null;
    }, options?: RuntimeCallOptions): Promise<RuntimeSnapshotResult>;
    open(input: {
      snapshot: boolean;
      runId?: string | null;
      lastEventId?: string | null;
    }, handlers: EventStreamHandlers): RuntimeSubscription;
    fetchLog(input: { since?: string; runId?: string | null }): Promise<unknown>;
  };
  auth: {
    session(options?: RuntimeCallOptions): Promise<unknown>;
    login(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    logout(options?: RuntimeCallOptions): Promise<unknown>;
    createPair(input?: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    getPair(input: { id: string }, options?: RuntimeCallOptions): Promise<unknown>;
    redeemPair(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    approveBrowserAuthorization(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    exchangeBrowserAuthorization(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    revokeSession(input: { sessionId: string }, options?: RuntimeCallOptions): Promise<unknown>;
    revokeAllSessions(options?: RuntimeCallOptions): Promise<unknown>;
    createStreamTicket(input: { path: string }, options?: RuntimeCallOptions): Promise<{
      ticket: string;
      expiresAt: string;
    }>;
  };
  runner: {
    rename(input: { name: string }, options?: RuntimeCallOptions): Promise<unknown>;
    rekey(input?: {
      confirmRunnerInstanceId?: string;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    restart(input?: Record<string, never>, options?: RuntimeCallOptions): Promise<unknown>;
  };
  runs: {
    get(input: { runId: string }, options?: RuntimeCallOptions): Promise<unknown>;
    act(input: { runId: string; body: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    update(input: { runId: string; patch: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    remove(input: { runId: string; body?: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    resume(input: { runId: string; body?: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
  };
  handoffs: {
    getActive(input: { runId: string }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").ActiveHandoffResponse>;
    prepare(input: { runId: string; body: import("@/shared/handoff").CreateHandoffRequest }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").HandoffResponse>;
    get(input: { handoffId: string; sourceRunId: string }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").HandoffResponse>;
    revise(input: { handoffId: string; sourceRunId: string; body: import("@/shared/handoff").HandoffAdvisoryPatch }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").HandoffResponse>;
    launch(input: { handoffId: string; sourceRunId: string; body: import("@/shared/handoff").LaunchHandoffRequest }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").HandoffResponse>;
    cancel(input: { handoffId: string; sourceRunId: string; body?: Partial<import("@/shared/handoff").CancelHandoffRequest> }, options?: RuntimeCallOptions): Promise<import("@/shared/handoff").HandoffResponse>;
  };
  goals: {
    get(input: { runId: string }, options?: RuntimeCallOptions): Promise<{ goal: import("@/shared/goal-plan").GoalSnapshot | null }>;
    put(input: { runId: string; body: import("@/shared/goal-plan").PutGoalInput }, options?: RuntimeCallOptions): Promise<unknown>;
    act(input: { runId: string; body: import("@/shared/goal-plan").GoalActionInput }, options?: RuntimeCallOptions): Promise<unknown>;
  };
  conversations: {
    create(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    sendMessage(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    sendTo(input: { runId: string; body: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    transcript(input: {
      runId: string;
      beforeSeq?: number;
      afterSeq?: number;
      beforeToken?: string;
      afterToken?: string;
      limit?: number;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    updateQueuedMessage(input: {
      runId: string;
      messageId: string;
      body: unknown;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    removeQueuedMessage(input: {
      runId: string;
      messageId: string;
      /** Refuse (409) once delivery has started, e.g. when taking it back to edit. */
      requirePending?: boolean;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    interruptQueuedMessage(input: {
      runId: string;
      messageId: string;
      body?: unknown;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    interruptNextQueuedMessage(input: {
      runId: string;
      body?: unknown;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    listExternalSessions(input: {
      projectPath?: string | null;
    }, options?: RuntimeCallOptions): Promise<unknown>;
  };
  workers: {
    listEntries(input: {
      runId?: string;
      workerId: string;
      afterSeq?: number;
      beforeSeq?: number;
      limit?: number;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    content(input: {
      workerId: string;
      entryId: string;
    }, options?: RuntimeCallOptions): Promise<Blob>;
    getPlan(input: {
      runId?: string;
      workerId: string;
    }, options?: RuntimeCallOptions): Promise<import("@/shared/acp-plan").WorkerPlanReadResponse>;
    get(input: { workerId: string; history?: "full" }, options?: RuntimeCallOptions): Promise<unknown>;
    prewarm(input?: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    answerElicitation(input: {
      workerId: string;
      body: unknown;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    answerPermission(input: {
      workerId: string;
      body: unknown;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    catalog(input?: {
      refresh?: boolean;
    }, options?: RuntimeCallOptions): Promise<unknown>;
  };
  files: {
    browse(input?: { path?: string | null }, options?: RuntimeCallOptions): Promise<unknown>;
    createDirectory(input: {
      parentPath: string;
      name: string;
    }, options?: RuntimeCallOptions): Promise<{ path: string }>;
    list(input: {
      root: string;
      file?: string;
    }, options?: RuntimeCallOptions): Promise<unknown>;
    directory(input: { root: string; directory: string }, options?: RuntimeCallOptions): Promise<ProjectDirectoryResponse>;
    save(input: {
      root: string;
      file: string;
      revision: string;
      content: string;
    }, options?: RuntimeCallOptions): Promise<ProjectFileContentResponse>;
    download(input: { root: string; file: string }, options?: RuntimeCallOptions): Promise<Blob>;
    video(input: { root: string; file: string }, options?: RuntimeCallOptions): Promise<Blob>;
    /** Opens a token-scoped preview of the site folder holding an HTML page; returns the page's runner-relative path. */
    sitePreview(input: { root: string; file: string }, options?: RuntimeCallOptions): Promise<{ path: string }>;
    image(input: {
      root: string;
      file: string;
    }, options?: RuntimeCallOptions): Promise<Blob>;
    upload(input: FormData, options?: RuntimeCallOptions): Promise<unknown>;
    attachment(input: {
      path: string;
      mimeType?: string;
    }, options?: RuntimeCallOptions): Promise<Blob>;
  };
  voice: {
    load(options?: RuntimeCallOptions): Promise<VoiceSnapshot>;
    act(input: VoiceAction, options?: RuntimeCallOptions): Promise<VoiceSnapshot>;
    /** Turns a 16 kHz mono WAV into text. Null only gets the engine ready. */
    transcribe(audio: Blob | null, options?: RuntimeCallOptions): Promise<{ text: string }>;
    startCall(input: LiveVoiceStart, options?: RuntimeCallOptions): Promise<{ callId: string; sdp: string }>;
    /** Answers as soon as something happens after `after`, or empty after a while. */
    callEvents(input: { callId: string; after: number }, options?: RuntimeCallOptions): Promise<{ events: LiveVoiceEvent[] }>;
    /** Answers `start_conversation`: the conversation the client created, or null when it couldn't. */
    reportCallTiming(input: { callId: string; timing: LiveVoiceTiming }, options?: RuntimeCallOptions): Promise<unknown>;
    attachCall(input: { callId: string; conversationId: string | null }, options?: RuntimeCallOptions): Promise<unknown>;
    endCall(input: { callId: string }, options?: RuntimeCallOptions): Promise<unknown>;
  };
  agentClis: {
    /** Versions, updates and sign-ins of the agent CLIs on the runner. */
    load(options?: RuntimeCallOptions): Promise<AgentCliSnapshot>;
    /** Starts the action and returns at once; follow it with `load`. */
    act(input: AgentCliAction, options?: RuntimeCallOptions): Promise<AgentCliSnapshot>;
  };
  localPorts: {
    /** Makes a web server on the runner's localhost reachable over Tailscale; returns its public origin. */
    share(input: { port: number }, options?: RuntimeCallOptions): Promise<{ origin: string }>;
  };
  git: {
    execute(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
  };
  settings: {
    load(options?: RuntimeCallOptions): Promise<unknown>;
    save(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    claudeGateway: {
      load(options?: RuntimeCallOptions): Promise<unknown>;
      execute(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    };
  };
  accounts: {
    subscriptions(force: boolean, options?: RuntimeCallOptions): Promise<import("@/shared/subscription-usage").SubscriptionResponse>;
    list(options?: RuntimeCallOptions): Promise<unknown>;
    create(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    update(input: { accountId: string; body: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    remove(input: { accountId: string }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").AccountRemovalResponse>;
    refreshStatus(input: { accountId: string }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").AccountRecord>;
    connectClaude(input: {
      label: string;
      email?: string | null;
      sso?: boolean;
    }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").ClaudeAccountAuthResponse>;
    signInClaude(options?: RuntimeCallOptions): Promise<import("@/shared/home-types").ClaudeAccountAuthResponse>;
    getAuthOperation(input: { accountId: string }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").ClaudeAccountAuthResponse>;
    actOnAuthOperation(input: {
      accountId: string;
      action: "retry" | "cancel";
    }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").ClaudeAccountAuthResponse>;
    logout(input: { accountId: string }, options?: RuntimeCallOptions): Promise<{ account: import("@/shared/home-types").AccountRecord }>;
    purge(input: {
      accountId: string;
      confirmAccountId: string;
    }, options?: RuntimeCallOptions): Promise<import("@/shared/home-types").AccountPurgeResponse>;
  };
  notifications: {
    load(options?: RuntimeCallOptions): Promise<unknown>;
    subscribe(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    unsubscribe(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
  };
  terminals: {
    create(input: unknown, options?: RuntimeCallOptions): Promise<unknown>;
    input(input: { terminalId: string; body: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    resize(input: { terminalId: string; body: unknown }, options?: RuntimeCallOptions): Promise<unknown>;
    close(input: { terminalId: string }, options?: RuntimeCallOptions): Promise<unknown>;
    openStream(input: {
      terminalId: string;
      lastEventId?: string | null;
    }, handlers: EventStreamHandlers): RuntimeSubscription;
  };
  native?: {
    openExternal(input: { url: string }): Promise<{ ok: true }>;
    chooseFolder?(): Promise<{ path: string | null }>;
    notify?(input: { title: string; body?: string }): Promise<{ ok: boolean }>;
  };
  editor?: {
    openFile(input: { path: string; line?: number; column?: number }): Promise<{ ok: true }>;
    openDiff(input: { originalPath: string; modifiedPath: string; title?: string }): Promise<{ ok: true }>;
  };
}
