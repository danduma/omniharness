# Lifecycle Observability & Resilience Testing

> What we keep getting wrong, why our tests don't catch it, and the discipline that fixes it.

Related: `docs/architecture/hot-path-responsiveness-and-resource-leaks.md`
documents the May 2026 reload/worker-streaming latency incident and the
resource-ownership rules for keeping page bootstrap, SSE, and worker stream
paths responsive while agents are running.

## Multi-runner client lifecycle

Each saved runner profile owns one `RunnerConnection` state machine and at most
one main event stream. A registry starts every profile connection, not only the
visible one. Switching the visible workspace changes active managers/query
caches and terminal ownership without closing inactive main streams.

Every bootstrap, snapshot, frame, retry, timer, and mutation checks profile and
learned runner identity before applying state. Stored cursors include the
runner's stream epoch. `runner.stopping`, `auth.session_revoked`, and
`stream.resync_required` are typed terminal/control outcomes, not generic
network failures.

Electron, VS Code, and Capacitor host bridges have bounded stream delivery and
must cancel upstream work on overflow. Mobile suspension persists cursors,
closes streams, and reconnects on resume; it must not claim background
delivery. Platform lifecycle contract tests live under `tests/electron`,
`tests/vscode`, `tests/mobile`, and `tests/runtime-api`; real two-runner and
eight-runner journeys live under `tests/e2e`.

## Interactive protocol invariant

An advertised interactive agent capability is operational only when the complete user journey is implemented: receive the request, append it to the unified worker stream, render an actionable control in the main conversation, submit the exact protocol response, and append a terminal outcome before resolving the agent request. Side-panel-only controls do not satisfy this invariant. Every form shape and permission option emitted by a supported adapter must be covered by a finite wire-to-UI regression matrix.

Actionability comes only from the live runtime's `pendingElicitations` and
`pendingPermissions`; an open worker-stream row proves only that a request
existed. After reattach or recreation, compare the durable open rows with the
runtime-owned request ids and append terminal `cancelled` rows for any orphaned
requests before publishing the recovered worker. The UI may render the stream
rows as history, but must never turn them back into response controls.

Related: `docs/architecture/timing-determinism-audit.md` records the May 20,
2026 audit of race-prone frontend and control-plane patterns: cached snapshots
pretending to be authoritative, stale async callbacks, timer-owned actions,
timestamp-only ordering, and silent wake/lease contention.

## Interrupted-turn recovery invariant

Reattaching a provider session restores conversation context; it does not prove
that the interrupted turn is running again. If a persisted active direct worker
is missing after a runner restart and the reattached runtime comes back idle
without a terminal stop reason or pending user input, recovery must explicitly
send a continuation prompt, keep the run `running`, and persist the eventual
turn result. The continuation runs as an owned background conversation task so
snapshot bootstrap does not block on the agent turn. A newer user turn may
supersede it, but that decision must resolve the recovery incident and emit a
named event.

An intentional stop or steer abort is a successful ownership handoff, not a
worker failure. Older initial-turn handlers must recognize the abort and must
not emit `run_failed` or overwrite the replacement turn's status. Every queue
row claimed by the interrupted delivery must leave `delivering`: close it as
delivered if its exact message id reached the transcript, otherwise return it
to pending. An elicitation answer resumes the turn that already owns the live
question, so it must never wait behind that same turn's per-worker gate; doing
so is a self-deadlock because the turn cannot finish until the answer arrives.
A steer is also allowed to supersede a retry/edit recovery that owns the
conversation mutex. It must first abort the registered recovery turn, then
wait for the mutex and acknowledge the replacement without awaiting the new
provider turn. Otherwise the request inherits provider-turn latency and can
expire at an HTTP proxy even though the user's intent was to interrupt it.

A steer to a direct worker whose adapter advertises
`initialize._meta.steering.supported` (claude-agent-acp) is first delivered
into the running turn with ACP `_session/steering`, the way Claude Code
delivers a message typed while it works. Nothing is cancelled and the turn
fence does not advance: the request that owns the turn keeps it and persists
the reply, because the adapter holds the turn open until the steer is
answered. Before the steer's `user_input` entry is appended, the runtime's
output up to `outputBoundaryEntryId` is persisted, so the steer renders after
the text it interrupted. Only an `injected` outcome counts as delivered
(`queue.interrupt_injected`); every other outcome, error or timeout emits
`queue.interrupt_inject_fallback` and continues as cancel-and-replace, so an
unavailable in-turn path can never make a steer fail.

Messages from other agent sessions take the same in-turn path without anyone
asking (`source: "peer"`), but they never cancel a turn. If the turn does not
take one, it returns to `pending` (`queue.interrupt_released`) and goes out
when the turn ends. While the user has an open question the message is held
(`queue.peer_message_held`). The send-now button on a waiting agent message is
the user's own steer, so it does fall back to cancel-and-replace.

