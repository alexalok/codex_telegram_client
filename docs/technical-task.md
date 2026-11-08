# codex_telegram_client — Technical Task

Status: draft v2, under review. Implementation has not started.

## 1. Purpose

A Telegram client for Codex. One running instance serves one Codex installation
(one Linux account, one Codex daemon) and one Telegram supergroup with Topics
enabled. Every Codex thread is a topic in that supergroup; every topic is a Codex
thread. Typing into a topic is equivalent to typing into the Codex app's input
field for that thread. Creating, renaming and archiving on either side is
mirrored to the other, with the limits stated in §6.8.

The client connects to the Codex app-server daemon that already runs for the
account, the same way the Codex desktop app does. It does not spawn its own
Codex process, does not wrap other coding agents, and does not reimplement
anything the daemon already provides (thread storage, naming, status, history,
approvals, skills, models).

This document replaces the cc-connect fork as the specification of the Telegram
surface. Behaviors inherited from that fork are listed in §14 with their new
mechanism.

## 2. Goals and non-goals

Goals

- Codex-first and Codex-only. No agent abstraction layer.
- Thin client over the daemon: Telegram is a rendering and input layer.
- Transparent conversion of Codex protocol events into Telegram messages and of
  Telegram updates into protocol calls. The user's text is modified only in the
  two cases listed in §7.4 and nowhere else.
- Small codebase, few dependencies, every behavior implemented as a handler on
  a daemon notification or a Telegram update so new behaviors are additive.
- Type-exact protocol usage via bindings generated from the installed Codex.
- Correct after restarts and reconnects: every side effect is preceded by a
  persisted intent, every destructive action is confirmed, and reconciliation
  never relies on a notification having been seen.

Non-goals (for this iteration)

- Direct messages with the bot. Only the configured supergroup is served.
- Multiple supergroups or multiple Codex installations per process. Run one
  process per account.
- Other messaging platforms or other agents.
- Full transcript mirroring of turns typed in the app or CLI (§6.7 says what is
  mirrored).
- Text-to-speech, realtime voice conversation, audio-to-model input.
- Deleting Telegram topics for any reason other than an explicit `thread/deleted`.

## 3. Verified environment facts

Checked on the target host (Codex CLI 0.164.0, Node 24.21); details and the
commands used are in `docs/protocol-notes.md`. Items marked *unverified* are
assumptions the work breakdown (§15) verifies before the dependent feature is
built.

1. Each account runs `codex app-server daemon`. Control socket:
   `~/.codex/app-server-control/app-server-control.sock` (symlink into
   `/tmp/codex-daemon-<uid>/`, mode 0700). `daemon_auto_start` is enabled and
   `codex app-server daemon start` is idempotent.
2. The socket speaks WebSocket carrying JSON-RPC 2.0; a plain HTTP upgrade
   returns `101` with no authentication. `codex app-server proxy` relays stdio to the
   same socket and is what the desktop app uses over SSH.
3. Methods used by this design: `initialize`, `thread/start|resume|archive|unarchive|list|loaded/list|read|turns/list|items/list|name/set|settings/update|unsubscribe`,
   `turn/start|steer|interrupt`, `thread/queue/add`, `skills/list`, `model/list`,
   `account/rateLimits/read`. The daemon lists its full method set in the error
   text for an unknown method.
4. Notifications used: `thread/started`, `thread/archived`, `thread/unarchived`,
   `thread/deleted`, `thread/closed`, `thread/name/updated`, `thread/status/changed`,
   `turn/started`, `turn/completed`, `item/started`, `item/completed`,
   `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/commandExecution/outputDelta`,
   `turn/plan/updated`, `model/rerouted`, `serverRequest/resolved`, `error`, `warning`.
   *Unverified:* which of the thread lifecycle notifications are delivered to
   every connection and which only for subscribed threads (§15.2 records this).
5. Server requests (daemon → client): `item/commandExecution/requestApproval`,
   `item/fileChange/requestApproval`, `item/permissions/requestApproval`,
   `item/tool/requestUserInput`, `item/tool/call`, `mcpServer/elicitation/request`,
   `account/chatgptAuthTokens/refresh`, `attestation/generate`, legacy
   `execCommandApproval` and `applyPatchApproval`. *Unverified:* whether a request is
   re-issued on `thread/resume` after the connection that received it closed
   (§15.9).
6. `turn/start.input[]` accepts `text {text, text_elements[]}`, `localImage {path}`,
   `image {url|fileId}`, `localAudio {path}`, `audio {url}`, `skill {name,path}`,
   `mention {name,path}`. `turn/start` also accepts `clientUserMessageId`. There is no
   generic file input. `localAudio` is forwarded to the model as audio input, not
   transcribed.
7. `thread/realtime/*` is the app's realtime voice conversation mode. It drives a
   realtime model; it is not a transcription endpoint. Neither it nor
   `localAudio` yields a transcript the client could show or edit, so neither is
   used for voice in this iteration (§8.3).
