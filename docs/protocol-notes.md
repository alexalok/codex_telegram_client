# Protocol notes (verified 2026-11-08, Codex CLI 0.164.0)

These are the observations the technical task depends on, with the commands that
produced them, so they can be re-run after a Codex upgrade.

## Daemon socket

- `~/.codex/app-server-control/app-server-control.sock` → `/tmp/codex-daemon-<uid>/<hash>`
  (directory mode 0700). One daemon per Linux account; sockets for uids 1003 and
  1006–1009 were listening on the host.
- `codex app-server daemon --help` lists `bootstrap | start | restart | update |
  enable-remote-control | disable-remote-control | stop | version`.
- `codex app-server proxy` relays stdio to the socket. Sending a WebSocket upgrade
  through it returns:

      HTTP/1.1 101 Switching Protocols
      connection: Upgrade
      upgrade: websocket
      sec-websocket-accept: …
      x-codex-websocket-max-unfragmented-message-bytes: 16777216

  No token or other authentication was required on the Unix socket.
- Raw newline-delimited JSON-RPC on the socket is rejected (connection closed);
  the transport is WebSocket frames carrying JSON-RPC 2.0.

## Methods

Unknown methods return `-32600 Invalid request: unknown variant \`x\`, expected one of …`
and the list is the complete method set of the running daemon. On this build it
includes (abridged): initialize, thread/start, thread/resume, thread/fork,
thread/archive, thread/unarchive, thread/delete, thread/list, thread/loaded/list,
thread/read, thread/items/list, thread/turns/list, thread/name/set,
thread/unsubscribe, thread/inject_items, thread/queue/{add,list,update,delete,reorder,start},
thread/attachment/{add,list,remove}, thread/attachmentOwner/list,
thread/settings/update, thread/metadata/update, thread/search, turn/start,
turn/steer, turn/interrupt, turn/settings/update,
thread/realtime/{start,appendAudio,appendText,appendSpeech,stop,listVoices},
skills/list, model/list, account/rateLimits/read, account/usage/read,
experimentalFeature/list, remoteControl/*, project/*, fs/*, command/exec*,
process/*, review/start, mcpServer/*.

Realtime methods are not in the exported schema or generated TypeScript. Probed
parameter requirements:

- `thread/realtime/start`: requires `threadId`, `outputModality` ("text" | "audio").
- `thread/realtime/appendAudio`: requires `threadId`, `audio` (struct
  `ThreadRealtimeAudioChunk`).
- `thread/realtime/stop`: requires `threadId`.

Notifications: thread/realtime/{started, closed, error, itemAdded, item/started,
item/completed, item/transcript/delta, transcript/delta, transcript/done, outputAudio/delta, sdp}.
`transcript/done` carries `{ threadId, role, text }`.

## turn/start input items

`UserInput` variants: `text {text, text_elements[]}`, `image {url | fileId, detail}`,
`localImage {path, detail}`, `audio {url}`, `localAudio {path}`, `skill {name, path}`,
`mention {name, path}`. `TextElement = { byteRange, placeholder? }`.
`turn/start` also takes `cwd`, `model`, `effort`, `approvalPolicy`, `sandboxPolicy`,
`clientUserMessageId`, `outputSchema`.

`localAudio` is forwarded to the model as audio input (per openai/codex
`codex-rs/protocol/src/local_media.rs`: WAV, MP3, M4A, WebM, OGG; 50 MiB decoded);
it does not produce a transcript.

## Thread records

`thread/list` response: `{ data: Thread[], readStates, nextCursor, backwardsCursor }`.
`Thread` fields include id, sessionId, name, preview, cwd, environments[], source
(`cli | vscode | exec | appServer | unknown | {custom} | {subAgent}`), originator,
parentThreadId, forkedFromId, ephemeral, status, createdAt, recencyAt, model,
reasoningEffort, projectId, section, path (unstable).
`thread/list` params: archived, cursor, limit, cwd filter, modelProviders,
excludedThreadIds, originators (hosted only).

## Attachments

`thread/attachment/add { threadId, attachmentType, identityKey, payload }`;
`thread/attachment/list { threadId }` → `{ data: [{ id, attachmentType, identityKey, payload, createdAt }] }`;
`thread/attachmentOwner/list { attachmentType, identityKey, archived?, cursor?, limit? }`.

## Server requests

item/commandExecution/requestApproval, item/fileChange/requestApproval,
item/permissions/requestApproval, item/tool/requestUserInput,
item/tool/call, mcpServer/elicitation/request, account/chatgptAuthTokens/refresh,
attestation/generate, plus legacy execCommandApproval and applyPatchApproval.

## OpenCodex transcription

From opencodex `structure/data-planes/inbound-compat.md`: `POST /v1/audio/transcriptions`
accepts one file ≤ 25,000,000 bytes in a 32 MiB body, required `model`, optional
`prompt`, `language`, response format JSON or text. Subscription requests use the
identifier `gpt-4o-transcribe`. The Realtime transcription WebSocket
(`/v1/realtime?intent=transcription`) is also served.

## Tooling

- `codex app-server generate-ts --out <dir>` writes ~750 files (`ClientRequest.ts`,
  `ServerNotification.ts`, `v2/*`).
- `codex app-server generate-json-schema --out <dir>` writes matching JSON Schema.
- Node 24.21 on the host (`node:sqlite` available).

## Generated types relied upon (0.164.0)

- `MessagePhase = "commentary" | "partial_answer" | "final_answer"`; the `agentMessage`
  item has `phase: MessagePhase | null` and the type's doc comment says providers do
  not emit it consistently and `null` must be read as "unknown". `ItemStartedNotification` carries the item shape, but live 0.164.0 supplies
  `phase: null` at start and the actual phase only at `item/completed`.
- `QueuedSubmission = { id, input: UserInput[], clientUserMessageId }` is what
  `thread/queue/list` returns; `thread/queue/changed { threadId }` is the notification.
- `ToolRequestUserInputQuestion = { id, header, question, isOther, isSecret, options | null }`.
- `userMessage` item: `{ id, clientId: string | null, content: UserInput[] }`.
- `ThreadListParams` has `modelProviders` ("when present but empty, includes all
  providers"), `sourceKinds` ("omitted or empty defaults to interactive sources"),
  `sortKey: "created_at" | "updated_at" | "recency_at" | "section_position"`,
  `sortDirection`, `archived`, `cwd`, `limit`, `cursor`.
- `SkillsListParams = { cwds?: string[], forceReload?: boolean }`.

## Remaining verification limits, by work item

Observed facts and methods are recorded below; these items remain unverified
rather than being treated as guarantees:

- §15.2: long-term subscription pinning and resume behavior with an existing goal
  (the live probes cover idle history and approval state, plus two-second
  retention after last unsubscribe).
- §15.5: bot-owned `forum_topic_*` service-message echo (pending live Telegram).
- §15.6: the app's precise `$skill` text plus skill-item request frame. No skill
  input was available in the inspected current-day session records; generated
  `UserInput` establishes support, but not what the desktop UI sends.
- §15.7: null/phase mixing, multiple trailing partial_answer items, and their
  desktop UI presentation. The live default-model samples below emitted only
  commentary/final_answer; absence in a sample is not a protocol guarantee.
- §15.8: iOS/Android/desktop command-tap behavior (pending live Telegram). The
  generated-image root is documented by the installed build, as recorded below;
  no live image was generated solely to test the path.
- §15.9: pending-request replay for question/permission request kinds (command
  approval replay was verified).
- §15.11: app rendering of `text_elements` spans (informational, no UI probe).

## §15.2 live connection probes (2026-11-08)

Method: Node 24 `ws` clients A/B/C connect directly with `createConnection` using
`net.connect` on the Unix socket, initialize with experimental API enabled, then
record notifications independently. Reproduce with `node scripts/probes/daemon.mjs
lifecycle`, `input`, or `approval`. The committed script prints redacted summaries,
creates only `ctc-probe-*` threads, and archives them in cleanup. No Telegram
calls or daemon configuration changes are made.

- `initialize` returned `userAgent` (containing `Codex Desktop/0.164.0`),
  `codexHome`, `platformFamily: "unix"`, and `platformOs: "linux"`. It returned no
  dedicated version or capability fields. Compare the installed CLI version
  rather than treating the user-agent string as a stable version field.
- `thread/started`, `thread/name/updated`, `thread/status/changed` (including active,
  idle and notLoaded), and `thread/archived` reached client C even though C never
  resumed the thread. `turn/started`, `turn/completed`, `item/started`,
  `item/completed`, and `item/agentMessage/delta` reached subscribed A/B but not C.
  Thus turn events cannot discover an unknown/unsubscribed thread; global status
  changes can wake an idle subscription.
- `thread/resume {threadId, excludeTurns:true}` on an already loaded idle thread
  preserved its ID, cwd, model, name, recency and complete history. Repeating on a
  completed thread left the full `thread/turns/list(itemsView:"full")` response
  unchanged. A `thread/goal/cleared` notification was emitted for a thread with no
  goal; the probe does not establish behavior for a thread with an existing goal.
  Resume while waiting on approval kept the same active turn and pending request.
- `thread/loaded/list` returns `data: string[]` (IDs), **not** objects with runtime
  status. Obtain current status from `thread/read` or the global status event.
- Bounded pinning check: after an idle turn completed, A/B/C each called
  `thread/unsubscribe` and got `{status:"unsubscribed"}`. The thread remained in
  `thread/loaded/list` after two seconds. Therefore last-unsubscribe does not
  guarantee immediate eviction. Long-term retention/pinning is **not established**
  by this short test; keep the configured default of no idle unsubscribe and do
  not claim it is necessary for memory reclamation.
- Approval resolution: A started a read-only probe and explicitly requested an
  approval for harmless `printf CTC_APPROVAL_PROBE` with the per-thread reviewer
  set to user. The command was declined and never executed. A and B received the
  same `item/commandExecution/requestApproval` with RPC ID 8. C connected and
  resumed while it was pending, and received the same request and ID. B answered
  `{decision:"decline"}`; A, B and C all received
  `serverRequest/resolved {threadId, requestId:8}`. It means the request is no
  longer actionable, including when another client answered; it does not identify
  the resolver or return the chosen decision. This also verifies §15.9 replay for
  command approval requests. Other request kinds were not replay-tested.
- Live command approval params included `availableDecisions` (`accept`, an
  `acceptWithExecpolicyAmendment` object, and `cancel`). The generated optional
  field should be honored when present, using the response union as the fallback.

### Early results for later work items

- §15.5: an empty thread created and explicitly named was absent from active
  `thread/list` even with all model providers and source kinds. `thread/read`
  succeeded. It appeared in the archived list after archive. Rename, archive and
  unarchive left `recencyAt` unchanged (1794154081 across all operations), even
  though unarchive advanced `updatedAt`. Complete scans are required; the default
  ten-tick cadence must not be relaxed on the assumption of recency advancement.
- §15.5 naming: an initially unnamed thread stayed unnamed immediately after
  a completed one-line turn, then received `thread/name/updated` within 30 seconds
  with an automatic title. A separate thread explicitly named with
  `thread/name/set` before its first turn was **also automatically renamed** about
  24 seconds later. Explicit naming does not suppress automatic naming in this
  running daemon/app environment. This is a deployment observation; the probe
  cannot identify which connected component requested the automatic title.
  Reproduce: `node scripts/probes/daemon.mjs naming`.

- §15.5 list filters: the same scan with all source kinds but omitted
  `modelProviders` returned 284 openai-provider threads; explicit
  `modelProviders:[]` returned 340, including 56 opencodex-provider threads.
  Omitting `sourceKinds` returned only three interactive vscode threads, while
  passing every generated source kind included 337 guardian subagent threads.
  Counts are observations at probe time, not fixed expectations. Both explicit
  filters are necessary for complete lifecycle reconciliation.
- §15.5 unarchive and archived rename: `thread/unarchived` reached an initialized
  client that never subscribed. `thread/name/set` on an archived thread failed
  with `-32600` and `no rollout found for thread id ...`. The probe's cleanup
  unarchived it, restored its `ctc-probe-*` name, and archived again successfully.
  Pending rename logic must not discard an archive intent or assume an archived
  thread can be renamed directly. Evidence: `final-result.json` and
  `node scripts/probes/daemon.mjs lifecycle`.
- §15.5 follow-up: after the first automatic rename, reapplying the original
  user-selected name once succeeded and stayed unchanged for 35 seconds; only
  the expected initial/manual, automatic, and corrective name events occurred.
  This supports a one-time corrective rename, not an indefinite name-enforcement
  loop. Reproduce: `node scripts/probes/daemon.mjs naming`.

- §15.5 archived-resume follow-up: `thread/resume` on the archived probe returned
  `-32600`, `session <id> is archived. Run codex unarchive <id> to unarchive it
  first.` It stayed in the archived list and out of the active list. A subsequent
  `thread/name/set` still failed with no rollout found. Resume is **not** an
  archived-rename workaround; retain the desired name until a genuine unarchive
  rather than implicitly reopening a user's archived thread. Same rename probe.
- §15.6: **history-before-response is false**. After `turn/start` returned,
  another client's immediate `thread/turns/list(itemsView:"full")` returned no
  turns. After `turn/steer` returned, the turn existed but its `items` were empty.
  Later both inputs appeared with `userMessage.clientId` equal to their distinct
  supplied `clientUserMessageId` values. Correlation works, but response receipt
  does not prove history is already readable. The retry safety gate therefore
  fails for this build; do not silently assume it passed.
- §15.6: `thread/queue/add {threadId,input,clientUserMessageId}` returned
  `{queuedSubmission:{id,input,clientUserMessageId}}`. An immediate queue/list
  returned it in `data` with `nextCursor:null`. After it started automatically,
  queue/list was empty and the next turn's user message carried that client ID.
  Queue methods are accepted live but absent from generated `ClientRequest`;
  their small adapters must be documented and separately tested.
- §15.7: the configured `anthropic/claude-fable-5-1` model produced
  `final_answer` for a one-line reply and `commentary` then `final_answer` for
  the approval probe. No null or partial_answer phases occurred in these samples;
  that does not prove they cannot occur or establish app rendering.
- §15.11: `thread/settings/update {threadId, effort:"low"}` returned `{}`
  while idle and `thread/read` reported `reasoningEffort:"low"`; the emitted
  `thread/settings/updated` carried `threadSettings.effort:"low"`. Restoring the
  original high effort succeeded. The input field is **effort**, not
  reasoningEffort (unknown fields are ignored). Existing-model updates also
  succeeded. Method is absent from generated `ClientRequest`; use a narrow
  adapter. Reproduce: `node scripts/probes/daemon.mjs settings`.
- §15.8: the installed `/home/codex/.codex/skills/.system/imagegen/SKILL.md`
  lines 36 and 109 explicitly specify `$CODEX_HOME/generated_images/...`.
  `strings /opt/codex/current/bin/codex` includes the same default-path text and
  `generated_images` literal. This identifies the installed build's documented
  root without broadening the exemption to all of `$CODEX_HOME`. No image existed
  there during the check and no billable image was generated just for this probe.

### Live Telegram verification status

§15.8 command taps were verified live in round 2 (below). The §15.4 real-group
rate-limit soak was not run: no 429 was observed during either round, so fake
budgets remain conservative test assumptions, not measured thresholds. §15.5
bot-owned `forum_topic_*` service messages were seen as ordinary "changed the
topic name" rows in the group and produced no duplicate intent.

## Exact error-shape probes (2026-11-08, 0.164.0)

Reproduce: `node scripts/probes/daemon.mjs errors`. Two initialized connections,
only a named probe thread, wait for active status, submit a wrong turn-ID
precondition, interrupt, then steer after completion; archive in cleanup.

- Unknown UUID `thread/read`, both includeTurns false and true: code -32600,
  `thread not loaded: <requested UUID>`. An existing archived probe successfully
  returned metadata in both modes. Existence checks match the code and exact
  requested-ID message, never a broad error substring.
- Steer after completion: code -32600, `no active turn to steer`.
- Wrong precondition while active: code -32600,
  `expected active turn id `<requested>` but found `<active>``.
  The returned active ID is used for another steer, never a new turn.

## §15.13 native transcription recheck (2026-11-08, Codex 0.164.0)

Documentation-only inspection: `codex --version`, `codex app-server --help`,
`src/codex/generated/ClientRequest.ts`, `v2/UserInput.ts`, and
`ServerNotification.ts`. The generated client request union contains no
standalone transcription method. User input supports `audio`/`localAudio`;
server notifications include realtime transcript and output-audio events.
`strings` on the installed executable contains `gpt-4o-mini-transcribe` and
`thread/realtime/start`/`appendAudio`; these literals establish internal audio
code, not a supported transcript-only client RPC or its contract.

The official [App Server reference](https://learn.chatgpt.com/docs/app-server)
was checked and documents no standalone transcription RPC. The separate
[Audio API file transcription guide](https://developers.openai.com/api/docs/guides/speech-to-text)
documents `/v1/audio/transcriptions`; OpenAI also documents
[Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription).
Those provider APIs must not be confused with Codex `thread/realtime/*` sessions.
No supported standalone daemon transcription facility was established for this
installed build. Keep §8's HTTP transcription path; no native audio implementation
or billable audio probe was added. This is a bounded documentation finding,
not proof that unpublished/internal facilities cannot exist; recheck on upgrades.

## Live trial round 1 (2026-11-08, 0.164.0)

The orchestrator observed real Telegram topics and daemon notifications, with
read-only evidence in `/tmp/ctc-trial/ctc.log` and `/tmp/ctc-trial/state/state.db`.
Agent messages started with null phase, received deltas, then completed with
commentary/final_answer. Therefore phase cannot be decided from the start frame.
`TOPIC_NOT_MODIFIED` was returned by no-op topic edits and must mean success.
The trial exposed "paginated_threads is not supported yet" and
`RpcError(thread/resume): list_turns is not supported yet`; these are transient
unavailability, not proof that a thread is missing. The first error's method was
not captured, so no method attribution is inferred. RPC errors now include method.
The config path `/tmp/ctc-trial/config.toml` shared its parent with the working
folder; denying the whole parent incorrectly blocked files. Only the file itself
is denied. User decision: archive now deletes Telegram topics; unarchive recreates
one. No-op name probes detect deletion within a bounded round-robin scan; exact
`TOPIC_ID_INVALID` is treated as missing alongside "message thread not found".
`scripts/probes/trial-app.mjs` reproduces app-side start/turn/archive/unarchive
operations for the trial. The implementation agent did not restart the trial.

## Live trial round 2 (2026-11-09, 0.164.0)

Same group and bot; evidence in `/tmp/ctc-trial/ctc-round2.log` and the state
database (`sends`, `server_requests`, `topics`, `files`). Results:

- Files out (§15.8): tapping `/get_report_txt` in the final-answer message from
  the previous day queued a command while the client was down; after restart the
  bot replied with the document and caption
  `<code>/tmp/ctc-trial/work/report.txt</code> · 67 B · captured 18:17`, as a
  reply to the tap, on iOS. The snapshot was served from the per-thread registry.
- One answer per turn: with a single client instance a text task produced one
  progress line and one final message. A duplicate progress line observed once
  was caused by two client processes sharing the state database (Telegram logged
  "Conflict: terminated by other getUpdates request" and the progress send row
  had `attempts = 2`). Run exactly one instance per bot token.
- Progress: the collapsed "Done." line was judged noise because the typing status
  already shows activity; the default was changed to delete at that point,
  before the subsequent removal of progress messages described below.
- Voice: transcription via the OpenCodex gateway returned one italic transcript
  reply and one answer.
- Topic deletion → archive: deleting a topic in Telegram was detected by the
  liveness probe within one tick and archived the thread
  (`orphan_cause = "topic deleted"`, `codex_archived = 1`); `thread/unarchive`
  from the probe script recreated the topic with the "topic recreated" note and
  the file registry survived (it is keyed by thread).
- Scope: a thread outside `include_cwd_prefixes` with an earlier tombstone row
  was recreated because the scope filter only ran for tombstone-free threads;
  fixed so scope applies to every discovery and recreation.
- Approvals (S15): with the daemon's `approvals_reviewer = "auto_review"` the
  reviewer approved that particular command itself. Delegated requests (for
  example computer-use approvals) still reach connected clients, per user report. With `[codex] approvals_reviewer = "user"` forwarded on
  `thread/start`/`thread/resume`, `item/commandExecution/requestApproval`
  arrived with `availableDecisions = ["accept", {acceptWithExecpolicyAmendment},
  "cancel"]` (no `decline`) and a `proposedExecpolicyAmendment` prefix; the card
  showed those three choices, "cancel" ended the turn with "Turn interrupted.".
  Cards now include the reason, the command and the proposed prefix rule.
  Rechecked on the final build: the card showed reason, command, cwd and the
  proposed prefix with "Approve once" / "Approve, remember prefix" /
  "No, stop turn"; the user confirmed the flow worked.
- Progress messages: even deleted at turn end, the transient "Working…" and
  "Done." lines were judged noise. Progress messages and their configuration
  were subsequently removed; typing is the only activity signal.
- Steering: `turn/steer` was accepted; a turn that looked stuck was an upstream
  provider 429 lasting about 11 minutes, surfaced as model errors, not a client
  defect.