A message the user types while a question is open answers that question right
away, whatever `busyAction` says, because the turn cannot end without it. The
client sends the form's picks along as `questionReply`. If that question has
closed by then, the picks are dropped (`elicitation.reply_stale`) and the
message is delivered normally.

Antigravity uses a second `session/prompt` on the same session. AGY 1.5.29
answers the previous request with `end_turn` at handoff. The original ask
keeps the stream and turn fence through each handoff and takes the final
stop reason and usage from the latest request. Only explicit stop may send
`session/cancel` to AGY because it kills background tasks. If there is no
owned prompt, use ordinary queued delivery. If a handoff fails or times out,
surface the failure and avoid replaying a possibly accepted message.

A steer during a foreground tool makes claude-agent-acp move that tool to the
background. Claude may then end the prompted turn and later start a turn of
its own when the command finishes. Such a turn can begin and end between two
bridge sweeps, so the sweep cannot rely on seeing the agent `working`: a `done`
direct run whose idle agent's `lastText` differs from the persisted worker's is
synced once more, which persists the finished turn and clears the difference.

## Provider identity and startup ownership invariant

A requested provider model id and the provider's reported session value are
different namespaces. Exact string equality is not an identity check: an ACP
adapter may report a provider alias such as `opus[1m]` for the canonical
`claude-opus-5` request. Accept an alias only when one model-menu entry
unambiguously proves the same family and version; empty, missing, duplicated,
internally contradictory, cross-family, or cross-version evidence refuses the launch.
Persist canonical requested intent separately from observed effective identity.

The launch scope owns every child, runtime client, and temporary skill link
until the fully constructed agent record is inserted into the manager registry.
That insertion is the ownership transfer. Any earlier rejection, timeout, or
abort must settle cleanup before returning the original error. Cleanup failures
are surfaced without replacing that primary failure. A pool transfer succeeds
only when the pool explicitly accepts ownership, and a checked-out pool member
must be owned before the next failure-prone await.

Expected transport teardown is cancellation, not a process error. In
particular, closing a compressed HTTP/SSE response must cancel and settle both
the upstream reader and gzip consumer without destroying zlib with a synthetic
client-disconnect error. Unexpected compression failures still propagate to the
server error boundary.

A persisted `lost` worker is durable non-health evidence even though it is not
an active worker status. With no matching live agent it must classify as
recovery-required, remain out of the `running` projection, and retain one
unsettled incident across selected and background syncs. The incident identity
check and insertion occur under one SQLite write transaction so concurrent
recovery sources cannot duplicate it. Only verified active work or a terminal
run may resolve that incident.

## Why this document exists

Over a single afternoon we hit three production-class bugs that the existing test
suite did not catch and could not have caught:

1. **Session fails to reconnect after a server restart and gives up after the
   first attempt.** No user-visible message, no telemetry event, no recovery
   incident — just a silently dead session.
2. **`DELETE /conversations/:id` fails with a foreign-key constraint** because
   related rows in dependent tables were not cleared first. The error surfaces
   as an opaque 500.
3. **Running plan-improvement agents fails because leftover state blocks the
   new run.** The block is silent; the user sees nothing happen and assumes the
   button is broken.

These are not unrelated bugs. They share a single root cause:

> **The server makes state transitions that nobody observes.** Neither the user,
> nor the UI, nor any test client can tell what the server decided. So bugs in
> the *decision* (gave up too early, took the wrong branch, refused silently)
> are invisible.

This document records what we learned and the rules we now follow so that this
class of bug stops shipping.

Related incident note: `docs/architecture/supervisor-worker-switching-incident.md`
records the worker-switching failure from session `690d2fa9f2a7`, where
`awaiting_user` was treated as runnable, Gemini workers were live but persisted
as `starting`, and duplicate continuation workers were spawned.

Related direct-control note:
`docs/architecture/direct-control-session-regressions.md` records the
`ffb912d4d5d7`, `937e642f3535`, and `734cc38f4d7f` regressions around
lifecycle noise, stale queued send-now state, missing unified-stream worker
output, and permanent "Thinking..." indicators.

Related state-staleness note:
`docs/architecture/state-staleness-and-session-lifecycle-lessons.md` records
the `0785684884fa`, `14260d2a2df0`, `ecea142f7344`, and `18fc406457f3`
regressions around stale SSE/cache payloads, queued-message races, direct-run
status classification, unread markers, and worker-stream loading.

---

## What we found in the audit

A targeted audit of `src/app/api/events/route.ts` plus the planning, recovery,
and bridge-client subsystems revealed the structural gaps.

### 1. The SSE stream is a snapshot stream, not an event stream

`/api/events` emits exactly one named event: `update`, whose payload is the
*entire* current state of the world for the selected run (messages, plans,
runs, workers, executionEvents, queued messages, recovery incidents).