8. `Thread` records carry `id`, `name`, `preview`, `cwd`, `source`, `originator`,
   `parentThreadId`, `ephemeral`, `status`, `createdAt`, `recencyAt`, `model`,
   `reasoningEffort`. `thread/list` is backed by the rollout store, so CLI-created
   threads appear there. *Unverified:* whether a thread started with
   `thread/start` but without any turn appears in `thread/list` (§15.5 assumes not).
9. OpenCodex (`http://127.0.0.1:10101/v1`) serves `POST /v1/audio/transcriptions`
   (multipart, one file ≤ 25,000,000 bytes, model `gpt-4o-transcribe` as the
   subscription identifier, optional `language` and `prompt`).
10. `codex app-server generate-ts --out <dir>` emits TypeScript for the protocol.

Telegram Bot API constraints the design is built around (from the Bot API
reference and FAQ): about 20 messages per minute per group, shared by all
topics; `retry_after` on 429; 4096 characters per text message; 64 bytes of
callback data; bot command names `[a-z0-9_]{1,32}` and at most 100 registered
commands; `getFile` downloads up to 20 MB and uploads up to 50 MB; forum topic
names up to 128 characters and icons only from `getForumTopicIconStickers`;
`deleteForumTopic` requires `can_delete_messages`; `getUpdates` returns at most 100
updates per call and Telegram keeps undelivered updates for 24 hours; the Bot
API has no call that lists topics or reads a topic's name or closed state;
reactions are limited to a fixed emoji set (👀, ✍, 👌, 💔 are in it; ✅ and ❌ are
not); a message in a topic that is not an explicit reply carries
`reply_to_message` pointing at the topic's creation service message, which
includes `forum_topic_created.name`.

## 4. Architecture

```
Telegram Bot API  ◄──long polling / sendMessage / forum topic API──►  codex_telegram_client
                                                                           │
                                                                     JSON-RPC 2.0 over
                                                                     WebSocket over
                                                                     Unix socket
                                                                           ▼
                                                            codex app-server daemon (per account)
```

Modules (one directory each under `src/`):

- `codex/` — daemon connection: socket discovery, WebSocket client, JSON-RPC
  correlation, notification dispatch, server-request dispatch, reconnect,
  daemon auto-start. Exposes typed `request(method, params)` and `on(method, handler)`.
  Contains the generated protocol types.
- `telegram/` — Bot API client (grammY), update routing restricted to the
  configured supergroup, forum topic operations, a single prioritized send/edit
  queue per chat, HTML rendering helpers, file upload/download.
- `sync/` — thread ↔ topic mapping in both directions, intent rows, reconcile.
- `turns/` — input assembly into `turn/start` / `turn/steer`, and the renderer
  that turns item notifications into Telegram messages, with persisted item →
  message mapping so a restart mid-turn recovers.
- `files/` — inbound staging; outbound registry, snapshots, `/get`.
- `voice/` — the one transcription provider.
- `render/` — Markdown → Telegram HTML, chunking, path rewriting.
- `store/` — SQLite (`node:sqlite`), schema in §12.
- `config/` — TOML loading and validation.
- `cli.ts` — `run`, `doctor`, `link`.

Design rules: every feature is a handler on a daemon notification or a Telegram
update; anything that must survive a restart is a row in §12; every
side-effecting operation that can be retried writes an intent row first and is
serialized per key; destructive operations require positive confirmation from
the authoritative side.

## 5. Daemon connection

5.1 Discovery. `codex.socket` defaults to
`$CODEX_HOME/app-server-control/app-server-control.sock` with `CODEX_HOME` defaulting to
`~/.codex`. `codex.transport = "proxy"` instead spawns `codex app-server proxy` and runs
the WebSocket handshake over its stdio.

5.2 Handshake. `initialize` with `clientInfo = { name: "codex_telegram_client", title: "Telegram", version }`
and `capabilities.experimentalApi = true`, then `initialized`. The name is recorded
by the daemon as the originator of threads this client starts; keep it stable.

5.3 Auto-start and reconnect. On connection failure, run
`codex app-server daemon start` once, then retry with exponential backoff (1 s → 60 s).
After five minutes of continuous downtime post one notice in General; post one
more when the connection returns. Every outstanding JSON-RPC request is failed
with a distinct `ConnectionLost` error when the socket closes; callers decide
per §7.8 whether the operation may be retried.

5.4 Subscriptions. Item-level notifications arrive only for threads this
connection has started or resumed. On connect and reconnect the client calls
`thread/loaded/list` and `thread/resume`s every mapped, non-archived thread in it.
On every reconcile tick (§6.6) it diffs `thread/loaded/list` again and resumes
mapped threads that became loaded since, so turns started from the app on an
older thread are rendered. Other mapped threads are resumed lazily on the first
Telegram message to their topic. The client never calls `thread/unsubscribe`;
the daemon owns unloading. *Verify in §15.2:* `thread/resume` on a loaded thread
rejoins without side effects.

5.5 Version check. At startup compare `codex --version` with
`src/codex/generated/VERSION`; log a warning on mismatch. Nothing else.

## 6. Topics and threads

