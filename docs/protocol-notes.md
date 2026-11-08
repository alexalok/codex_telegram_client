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
  not emit it consistently and `null` must be read as "unknown". `ItemStartedNotification`
  carries the full item, so a provider-set phase is visible at `item/started`.
- `QueuedSubmission = { id, input: UserInput[], clientUserMessageId }` is what
  `thread/queue/list` returns; `thread/queue/changed { threadId }` is the notification.
- `ToolRequestUserInputQuestion = { id, header, question, isOther, isSecret, options | null }`.
- `userMessage` item: `{ id, clientId: string | null, content: UserInput[] }`.
- `ThreadListParams` has `modelProviders` ("when present but empty, includes all
  providers"), `sourceKinds` ("omitted or empty defaults to interactive sources"),
  `sortKey: "created_at" | "updated_at" | "recency_at" | "section_position"`,
  `sortDirection`, `archived`, `cwd`, `limit`, `cursor`.
- `SkillsListParams = { cwds?: string[], forceReload?: boolean }`.

## Unverified assumptions, by work item

Each item is confirmed by the §15 work item named, before code that depends on it
is written; a failed assumption updates the technical task first.

- §15.5: whether a thread created by `thread/start` with no turn appears in `thread/list`.
- §15.5: whether the daemon auto-names app-server threads (emits
  `thread/name/updated`) and whether an explicit `thread/name/set` suppresses that.
- §15.5: whether archive, unarchive and rename advance `recencyAt` (sets the
  default for `sync.full_scan_every_ticks`).
- §15.5: what `thread/list` returns when `modelProviders` / `sourceKinds` are omitted
  (the generated doc says an empty `modelProviders` means all providers and omitted
  `sourceKinds` means "interactive sources"; the client passes both explicitly).
- §15.5: whether a bot receives its own `forum_topic_*` service messages.
- §15.6: whether `clientUserMessageId` from `turn/start` is echoed as `userMessage.clientId`.
- §15.6: whether the `userMessage` item is recorded in history before the
  `turn/start` / `turn/steer` / `thread/queue/add` response is sent (gates
  `turns.retry_uncertain`).
- §15.6: whether `turn/steer` accepts `clientUserMessageId`.
- §15.6: whether `thread/queue/list` shows submissions until they start.
- §15.6: whether the app includes `$skill` in the `text` item alongside the `skill` input.
- §15.7: which phases the default models emit; whether `null` and phased agent
  messages mix within one turn; whether an answer can span several trailing
  `partial_answer` items; how the app presents `partial_answer`.
- §15.8: the directory where Codex stores generated images.
- §15.9: whether open server requests are re-issued to a new connection on
  `thread/resume`.
- §15.11: `thread/settings/update` is accepted outside a running turn.
- §15.11: app rendering of `text_elements` spans (not a requirement, informational).

## §15.2 live connection probes (2026-11-08)

Method: Node 24 `ws` clients A/B/C connect directly with `createConnection` using
`net.connect` on the Unix socket, initialize with experimental API enabled, then
record notifications independently. Scripts and raw evidence from this run are
`/tmp/ctc-probe/probe.mjs`, `turns.mjs`, `approval.mjs`, and their
`scope-{result,events}.json`, `turn-{result,events}.json`, and
`approval-{result,events}.json` files. The probe threads were named `ctc-probe-*`
and archived afterward. No Telegram calls or daemon configuration changes were
made. These scratch artifacts are local evidence, not required runtime inputs.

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
- §15.11: `thread/settings/update` with the thread's existing model and
  reasoning effort returned `{}` while the thread was idle. This method is absent
  from generated `ClientRequest` and requires a verified compatibility adapter.

### Pending live Telegram verification

The §15.4 real-group rate-limit soak, §15.5 bot-owned forum service-message echo,
and §15.8 iOS/Android/desktop command-tap checks are pending live verification.
No Telegram credentials were provided to this probe and no real Bot API call was
made; fake budgets are conservative test assumptions, not measured thresholds.