There are no other named events. An observer cannot ask "did a worker spawn?"
or "was a recovery attempted?" — only "is the state now different?" To answer
the first kind of question the client must **diff snapshots**, which is:

- **Ambiguous** — many transitions produce identical visible state (a worker
  that was reattached and a worker that was recreated both end up as
  `status="running"`).
- **Lossy** — fast transitions can be coalesced inside a single snapshot
  interval and disappear entirely. (e.g. `starting → running → completed`
  inside one 15s window.)
- **Forced to re-derive server decisions** — the client has to reconstruct
  *why* state changed, which requires duplicating server logic.

### 2. There is no event ID and no resume

The SSE frames have no `id:` field. There is no `Last-Event-ID` handling on the
server. A client that disconnects and reconnects gets a fresh snapshot and has
*no way to know* whether events fired during the gap. For chaos testing (where
we deliberately drop the connection) this is fatal — we cannot assert
"between t0 and t1 the server emitted [X, Y, Z]" because the wire format does
not carry that information.

There is a `?snapshot=1` bootstrap endpoint, which is good. There is no
"give me the events I missed since id N" endpoint, which is the gap.

### 3. Several decisions are invisible to the wire

Concrete state transitions that **the server makes** but **never tells anyone
about**:

| Transition | Where it happens | Wire visibility |
|---|---|---|
| Worker spawned | `bridge-client/index.ts spawnAgent` | None — inferred from a row appearing |
| Worker reattached vs recreated after restart | `restart-control.ts` / recovery path | **None** — both look like `status="running"` |
| Recovery gave up after N attempts | `recoveryIncidents.autoAttemptCount` increments | Partial — count is visible but there is no terminal "abandoned" state |
| Plan readiness reached | `derivePlanningStatus()` — runs **client-side** | **None** — it is a client-side derivation, not a server event |
| Plan-improvement blocked by leftover state | `planning/review.ts` early-return | **None** — silent refusal |
| Conversation delete FK violation | `/api/conversations/[id]` DELETE | None as a typed event — only a 500 response |
| Message ack / persisted / streaming chunk | `conversations/send-message.ts` | Partial — only the resulting queued-message status |

Every row in this table is a bug class waiting to ship. If the server can
silently decide "I gave up", "I refused", "I took branch B not A", and the
test harness has no way to assert which branch it took, the test harness is
structurally incapable of catching the bug.

### 4. The user-facing surface mirrors the test-facing surface

The reason "leftover state blocked the run" did not show a user message is the
**same reason** no test could detect it: there was no event for it. Make the
state transitions observable, and both the UI fix and the test coverage
follow. Conversely, if a transition is observable only by re-deriving from a
snapshot diff, both the UI and tests will be brittle in the same ways.

This is the central insight: **observability for users and observability for
tests are the same problem**.

### 5. Playwright e2e is the wrong layer for resilience

The existing `tests/e2e/*.spec.ts` files boot Chromium. They are slow (tens of
seconds per scenario), flaky against real subprocess restarts, and they
exercise UI rendering rather than control-plane decisions. The bugs we are
hitting are not UI bugs — they are control-plane bugs. We should be hitting
HTTP/SSE directly, in Node, with no browser. The UI is one consumer of the
control plane; the chaos harness is another.

---

## The rules we now follow

These are not suggestions. They are the discipline that makes this class of
bug stop happening.

### Rule 1: every server-side state transition emits a named event

If the server makes a decision — spawn, reattach, recreate, give up, refuse,
delete, fail — that decision is published on the event stream with a
**named event type**, not just a state delta. Examples:

- `worker.spawned`, `worker.status` (with `prev` and `next`), `worker.terminal`
- `worker.reattached`, `worker.recreated`
- `plan.ready`, `plan.review.started`, `plan.review.finished`,
  `plan.review.blocked` (with a `reason`)
- `recovery.opened`, `recovery.attempt`, `recovery.gave_up`, `recovery.resolved`
- `conversation.deleted`, `conversation.delete_failed` (with FK details)
- `error.surfaced` — the catch-all for anything the user should know about

**Rule of thumb:** if a server method has an early-return, a try/catch that
swallows, or a branch that depends on a state check, it emits an event.
"Silent" is a code smell.

### Rule 2: errors that affect the user are events, not just response codes

A 500 with a body is not enough. A 200 that quietly did nothing is worse. Every
user-relevant failure publishes `error.surfaced` with a stable code, a
human-readable message, and the relevant run/worker/conversation ids. The UI's
job is to render `error.surfaced` events into toasts/banners. The test
harness's job is to assert that the expected `error.surfaced` event fired.

A failure that does not produce an `error.surfaced` event is a bug — even if
the underlying behaviour is technically correct — because it is invisible to
the user and to the tests.