6.1 Scope and permissions. `telegram.chat_id` is a supergroup with Topics enabled.
The bot must be an administrator with `can_manage_topics` and
`can_delete_messages` (the latter for General cleanup, §6.3). Updates from other
chats are ignored and logged once per chat id. Only `telegram.allowed_user_ids`
may interact; messages, callbacks and service updates from others are ignored
silently. Both settings are required; `ctc link` prints them and `ctc doctor`
verifies the rights.

6.2 Mapping. One row per topic in `topics` (§12) with `state ∈ {creating_topic, creating_thread, pending_thread, active, closed, orphaned}`
and the last known Telegram name and closed flag. All creation and lifecycle
work for a given thread id or topic id runs under an in-process mutex keyed by
that id, and the reconcile holds the same mutexes, so live notifications and
reconcile cannot act on the same thread concurrently.

6.3 Telegram → Codex.

- **Message in General** is the "new chat" input. Steps, each resumable from
  the `topics` row: insert `(state=creating_topic, opener_message_id)`;
  `createForumTopic` with a provisional name (first 40 characters of the text,
  or "Voice message" / "Image" / "File" for media openers) and record
  `message_thread_id`; `forwardMessage(s)` of the opener into the topic (keeps the
  author and media natively; albums use `forwardMessages`); delete the original
  from General; set `state=pending_thread`; then process the forwarded copy as a
  message in a mapped topic (next bullet), which creates the thread. If any
  step fails after `createForumTopic` succeeded, the row keeps the topic id and the
  startup/reconcile resolver finishes the remaining steps; if the response to
  `createForumTopic` was lost, the row stays in `creating_topic` and the resolver
  posts one message in General asking the operator to run `/sync` after checking
  for a duplicate topic, rather than creating another.
- **Message in a topic in state `pending_thread`** (just created in Telegram or by
  the General flow): insert intent `state=creating_thread`, call `thread/start`
  (`cwd` from the pending cwd set by `/new` or `codex.default_cwd`), store the
  thread id, `thread/name/set` to the topic's name, set `state=active`, then send
  the turn. The thread is created on the first message, not on topic creation,
  so an unused topic never has a thread with no rollout (§3.8).
- **Message in an `active` topic**: assemble input (§7) and send. If the thread
  has a running turn (tracked from `turn/started`/`turn/completed`), use `turn/steer`
  when `turns.busy_policy = "steer"` (default) or `thread/queue/add` when `queue`.
  If `turn/steer` fails because the turn just ended, fall back to `turn/start`.
- **Message in a topic the client does not know**: the topic was created in
  Telegram while the client was down or before linking. Its name is taken from
  `reply_to_message.forum_topic_created.name` when present, otherwise the
  provisional rule applies. Insert `pending_thread` and continue as above.
- `forum_topic_created` service message → insert `pending_thread` with the name and
  reply with a one-line acknowledgement. No daemon call yet.
- `forum_topic_edited` with a name → if the name differs from the stored
  Telegram name: store it, `thread/name/set`. Icon-only edits are ignored.
- `forum_topic_closed` → store closed, `thread/archive`. `forum_topic_reopened` → store
  open, `thread/unarchive`. Service messages whose `from` is the bot itself are
  ignored (they are echoes of §6.4), and "not modified" errors from the Bot API
  are treated as success.
- Topic deletion is not reported by the Bot API. It is detected when a send
  fails with "message thread not found": the row becomes `orphaned` and, if
  `sync.archive_on_topic_deleted` (default true), `thread/archive` is called.
- A message in a closed topic (admins can still post): reply with "this chat is
  archived; reopen the topic to continue". No turn is sent.

6.4 Codex → Telegram.

- `thread/started` is buffered until no `thread/start` request from this client is
  outstanding, then handled: if the thread id is already in `topics` (the client
  created it) nothing happens. Otherwise, if the thread is not ephemeral, has no
  `parentThreadId`, and passes the `sync.include_*` filters: insert
  `(thread_id, state=creating_topic)`, `createForumTopic` named from `thread.name` or the
  first 40 characters of `preview` (truncated to 128), store the topic id, set
  `active`, `thread/resume` so its turns render, and post the `preview` as a quoted
  line labelled with the source (§6.7).
- `thread/name/updated` → if the name differs from the stored Telegram name:
  `editForumTopic(name)` (truncated to 128) and store it.
- `thread/archived` → `closeForumTopic`, state `closed`. `thread/unarchived` →
  `reopenForumTopic`, state `active`.
- `thread/deleted` → `deleteForumTopic` and delete the row. This is the only path
  that deletes a topic.
- `thread/status/changed`, `turn/started`, `turn/completed` and outstanding server
  requests drive the topic icon (§6.5).

6.5 Status icons. At startup fetch `getForumTopicIconStickers` and validate the
configured ids in `telegram.icons` against it; an empty value disables icon changes
for that state, all empty disables the feature. States: `running` (between
`turn/started` and `turn/completed`), `waiting` (a server request is pending on the
thread), `idle`. Edits are coalesced to at most one per topic per 5 s and go
through the low-priority lane of the send queue. Telegram shows a service
message in the topic for each icon change; the feature is on only when icons
are configured, and the fork's users accepted that trade-off.

