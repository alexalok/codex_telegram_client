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


## Used but not yet exercised

- `serverRequest/resolved` notification: present in the notification list; semantics
  (which side resolved, whether it fires for requests answered by another client)
  not yet observed.
- Delivery scope of `thread/started`, `thread/archived`, `thread/name/updated`,
  `thread/status/changed`: not yet established whether they are broadcast to every
  connection or only to connections subscribed to the thread.
- Whether a thread created by `thread/start` without any turn appears in `thread/list`.
- Whether `clientUserMessageId` from `turn/start` is echoed on the `userMessage` item.
- Whether pending server requests are re-issued to a new connection on `thread/resume`.
- What `initialize` returns (server version or capabilities).

Each is listed against the work item in the technical task that verifies it.