The event carries the stable id of the subject that failed. Conversation and
worker failures use `runId`, `conversationId`, or `workerId`; account-only
settings failures use `accountId` rather than pretending an account is a
conversation.

### Rule 3: the event stream is SSE-spec compliant

- Every frame has an `id:` field. IDs are monotonic.
- The server keeps a bounded **ring buffer** (≥ 500 entries) of recent events.
- The server honours `Last-Event-ID` on reconnect: it replays everything after
  that id from the buffer, then resumes live streaming.
- If the requested id has fallen out of the buffer, the server emits a
  `stream.resync_required` event so the client knows to re-bootstrap from
  `?snapshot=1` rather than silently miss events.

This is the SSE spec. We were not following it. We are now.

### Rule 4: named events alongside, not instead of, snapshots

The existing `update` snapshot event stays. The UI keeps consuming it. The new
named events are *additional* frames on the same stream. Clients that don't
care about a given event type ignore it. There is no `?test=1` flag, no
separate test endpoint, no parallel surface that can drift.

A new named event is not client-visible merely because the server emits it.
Its regression test must prove the complete delivery chain: the EventSource
adapter subscribes to the exact event name, the runtime stream normalizer
preserves that name as `kind`, and the owning client manager dispatches the
bounded payload. Test at least one real named frame through this chain; handler
unit tests alone cannot detect an omitted subscription or a normalizer that
drops the event kind.

A committed control-plane row proves durable intent, not delivery to an
external worker or event consumer. Any post-commit side effect must have one
ordering owner, a durable delivery marker, a retry wake-up mechanism, startup
recovery, and a last-moment canonical fence. Idempotent request replay must
resume unsettled delivery instead of returning stored success while skipping
the side effect. When a newer revision arrives during an in-flight call, the
ordered dispatcher must converge the external system to that newest revision
before releasing the per-subject queue.

If a transition is worth emitting for tests, it is worth emitting in
production. Anything else creates a second observability surface that will
diverge from reality.

### Rule 5: chaos testing belongs in the client, not the server

We do **not** add fault-injection code paths to the server. We do not add a
"random failure" mode. The server stays clean. Chaos lives in the test
client as middleware:

- An SSE wrapper that can drop the connection on command.
- A `fetch` wrapper that can fail a configurable percentage of requests.
- A harness that can SIGKILL the spawned server process and restart it.

Faults are seeded for reproducibility. Every failure has a seed; replaying
the seed reproduces the failure.

### Rule 6: tests assert on event sequences, not on rendered state

A scenario test reads like a transcript:

```
expect(events).toHaveEmitted("worker.spawned", { runId });
expect(events).toHaveEmitted("worker.status", { next: "running" });
chaos.killServer();
chaos.restartServer();
expect(events).toHaveEmitted("worker.reattached", { runId });
// not "worker.recreated", not absence — explicitly reattached
```

### Rule 7: cleanup waits for server-owned background work

Lifecycle scenarios may call routes that intentionally return before a direct
worker turn finishes. That is fine for product latency, but it is not fine for
test cleanup to delete `OMNIHARNESS_ROOT` while those server-owned tasks are
still writing worker JSONL, recovery rows, or named events.

Required shape:

- Fire-and-forget direct/planning turns are registered as background
  conversation tasks.
- The lifecycle harness waits for registered background tasks before deleting
  its temp root.
- A timeout while waiting is a test failure, not harmless stderr after the test
  already passed.
- Do not paper over storage `ENOENT` from cleanup races by retrying file writes;
  the ownership bug is untracked background work.

Production deletion follows the same ownership rule. A conversation delete
installs a run-scoped deletion fence before cancelling workers or removing
rows. Initial worker startup checks that fence both before and after spawn, so
a worker that finishes spawning during deletion is cancelled before its prompt
can run. The fence remains until every tracked background task for the run has
settled; a one-shot best-effort cancel is not sufficient.

Asserting on rendered DOM state is the wrong granularity. We assert on the
server's *decisions*, which are now first-class events.

### Rule 7: the test harness runs in isolation

A separate Node process. A temporary `OMNI_HOME`. A fresh sqlite. A dedicated
port. No collision with the real dev server. Tear it all down on exit.
Scenarios can run in parallel because each one owns its own server.

This isolation must not trust inherited runner environment. Agents spawned by
OmniHarness may inherit server control variables, so Vitest always replaces
`OMNIHARNESS_ROOT` with a newly created temporary root. Database startup in a
recognized test process refuses any non-temporary root, and ACP agent children
must not receive `OMNIHARNESS_ROOT`, `OMNIHARNESS_INSTANCE`, bridge addresses,
or runner addresses. A test failure is always preferable to opening live data.

### Rule 8: snapshot bootstrap, event tail thereafter