6.6 Reconcile. Runs on startup, on every reconnect, every
`sync.reconcile_interval_s` (default 60), and on `/sync`. It is not destructive.

1. Resolve unfinished intents: rows in `creating_topic` without a topic id (ask
   the operator, see §6.3), rows in `creating_topic` with a topic id (finish the
   remaining steps), rows in `creating_thread` (call `thread/read` on the stored id
   if any; otherwise the `thread/start` result is unknown and the row returns to
   `pending_thread`; a duplicate thread, if one was created, is found by the
   discovery step below and gets its own topic, which the operator can archive).
2. Discovery: page `thread/list` (non-archived, 100 per page) and for each thread
   with `recencyAt` newer than `sync_state.discovery_cutoff`, no mapping and passing
   the filters, handle it as `thread/started`. The cutoff is set on first run per
   `sync.backfill` (`none`: now; `all`: 0; a duration such as `"7d"`) and is
   never moved backwards.
3. State check for mapped threads: for every `active` or `closed` row call
   `thread/read` (batched, at most 20 per tick, oldest-checked first, so a large
   history costs nothing per tick). Archived while the topic is open → treat as
   `thread/archived`; active while the topic is closed → `thread/unarchived`; name
   differs → `editForumTopic`; not found on two consecutive ticks → `closeForumTopic`
   and state `orphaned`, never delete.
4. Loaded check: `thread/loaded/list` diffed against resumed threads (§5.4).

Live notifications give latency; this loop gives correctness after downtime and
covers CLI-created threads, which never notify.

6.7 Turns started elsewhere. When a resumed thread emits `turn/started` for a turn
whose `userMessage` item does not carry a `clientUserMessageId` this client issued,
the user text is posted in the topic as a quote labelled by what is known: the
thread's `source` (`app`, `CLI`, `VS Code`, otherwise `external`). No person's name is
attached, since the protocol does not identify who typed. The turn is then
rendered like any other. `sync.mirror_external_turns` (default true) disables the
quote only; the rendering of the reply is always on.

6.8 Known limits of two-way sync. Telegram does not let a bot list topics or
read a topic's current name or closed state, and keeps undelivered updates for
24 hours. Renames and closes made in Telegram during a longer outage are
therefore lost and Codex's state wins at the next reconcile. Within 24 hours the
startup drain (§9.9) applies them. `/sync` reports what it changed.

## 7. Input: Telegram → turn/start

7.1 Text. The message text becomes one `text` input. Formatting entities are
flattened to plain text except `pre`/`code` (rendered as fenced or inline Markdown)
and `text_link` (rendered as `[text](url)`). Leading `/command@botname` has the
`@botname` stripped before command matching.

7.2 Images. Photos and image documents are downloaded to the inbox (§7.5) and
passed as `localImage { path }`. The caption, if any, is the `text` input; a
caption-less image is sent with no text item. Media groups are collected for
1 s and sent as one turn.

7.3 Voice and audio (§8). The transcript is the `text` input. The audio file is
not staged and not mentioned to the model.

7.4 Other files, and the two text transformations. The protocol has no file
input, so a document is saved into the inbox and a line is appended to the text:

```
Attached file: /abs/inbox/report.pdf
```

with a `text_elements` entry whose `byteRange` covers the path in UTF-8 byte offsets
(`Buffer.byteLength`) and `placeholder` is the file name. Whether the desktop app
renders such a span as an attachment chip is unverified and not a requirement.
The second transformation: when the user replies to a bot message, the replied
text is prepended as a Markdown blockquote so the model knows what is being
answered. These are the only two cases where the client changes what the user
typed.

7.5 Inbox. `<state_dir>/threads/<thread_id>/inbox/` holds files received for a
thread. Names are the Telegram file name reduced to a safe basename (path
separators and control characters removed, `..` rejected, 200-byte limit),
otherwise `<kind>-<message_id>.<ext>`; collisions get `-N`; files are created
exclusively (`wx`). Files over 20 MB are refused before download with a reply
explaining the Bot API limit. The directory is removed on `thread/deleted`.

7.6 Skills and commands. `skills/list` is fetched at connect and every 10 minutes.
A message starting with `/<word>` is resolved in this order: client command (§11),
`/get_…` (reserved prefix; unknown slug → "not found", never forwarded), skill
whose name equals `word` or equals `word` with `_` mapped back to `-` → `skill { name, path }`
followed by the rest as `text`; otherwise the message is sent as plain text
unchanged. `setMyCommands` (scoped to the chat) registers client commands plus
skills whose mapped names are valid `[a-z0-9_]{1,32}`, up to the 100-command cap,
most recently used first. *Verify in §15.6* by capturing an app frame whether the
app also includes the `$skill` text in the `text` item, and mirror it.

7.7 Sender attribution. The sender and update id are stored per input
(§12 `inputs`). Nothing about the sender is added to the prompt.

