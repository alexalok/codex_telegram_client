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

- §15.2: delivery scope of `thread/started`, `thread/archived`, `thread/name/updated`,
  `thread/status/changed` (every connection, or subscribed connections only).
- §15.2: `thread/resume` on an already loaded thread is side-effect free.
- §15.2: whether a subscription pins a thread in memory (decides whether
  `codex.unsubscribe_idle_hours` is ever worth enabling).
- §15.2: what `initialize` returns (server version, capabilities).
- §15.2: `serverRequest/resolved` semantics (which side resolved; whether it fires
  for requests answered by another client).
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