Every harness client starts by calling `GET /api/events?snapshot=1` for state
truth, then opens the SSE stream with `Last-Event-ID` set to the id at
snapshot time. This is the canonical pattern. The UI should do this too;
right now it doesn't, which is a latent bug.

### Rule 9: snapshots declare scoped completeness

An event snapshot may be a full replacement for a selected run's transcript,
or it may be only a partial update. The payload must say which one it is.

`messageScope` carries the contract:

- `runIds`: the conversation run ids whose message set the payload is talking
  about. For promoted implementation runs this includes the parent planning
  run plus the selected implementation run.
- `complete`: `true` means the payload contains the complete message set for
  those run ids, so absent messages may be removed locally. `false` or a
  missing scope means the payload is additive and must not erase durable
  messages already known to the client.

Never infer completeness from "this snapshot contains a message for that run."
That was the race behind the disappearing preflight confirmation: a partial
live update containing only the user checkpoint looked authoritative enough to
erase the supervisor confirmation from frontend state.

`snapshotScope` extends the same idea to bounded streams that live in
artifact storage (execution events, supervisor interventions, planning review
findings). Each entry reports `{limit, complete, oldestCreatedAt}`. Clients
that want older records keep a cursor (`oldestCreatedAt`) and request a
deeper window; clients that just need the head trust the snapshot and stop.

### Append-only artifact streams

The bulky payload fields of these record families now live in JSONL files
under `<projectPath>/.omniharness/run-data/<runId>/`, not in SQLite:

- `execution_events.details` → `execution-events.jsonl`
- `supervisor_interventions.{prompt,summary}` → `supervisor-interventions.jsonl`
- `planning_review_findings.{details,recommendation}` → `planning-review-findings.jsonl`
- `worker_entries` (per-worker) → `workers/<workerId>.jsonl`

The metadata layer (`artifact_streams`) keeps a row per (runId, kind, ownerId)
with `latest_seq`, `latest_record_id`, `compacted_at`, and the resolved
`project_path` + `relative_root_path`. Each domain row keeps a content hash
and a short preview so list views don't need to read the artifact. Failure
modes surface through named events:

- `artifact.append_failed` — JSONL write or lock acquisition failed.
- `artifact.metadata_mismatch` — `latest_seq` and the file tail disagree.
- `artifact.compaction_failed` / `artifact.compaction_completed` — terminal-run
  sweep result.
- `artifact.payload_missing` — domain row points at an artifact line that
  isn't on disk (run `pnpm exec tsx scripts/artifact-repair.ts`).
- `artifact.backfill_failed` — emitted by the migration script.

Snapshot readers tolerate hydration failures: rows render from the preview
column and emit `artifact.payload_missing` so an operator can repair.

### Rule 10: `awaiting_user` implies a visible question

A selected run with `status="awaiting_user"` must be waiting on a question the
worker itself asked: an open elicitation or permission request in its stream,
recorded with a `direct_worker_awaiting_user` event. (The supervisor
clarification rows that used to satisfy this rule went away with the
supervisor.)

### Rule 11: terminal user actions retire recovery ownership first

A user stop is not complete when only `runs.status` and `workers.status` are
terminal. Before publishing the terminal run state, the server synchronously
cancels the durable quota wake and resolves every open
recovery incident with its normal named event. Otherwise a later sync or timer
still owns permission to reactivate the run. Once cancelled, the run rejects
late live-worker snapshots from the interrupted turn even when the provider
continues reporting `working` briefly.

Conversation deletion follows the same ownership rule. Before deleting a
worker or run, enumerate and delete every row that references it, including
credential allocations and token usage. Route tests must insert a row in each
worker-referencing table so new foreign keys cannot silently make deletion
partial or impossible.

### Rule 12: dependent selections cross the boundary together

Worker type, account, model, and effort are one compound composer selection.
The value shown in the composer, sent to prewarm, and submitted to conversation
creation must come from the same compatibility resolution. A raw account id
from a previously selected worker type is not an explicit preference for the
new worker.

Run selection restores the whole compound selection, including the account.
Optimistic run snapshots must carry the same selection fields as the durable
run so selecting a newly created conversation cannot replace an explicit
account with `auto` before the authoritative snapshot arrives.

The server still validates every explicit account selection, but it does so
before creating plan, run, worker, message, or artifact state. Rejections use
the original client error status and emit `error.surfaced` with a stable code;
they never leave a partially created conversation for snapshots to discover.

---

## Anti-patterns to refuse on sight

These are the specific shapes of code that produce the bugs in this document.
Reviewers should reject these on sight.

1. **Silent early returns in server methods.**
   ```ts
   if (hasLeftoverState) return; // ← BUG
   ```
   If a method refuses to proceed, it emits an event explaining why.

2. **try/catch that swallows.**
   ```ts
   try { await doThing(); } catch { /* ignore */ } // ← BUG
   ```
   Either rethrow, or emit `error.surfaced` with the context. Never both
   silent and continuing.