7.8 Delivery and deduplication. Every accepted update is written to `inputs`
before any daemon call, keyed by `update_id`, with the `clientUserMessageId` the
client will send (a UUID). If `turn/start` or `turn/steer` fails with
`ConnectionLost`, the row stays `pending`; after reconnect the client checks
`thread/turns/list` for a `userMessage` carrying that `clientUserMessageId` and
either marks the input `sent` or retries once. *Verify in §15.6* that
`clientUserMessageId` is echoed on the `userMessage` item; if it is not, the
fallback is comparing the text of the last user message and the input stays
`uncertain` with a note in the topic.

## 8. Voice transcription

8.1 Provider: `POST {voice.base_url}/audio/transcriptions` with multipart `file`
(uploaded as `voice.ogg`, `audio/ogg`; Telegram serves voice notes as `.oga` and
OpenAI-style endpoints infer the container from the name), `model` (default
`gpt-4o-transcribe`), optional `language`, bearer `voice.api_key`. Pointed at
OpenCodex this uses the ChatGPT subscription; pointed at api.openai.com, Groq
or OpenRouter it uses that key. No ffmpeg. Audio documents in other containers
are uploaded with their own name and the provider's error, if any, is shown.
Voice files over 20 MB are refused per §7.5; the endpoint's 25,000,000-byte
limit is checked before upload.

8.2 Presentation. The transcript is posted as an italic reply to the voice
message before the turn starts. On failure the error is posted and no turn
starts.

8.3 Codex-native paths, and why not now. `localAudio` sends audio to the model;
the text never exists for the user to see or correct and it depends on the
selected model and gateway accepting audio. `thread/realtime/*` is a realtime
conversation session that produces model output of its own. Neither is a
transcription facility. They are not implemented in this iteration; §15.13 is a
time-boxed, documentation-only check per Codex release so the decision can be
revisited without redesign.

## 9. Output: notifications → Telegram

9.1 Send queue. One queue per chat with four lanes in priority order: (1) final
agent text, approvals, questions, errors; (2) new progress/transcript/notice
messages; (3) streaming edits; (4) icon edits, reactions, typing. A token bucket
sized from `telegram.group_messages_per_minute` (default 18) governs sends; edits
are governed by a second bucket (`telegram.edits_per_minute`, default 60) since
Telegram does not publish an edit budget and the number must be tuned. A 429
`retry_after` pauses the whole chat queue for that duration. Lane 3 items for the
same message collapse to the newest; lane 4 items for the same topic collapse
likewise. Backfill topic creation (§6.6) is lane 2.

9.2 Agent message streaming. `item/started(agentMessage)` creates a placeholder
and a `rendered_items` row; deltas accumulate and are flushed by `editMessageText`
no more often than `telegram.stream_edit_interval_ms` (default 1500, multiplied by
the number of concurrently streaming turns, so five parallel turns edit every
7.5 s each) and only when the rendered text changed. Before each edit, open
Markdown constructs (fences, emphasis, links) are closed so the HTML is valid.
`item/completed` renders the final text from the item alone, so a renderer that
missed every delta still produces the right message; it edits the messages in
`rendered_items` and posts continuations only as needed. Text over 4096
characters splits at paragraph or fence boundaries, falling back to a hard split
at a UTF-16 code unit boundary outside tags; each chunk is independently valid
HTML (open tags re-closed and re-opened across chunks). If Telegram rejects the
HTML the chunk is sent as plain text.

9.3 Rendering. CommonMark → Telegram HTML: headings → bold lines; tables →
`<pre>`; nested lists flattened with indentation; quotes over 6 lines →
`<blockquote expandable>`; links preserved; local paths per §9.6.

9.4 Progress. Reasoning summaries, command executions, file changes, MCP tool
calls, web searches and plan updates are shown per `telegram.progress`:

- `off`: agent messages only;
- `compact` (default): one progress message per turn, edited in place (lane 3),
  holding the latest reasoning headline and the last 8 actions in an expandable
  blockquote; on `turn/completed` it is deleted (`telegram.progress_keep = "delete"`)
  or collapsed to one line (`"collapse"`, default).

9.5 Turn end and errors. `turn/completed` with a status other than completed posts
one line. Thread-scoped `error` notifications are posted with tokens redacted.
`model/rerouted` posts one line. Rate limits are shown only by `/status`.