3. **Client-side derivation of server decisions.**
   If the server decided something (plan is ready, recovery gave up), the
   server emits the event. The client does not re-derive it. If the client
   is computing `derivePlanningStatus()` from raw fields, that is a missing
   server event.

4. **SSE frames without `id:`.**
   Every frame has an id. No exceptions.

5. **State diffs as the primary observability mechanism.**
   "The UI will figure out what happened by diffing snapshots" is not an
   observability strategy. Name the event.

6. **Fault injection inside production code paths.**
   `if (process.env.CHAOS) throw new Error("boom")` does not appear in
   server code. Chaos is a client-side concern.

7. **Tests that boot Chromium to assert on control-plane behaviour.**
   Use the HTTP/SSE harness. Reserve Playwright for actual UI behaviour
   (rendering, input handling, layout).

8. **DELETE handlers that don't enumerate dependent rows.**
   If a row has foreign-key dependents, the DELETE handler either deletes
   them in a transaction or emits `conversation.delete_failed` with the
   blocking table/row. Never let the FK error reach the client as a raw 500.

9. **Recovery loops without a terminal state.**
   If `autoAttemptCount` keeps incrementing without an `abandoned` or
   `gave_up` terminal event, there is no way for anyone — user, UI, test —
   to know the system has given up. Always have a terminal state, and
   always emit it.

10. **Test-only code paths.**
    `if (process.env.NODE_ENV === "test")` in production code is a bug. The
    test harness should be able to drive production code paths from the
    outside. The only exception is the dev-only `/api/events/log` polling
    endpoint, which is build-stripped, has no behavioural effect, and exists
    purely as a read-side affordance.

---

## How to add a new server-side decision

The checklist, every time:

1. Pick the event name. Format: `domain.verb` (`worker.spawned`,
   `plan.review.blocked`). Past tense for things that happened, no
   "will/should".
2. Define the payload shape in `src/server/events/named-events.ts` (TypeScript
   union, exported).
3. At the point of decision, call `emitNamedEvent("domain.verb", payload)`.
   The emitter writes to the ring buffer and triggers the SSE notifier.
4. If the decision is a *failure* the user should see, also emit
   `error.surfaced` with a stable code and human message.
5. Write a scenario test that asserts the event fires under the expected
   conditions. If the test cannot assert this, the event is not specific
   enough — go back to step 1.
6. The UI may or may not consume the event. That is a separate choice. The
   event exists regardless.

If you find yourself unable to complete step 5, the design is wrong, not the
test.

---

## How to debug "the user reports X did not happen"

The procedure:

1. Open the event log for the run: `GET /api/events/log?runId=<id>`.
2. Look for the named event corresponding to X.
3. If it is present: the server did the thing. The bug is in the UI or in
   the user's mental model.
4. If it is absent: the server did not do the thing. Find the code path that
   *would* have emitted it, and find the early-return / swallowed error /
   silent branch that prevented it. Fix that, and emit the appropriate event
   (success or failure).
5. If the code path doesn't emit anything in either branch: that is the bug.
   Add the event per "How to add a new server-side decision."

Every reported bug should land at one of these four answers. If the answer is
"I don't know, the server is a black box", we have failed Rule 1.

---

## The agent-runtime process boundary

OmniHarness runs in two processes. The runner (`scripts/runner.ts`) serves HTTP
and owns the only SSE stream. The agent runtime (`scripts/agent-runtime.ts`,
addressed as the bridge) hosts the ACP clients and holds every provider session.

`emitNamedEvent` writes to a ring buffer that is local to the calling process,
so an event emitted in the agent runtime is not on the wire. Roughly a third of
the system's named events originate there: the ACP session-update handlers, the
plan stream, the goal extension, and about twenty `error.surfaced` sites.
Before this was closed, all of them landed in a buffer nothing read. A goal the
agent announced over ACP reached the database and the outbox, was marked
published, and still never appeared in the UI until a snapshot bootstrap
re-read `run_goals` — which the user hit by switching conversations.

`src/server/events/bridge-event-forwarder.ts` closes the gap. The runner
long-polls `GET /runtime-events?since=<streamId>` on the bridge and replays what
it finds through `ingestForeignNamedEvent`, which records the event in the
runner's ring exactly as a local emit would. The pull direction is deliberate:
the bridge may be adopted rather than spawned and need not know the runner's
address, but the runner always knows the bridge URL.

Consequences for new code:

- An event emitted in `src/server/agent-runtime/**` reaches clients only through
  the forwarder. It is on by default; nothing extra is needed per call site.
- A first drain attaches at head. The forwarder never replays the bridge's
  history, so events emitted while the runner was down are gone — durable state
  in sqlite remains the recovery path, as everywhere else.