9.6 Local paths in output. Processing happens once, at `item/completed`, never on
deltas. Markdown links and bare absolute paths are considered only when the
resolved path is inside `files.allowed_roots` (default: the thread cwd, the
thread's inbox, `/tmp`) and exists as a regular file:

- image extension → the image is sent with `sendPhoto` as a reply to the agent
  message (`sendDocument` if over 10 MB, if either side exceeds 10000 px, or if
  width+height exceeds 10000; also when `sendPhoto` fails), once per message even
  if referenced twice; the link text remains as plain text;
- link with a `:line` suffix → `<code>app.py:12</code>`, no command; these are
  navigation aids;
- any other file → registered (§9.7) and rendered as
  `<code>report.pdf</code> /get_report_pdf`, where the command token is a bot
  command entity. Tapping a command entity in Telegram clients sends it as a
  message in the same topic; this is standard client behavior and is confirmed
  manually in §15.8 on iOS, Android and desktop.

Paths outside the allowed roots or not existing are left as code spans. Codex
is never told about this mechanism.

9.7 File registry. Immutable rows in `files` keyed by content: identity is
`(thread_id, path, sha256)`. The same path with the same hash referenced again
reuses its row and slug; the same path with different content gets a new row and
a new slug, so a command tapped in a message from ten turns ago delivers the
bytes that message referenced even if the file changed since.

- On registration the file is copied with `fs.copyFile(src, dst, COPYFILE_FICLONE)`
  (reflink where the filesystem supports it, a copy otherwise; never a hard
  link, which would share the inode) into
  `<state_dir>/threads/<thread_id>/outbox/<file_id>/<basename>` when the size is
  within `files.snapshot_max_bytes` (default 50 MB, the upload limit). Larger
  files get a row without a snapshot and `/get` explains the limit.
- Slug: take `path.parse(basename)` → `name`, `ext`; lower-case and map every
  character outside `[a-z0-9]` to `_` in each; collapse runs of `_`; if `name` has
  fewer than two alphanumerics use `file`; the slug is `<name>[_<n>]_<ext>` (or
  `<name>[_<n>]` without extension), with `n` the smallest integer ≥ 1 that makes
  it unique within the thread, allocated in the same transaction as the row;
  truncate `name` so that `/get_<slug>` fits 32 characters before testing
  uniqueness. `report.pdf` → `report_pdf`, next distinct content → `report_1_pdf`.
- `/get_<slug>` (tapped) or `/get <slug>` (typed) sends the snapshot with
  `sendDocument` as a reply to the command. Without a snapshot: if the live file
  still matches the stored size and sha256 it is sent, otherwise the user is
  told the file changed and the live version is sent with that note.
- The registry is per thread, which in Telegram is per topic; this matches
  "throughout the chat".

The command form is a deviation from the requested `/get file-name.txt`: a tappable
command entity cannot contain spaces, dots or hyphens, and tapping `/get` in
`/get file-name.txt` would send only `/get`. See D6.

9.8 Approvals and questions. Each server request is stored in `server_requests`
with a local short id used in callback data (`a:<local_id>:<n>`, well under 64
bytes). Buttons are built from the decisions the request actually offers
(approval requests expose their accepted decision values; the client renders one
button per value plus "decline"); `item/tool/requestUserInput` renders one message
per question with option buttons, numbered buttons when labels are long, and
accepts free text only as a reply to that question message, so a plain message
in the topic is always a steer, never an answer. Callbacks and replies are
checked against `allowed_user_ids`. Resolution is atomic: the first valid answer
updates the row and later taps get "already answered". Requests the client has
no UI for (`item/tool/call`, `attestation/generate`, `account/chatgptAuthTokens/refresh`,
`mcpServer/elicitation/request`) are answered immediately with JSON-RPC error
`-32601` so a turn never hangs on them. On disconnect all open requests are marked
`stale` and their keyboards replaced with "expired"; whether the daemon re-issues
them on `thread/resume` is verified in §15.9 and, if so, the new request replaces
the stale message in place.

9.9 Receipts and presence. Reactions use emoji from the allowed set: 👀 on
accept, ✍ on the first `item/started`, 👌 on success, 💔 on failure; all
configurable, and a rejected reaction is ignored. For General openers the
reaction targets the forwarded copy. `sendChatAction(typing)` is refreshed every 4 s
while a turn runs. Both are switchable.

9.10 Downtime. On startup the client pages `getUpdates` until empty. Service
updates (`forum_topic_*`) are applied normally; user content older than the
startup moment is not executed. Per affected topic one notice is posted
("3 messages between 14:02 and 14:20 were not processed; resend what is still
relevant"); if the oldest skipped update is near the 24-hour horizon the notice
says the count is a lower bound. The last processed `update_id` is persisted.

## 10. Configuration

`~/.config/codex_telegram_client/config.toml` (override with `--config`). Secrets
come from environment variables named in the file. Required keys:
`telegram.token_env`, `telegram.chat_id`, `telegram.allowed_user_ids` (non-empty); the
client refuses to start without them. Everything else has a default.

```toml
[telegram]
token_env = "CTC_TELEGRAM_TOKEN"
chat_id = -1001234567890
allowed_user_ids = [12345678]
progress = "compact"                # off | compact
progress_keep = "collapse"          # delete | collapse
stream_edit_interval_ms = 1500
group_messages_per_minute = 18
edits_per_minute = 60
reactions = true
typing = true

[telegram.icons]                    # custom emoji ids from getForumTopicIconStickers; empty = no icon changes
idle = ""
running = ""
waiting = ""

[codex]
socket = ""                         # default: $CODEX_HOME/app-server-control/app-server-control.sock
transport = "socket"                # socket | proxy
default_cwd = ""                    # default: $HOME

[sync]
reconcile_interval_s = 60
backfill = "none"                   # none | all | "7d"
include_sources = ["appServer", "cli", "vscode"]
include_cwd_prefixes = []           # empty = all
mirror_external_turns = true
archive_on_topic_deleted = true

[turns]
busy_policy = "steer"               # steer | queue

[voice]
enabled = true
base_url = "http://127.0.0.1:10101/v1"
api_key_env = "CTC_VOICE_API_KEY"
model = "gpt-4o-transcribe"
language = ""

[files]
snapshot_max_bytes = 52428800
allowed_roots = []                  # added to: thread cwd, thread inbox, /tmp

[state]
dir = "~/.local/state/codex_telegram_client"
```

`ctc doctor` validates the file, connects to the daemon, calls `getMe` and
`getChat`, checks `is_forum`, `can_manage_topics` and `can_delete_messages`, validates
icon ids, and checks the voice endpoint with a 1 s silent clip.

## 11. Client commands

| Command | Scope | Effect |
|---|---|---|
| `/stop` | topic | `turn/interrupt` |
| `/status` | topic or General | thread id, model, effort, cwd, running state, rate limits, pending requests |
| `/model [name]` | topic | buttons from `model/list`, or set via `thread/settings/update` |
| `/effort [level]` | topic | same for reasoning effort |
| `/archive` | topic | `thread/archive` (topic closes through §6.4) |
| `/get_<slug>`, `/get <slug>` | topic | deliver a registered file (§9.7) |
| `/sync` | General | run the reconcile now and report counts and unresolved intents |
| `/new [cwd]` | General | record `cwd` for the next thread created from General (one-shot) |

*Verify in §15.11* whether `thread/settings/update` or `turn/settings/update` is the
right call outside a running turn; the table assumes the former.

## 12. Data model

SQLite at `<state_dir>/state.db`, WAL mode, migrations numbered in `store/migrations/`.

```
topics            thread_id TEXT UNIQUE NULL, message_thread_id INTEGER UNIQUE NULL,
                  state TEXT, tg_name TEXT, tg_closed INTEGER, codex_name TEXT,
                  opener_message_id INTEGER NULL, pending_cwd TEXT NULL,
                  missing_ticks INTEGER DEFAULT 0, created_at, updated_at
sync_state        key TEXT PK, value TEXT            -- discovery_cutoff, last_update_id, last_reconcile_at
inputs            update_id INTEGER PK, thread_id, message_thread_id, message_id, user_id,
                  client_user_message_id TEXT UNIQUE, kind TEXT, state TEXT  -- pending|sent|uncertain|failed
                  , turn_id TEXT NULL, created_at
turns             turn_id TEXT PK, thread_id, started_by TEXT,   -- telegram|external
                  progress_message_id INTEGER NULL, started_at, completed_at NULL, status TEXT NULL
rendered_items    item_id TEXT PK, thread_id, turn_id, message_ids TEXT (JSON array), last_text_hash TEXT
files             file_id INTEGER PK, thread_id, path TEXT, sha256 TEXT, size INTEGER, mtime INTEGER,
                  slug TEXT, snapshot_path TEXT NULL, first_message_id INTEGER, created_at,
                  UNIQUE(thread_id, path, sha256), UNIQUE(thread_id, slug)
server_requests   local_id INTEGER PK, thread_id, turn_id, rpc_id TEXT, method TEXT, params TEXT (JSON),
                  message_ids TEXT (JSON), state TEXT,  -- open|answered|stale|expired
                  answer TEXT NULL, created_at, resolved_at NULL
inbox_files       id INTEGER PK, thread_id, message_id, path, size, created_at
```

## 13. Protocol bindings and upgrades

`npm run protocol:generate` runs `codex app-server generate-ts --out src/codex/generated`,
records `codex --version` in `src/codex/generated/VERSION`, and the result is
committed. `npm run protocol:diff` regenerates into a temporary directory and
prints the diff, for use when upgrading Codex on the host. No CI dependency on a
Codex binary.

## 14. Behaviors carried over from the cc-connect fork

| cc-connect fork feature | Here |
|---|---|
| Native private topic openers (#1) | Not needed: General-message flow (§6.3) |
| Resume failure policy (#2) | `thread/resume` failure posts an error; no silent new thread |
| Downtime summaries (#3) | §9.10 |
| Sessions across directories (#4) | `thread/list` without cwd filter |
| Voice via Realtime gateway (#9) | §8, HTTP endpoint |
| Read receipts (#10) | §9.9 |
| Topic sync, supergroup sync, archive sync (#7, #11, #15, #17) | §6.4, §6.6 |
| Native skills from slash commands (#13) | §7.6 |
| Topic status icons (#12) | §6.5 |
| Long button labels (#20) | §9.8 |
| Persistent typing (#22) | §9.9 |
| Busy-message steering and `/queue` (#21) | `turns.busy_policy` |
| Rich replies and collapsed progress (#23) | §9.2–9.4 |
| Shared Codex server (#25) | The only mode (§5) |
| Preserve session on effort change (#26) | `thread/settings/update` on the same thread |
| Captionless images (#27) | §7.2 |
| Response files without agent-side commands (#28) | §9.6–9.7 |

## 15. Work breakdown

Order is dependency order. Items marked *verify* record their outcome in
`docs/protocol-notes.md` and, if the outcome contradicts this document, the
document is updated before the dependent code is written.

1. Scaffold: TypeScript strict, ESM, Node 24, `tsx` dev, `tsc` build, `node:test`,
   Biome, `protocol:generate`.
2. `codex/` client with fake-server tests. *Verify:* which lifecycle notifications
   are global vs. subscription-scoped; `thread/resume` on a loaded thread is
   side-effect free; what `initialize` returns.
3. `store/` and `config/` (§12, §10).
4. `telegram/`: one-chat bot, update filter, prioritized queue with two buckets,
   forum wrappers, file transfer with size checks.
5. `sync/`: intents, both directions, reconcile, icons. *Verify:* a
   `thread/start`ed thread with no turn is or is not listed by `thread/list`; whether
   bots receive their own `forum_topic_*` service messages.
6. `turns/` input: text, images, albums, files, skills, steer/queue, inputs table.
   *Verify:* `clientUserMessageId` echo on `userMessage`; app's skill frame shape.
7. `render/` and output: streaming with `rendered_items`, chunking, HTML validity,
   progress, turn end. Recovery test: kill the client mid-turn, restart, the
   final message is posted once.
8. `files/`: classification, registry, snapshots, `/get`, native images. Manual
   check of command-entity tapping on iOS, Android, desktop.
9. Approvals and questions. *Verify:* re-issue of pending server requests on
   `thread/resume` after reconnect.
10. `voice/`.
11. Receipts, typing, downtime notices, General cleanup.
12. `ctc doctor`, `ctc link`, systemd user unit template, README.
13. Documentation-only check (2 h box): does the current Codex expose a
    transcription facility usable from a client (a method returning text for
    supplied audio without a model turn)? Record in §8.3.

## 16. Acceptance scenarios

Each becomes an integration test against a fake daemon (recorded notification
streams) and a fake Bot API, except the manual tapping check in §15.8.

1. Write in General → topic created, opener forwarded, original deleted, reply
   streams in the topic, topic renamed when Codex names the thread.
2. Create a topic in Telegram, write in it → `thread/start` happens on that first
   message, the thread has the topic's name, the reply arrives in the topic.
3. Start a thread in the app → topic appears; send a turn from the app → the
   prompt appears quoted and labelled "app"; archive in the app → topic closes;
   unarchive → reopens.
4. Close a topic in Telegram → `thread/archive`; reopen → `thread/unarchive`; the
   bot's own close does not trigger a second archive.
5. Stop the client, create two threads with the CLI and archive one in the app,
   start the client → one topic created, one closed, within one reconcile; no
   topic is deleted.
6. A mapped thread disappears from `thread/list` for one tick (simulated paging
   failure) → nothing happens; on the second tick with `thread/read` not-found →
   topic closed and marked orphaned.
7. Kill the client between `createForumTopic` and writing the mapping (fault
   injection) → on restart exactly one topic exists and the thread is created
   on the next message.
8. Send a voice note → italic transcript, then the turn runs on that text.
9. Send a photo without caption → one `localImage` input, no text item.
10. Send a PDF with caption → text ends with the attached-file line with a
    `text_elements` span whose byte range matches the UTF-8 path.
11. Codex replies `[report.pdf](/abs/out/report.pdf)` → `report.pdf /get_report_pdf`;
    Codex rewrites the file in place; tapping the old command delivers the old
    bytes; the new message gets `/get_report_1_pdf`.
12. Codex mentions `/home/codex/.codex/auth.json` → rendered as a code span, no
    command, no registration.
13. Codex replies `![chart](/abs/out/chart.png)` → photo arrives once.
14. Approval request → keyboard built from the offered decisions; tap approve →
    the turn continues; a second tap gets "already answered".
15. Write while a turn runs → `turn/steer`; write just after it ended (steer
    rejected) → `turn/start`; `/stop` interrupts.
16. Kill the client mid-stream → on restart the final agent message is posted
    exactly once by editing the placeholder.
17. Daemon restarts → the client reconnects, resumes mapped loaded threads,
    pending inputs are checked against `thread/turns/list` and not duplicated.
18. Five topics streaming at once → no 429 in the fake Bot API's budget model;
    stream intervals stretch accordingly.
19. A message from a non-allowed user or another chat, and a callback from a
    non-allowed user, are ignored.

## 17. Open decisions

Defaults chosen so work can start.

- D1 General: openers are forwarded into the new topic and deleted from
  General, so General stays empty. Needs `can_delete_messages`.
- D2 cwd for Telegram-created topics: `codex.default_cwd` (default `$HOME`), with
  `/new <cwd>` as the one-shot override. No project picker.
- D3 Archive maps to closing the topic; topics are deleted only on
  `thread/deleted`.
- D4 External turns are quoted with the thread's source label only; no person
  name.
- D5 Voice: HTTP transcription through OpenCodex; Codex-native audio paths not
  implemented (§8.3).
- D6 Outbound file commands: `/get_<slug>` command entities. This deviates from
  the requested `/get file-name.txt` because a tappable command cannot carry
  spaces, dots or hyphens; the suffix convention (`report_1_pdf`) follows the
  requested `file-name-1.txt` shape. Needs the user's confirmation. Alternative if
  tapping proves clumsy on mobile: an inline "📎 report.pdf" button per
  message, which costs one more send lane but is one tap.