- The forwarder drops `worker.entry_appended` because the runner emits its own
  per-batch frame for the same content from `writeWorkerOutputEntries`. Any
  other kind emitted on both sides must be added to that list, or clients will
  see it twice.
- When triaging "X did not happen", remember that `GET /api/events/log` reads
  the runner's buffer. An event missing there may have been emitted on the
  bridge and dropped in transit; check the forwarder's stderr diagnostics before
  concluding the server never did the thing.

---

## Worker conversation content vs. lifecycle events

These two surfaces are distinct and must stay distinct.

- **Lifecycle events** (`worker.spawned`, `worker.status`,
  `worker.terminal`, `recovery.*`, etc.) live in the ring buffer and on
  the SSE stream. They are typed in `src/server/events/named-events.ts`
  and emitted via `emitNamedEvent`. Their purpose is observability:
  what decision did the server make.
- **Worker conversation content** (what the worker said, what tools
  it called, what the user typed, what the supervisor steered) lives
  in the unified worker stream — one append-only JSONL per worker. The
  canonical content cursor is `entry.seq`, not the global SSE id. SSE
  emits a `worker.entry_appended` named event carrying only `{
  workerId, seq }`; the entry body is fetched via
  `GET /api/workers/:workerId/entries?afterSeq=`. See
  `docs/architecture/worker-conversation-stream.md`.

Two cursors deliberately: the global SSE id covers liveness/resync;
`entry.seq` covers content. SSE frames are wake-up hints, never the
authority on content.

Complete-state notifications need notification identity, not payload identity.
Content-addressing a replacement entry silently collapses a valid `A → B → A`
sequence into `A → B`, leaving replay on the wrong state. Assign a fresh entry
identity when each notification is admitted, and reserve idempotent deduplication
for retries that carry the same already-assigned entry id. Regression coverage
for complete-list projections must include both payload recurrence and authority
recurrence (for example, session `A → B → A`).

## Open follow-ups

- Backfill named events at every existing decision site (see implementation
  plan).
- Adopt SSE-spec compliance in the UI client (snapshot bootstrap +
  `Last-Event-ID` resume). Today the UI just refetches a snapshot, which
  works but is wasteful.
- Audit every server `try/catch` and every early-`return` for missing
  events. This is a one-time sweep; new code is held to the rules above
  going forward.
- Build out the headless chaos harness and the scenario catalog.

---

## Audit log

### `try/catch` sweep — first pass

Walked every `} catch {` in `src/server/**` and `src/app/api/**`. Findings:

- **Legitimate silent fallbacks** (kept as-is, comment explains why):
  `restart-control.ts` process-liveness probes (`process.kill(pid, 0)`),
  `restart-control.ts:264` lsof-empty no-listener case,
  `conversations/create.ts:257` opportunistic snapshot persist (the
  function's user-visible state still comes from the `askAgent`
  response, not the dropped snapshot),
  `planning/review.ts:313` reviewer snapshot persist (same shape),
  parse-error fallbacks in `plans/readiness-pipeline.ts`,
  `planning/artifacts.ts`, `auth/guards.ts`, `projects/canonicalize.ts`.
  Each catches an internal probe that cannot affect user-visible state.
  These match the rare-exception carve-out for idempotency / probe
  catches.

- **Bugs that were already fixed in phase 2** (no remaining silent
  failure in this category):
  - Plan-review leftover-state silent throw → now emits
    `plan.review.blocked` + `error.surfaced` (`planning/review.ts`).
  - Recovery exhaustion silent cap → now emits `recovery.gave_up` +
    `error.surfaced` (`runs/recovery-incidents.ts`).
  - Delete conversation FK 500 → now returns 409 with
    `conversation.delete_failed` + `error.surfaced` (`api/runs/[id]`).

- **No new offenders found in the first pass.** New code is held to the
  rule via the AGENTS.md entry; reviewer should reject silent catches on
  state-mutating paths.

Future audit passes should look at:
- ~~Early-return sites in the supervisor observer.~~ Moot: the supervisor
  (implementation and planning modes) was removed on 2026-11-23. Every
  conversation is now a direct conversation with one CLI agent.

### Claude model gateway lifecycle

The managed Claude model gateway follows the same control-plane rules as workers and
sessions. One server singleton owns its redacted status, monotonic revision, current
operation, OAuth polling, and model cache. The operational API and canonical event
snapshot expose that same status; clients must not infer readiness from cached models.

Install, start, stop, OAuth, and model-refresh decisions emit typed
`claude_gateway.*` events on the existing ring buffer. User-relevant failures also
emit `error.surfaced` with a stable `claude_gateway.*` code (or the existing exact
`process.*` code). Tokens, provider auth-file contents, and OAuth URLs never enter
events or snapshots.

At boot, enabled configurations are checked after database readiness without blocking
on downloads or OAuth. Managed mode adopts or starts only a process whose saved PID
and command identity prove OmniHarness ownership. External mode performs bounded
readiness requests and never signals a process. Stop disables future autostart and
preserves binaries, configuration, logs, and provider credentials.

### Cross-CLI handoff lifecycle

A direct or commit conversation never changes CLI type in place. Cross-CLI continuation
uses a persisted `conversation_handoffs` state machine and creates a lineage-linked target
run. `capturing`, `ready`, and `launching` fence all source mutations. The coordinator
validates the target first, confirms the source process stopped, captures the final worker
sequence and tracked-workspace fingerprint, then claims and creates the target. A launch
refuses on either sequence or fingerprint drift.

The handoff owns the selected source-to-target transition, not every conversation whose
project path names the same checkout. An unrelated active or recoverable run must not veto
preparation and must not be stopped as part of the handoff. The selected source is stopped
before its target starts, while actual concurrent tracked-workspace changes remain guarded
by the launch fingerprint and refuse with `handoff.source_changed` rather than a persisted
run-status guess about global checkout ownership.

The packet's changed-file list answers one question only: which project files this
conversation actually targeted with successful edit/write/patch tools. Build it by
scanning the complete persisted worker streams for every replacement worker in the run,
grouping revisions by tool-call identity, retaining only terminal successful edit calls,
and normalizing their targets to project-relative paths. Never derive this list from Git
status, a baseline diff, or checkout dirtiness; those describe shared disk state and cannot
attribute a file to a conversation. If no reliable edit-tool target exists, report no file.
Git HEAD/diff hashing remains separate launch-drift protection and is not packet file evidence.

Every decision emits a typed `handoff.*` event. User-visible failures additionally emit
`error.surfaced` with a stable `handoff.*` code. Ready and launch claims expire; the
watchdog either adopts a target found by `runs.origin_handoff_id` or restores the source
to its durable quota wait / recovery state. Successful launch marks the source cancelled,
retains its transcript and handoff artifact, and cancels undelivered source queue rows.
The packet itself lives in the append-only `handoff_packets` artifact stream; the target's
first prompt is persisted through the ordinary unified worker conversation stream.

### Scenario catalog (`tests/lifecycle/scenarios/`)

| Scenario | Asserts |
|---|---|
| `end-to-end-events` | Snapshot bootstrap + tail + event ordering |
| `sse-resume` | `Last-Event-ID` replays the gap after a mid-stream drop |
| `restart-resync` | `stream.resync_required` fires after a server restart |
| `chaos-reconnect-storm` | Seeded high-drop-rate chaos doesn't lose events |
| `delete-conversation-fk` | FK fail → 409 + named events, not a raw 500 |
| `recovery-exhaustion` | Cap reached → `recovery.gave_up` + `error.surfaced` in order |
| `session-types` | Direct / planning / implementation conversation creation |
| `conversation-continuation` | Mid-conversation SSE drop + reconnect; nothing lost |
| `conversation-title-fallback` | A CLI-named session is adopted; a prompt echo is not; exhausted sources emit `conversation.title_sources_missing`, and the harness title model names the conversation once the first reply is substantial or the turn ends |
| `real-restart` | **Real subprocess** kill+respawn: sqlite persists, ring resets, client gets `stream.resync_required` |
| `direct-mode-rerun` | User pressing "re-run" — same content sent twice persists as two rows in order |
| `direct-in-turn-steer` | A steer reaches a running Claude turn through `_session/steering` with no cancel and an ordered transcript; an unsupported, failing or hung steer still delivers by cancel-and-replace |
| `direct-antigravity-steer` | Two concurrent prompts steer the same AGY turn, with ordered output, a stable worker generation and zero cancels |
| `direct-retry-steer-preemption` | An HTTP steer aborts a mutex-holding retry, returns promptly, and delivers the replacement without failing the run |
| `cross-cli-handoff-with-concurrent-planning` | An unrelated planning run in the same checkout neither vetoes the handoff nor gets stopped |
| `flaky-network` | Seeded HTTP flake: server stays consistent, deterministic across seed |
| `worker-spawn-failure` | Bridge `spawnAgent` rejection now emits `error.surfaced(worker.spawn.failed)` instead of going silent |

### Real protocol bug found via the harness

While wiring `recovery-exhaustion`, the harness caught a real bug in the
SSE route: when an `update` (snapshot) frame was about to be written,
the route would record the snapshot marker (advancing the cursor) and
set `lastDeliveredId = marker.id` directly. Any named event emitted
*during* the snapshot build — id < marker.id — was then silently dropped
on subsequent drains, because the next drain queried
`getNamedEventsSince(marker.id, ...)`.

Fix: drain once more *before* recording the marker, so the marker's id
is monotonically ahead of all already-emitted named events. This was a
latent bug that would have caused intermittent missed UI updates under
load; the chaos harness paid for itself on its first real run.
