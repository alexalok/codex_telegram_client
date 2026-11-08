# codex_telegram_client — Technical Task

Status: draft for review. Implementation has not started.

## 1. Purpose

A Telegram client for Codex. One running instance serves one Codex installation
(one Linux account, one Codex daemon) and one Telegram supergroup with Topics
enabled. Every Codex thread is a topic in that supergroup; every topic is a Codex
thread. Typing into a topic is equivalent to typing into the Codex app's input
field for that thread. Creating, renaming and archiving on either side is
mirrored to the other.

The client connects to the Codex app-server daemon that already runs for the
account, the same way the Codex desktop app does. It does not spawn its own
Codex process, does not wrap other coding agents, and does not reimplement
anything the daemon already provides (thread storage, naming, status, history,
approvals, skills, models).

This document replaces the cc-connect fork as the specification of the Telegram
surface. Behaviors inherited from that fork are listed in §13 with their new
mechanism.

## 2. Goals and non-goals

Goals

- Codex-first and Codex-only. No agent abstraction layer.
- Thin client over the daemon: Telegram is a rendering and input layer.
- Transparent conversion of Codex protocol events into Telegram messages and of
  Telegram updates into protocol calls. Prompt text is modified only where the
  protocol has no native carrier for the information (listed explicitly in §7.4
  and nowhere else).
- Small codebase, few dependencies, every behavior implemented as a handler on
  a daemon notification or a Telegram update so new behaviors are additive.
- Type-exact protocol usage via bindings generated from the installed Codex.

Non-goals (for this iteration)

- Direct messages with the bot. Only the configured supergroup is served.
- Multiple supergroups or multiple Codex installations per process. Run one
  process per account.
- Other messaging platforms or other agents.
- Full transcript mirroring of turns typed in the app or CLI (see §6.6 for what
  is mirrored).
- Text-to-speech replies.

## 3. Verified environment facts

These were checked on the target host (Codex CLI 0.164.0, Node 24.21) and the
design depends on them. Re-verify on Codex upgrades; §12 has the procedure.

1. Each account runs `codex app-server daemon`. Its control socket is
   `~/.codex/app-server-control/app-server-control.sock` (a symlink into
   `/tmp/codex-daemon-<uid>/`, mode 0700). The feature
   `daemon_auto_start` is enabled, and `codex app-server daemon start` is idempotent.
2. The socket speaks WebSocket. A plain HTTP upgrade on the Unix socket returns
   `101 Switching Protocols` with no authentication challenge; frames carry
   JSON-RPC 2.0 messages. `codex app-server proxy` relays stdio bytes to the same
   socket and is what the desktop app uses over SSH.
3. The v2 protocol on this build offers, among others: `initialize`,
   `thread/start|resume|fork|archive|unarchive|delete|list|loaded/list|read|items/list|turns/list|name/set|unsubscribe|inject_items`,
   `turn/start|steer|interrupt`, `thread/queue/*`, `thread/attachment/add|list|remove`,
   `thread/attachmentOwner/list`, `skills/list`, `model/list`,
   `thread/realtime/start|appendAudio|appendText|appendSpeech|stop|listVoices`,
   `account/rateLimits/read`, `experimentalFeature/list`. The full list is the
   `expected one of` text the daemon returns for an unknown method.
4. Server notifications used by this design: `thread/started`, `thread/archived`,
   `thread/unarchived`, `thread/deleted`, `thread/closed`, `thread/name/updated`,
   `thread/status/changed`, `thread/queue/changed`, `thread/tokenUsage/updated`,
   `turn/started`, `turn/completed`, `turn/diff/updated`, `turn/plan/updated`,
   `item/started`, `item/completed`, `item/agentMessage/delta`,
   `item/reasoning/summaryTextDelta`, `item/commandExecution/outputDelta`,
   `item/fileChange/patchUpdated`, `model/rerouted`, `error`, `warning`,
   `account/rateLimits/updated`.
5. Server requests (the daemon asks the client): `item/commandExecution/requestApproval`,
   `item/fileChange/requestApproval`, `item/permissions/requestApproval`,
   `item/tool/requestUserInput`, `mcpServer/elicitation/request`, plus legacy
   `execCommandApproval` and `applyPatchApproval`.
6. `turn/start.input[]` accepts `text` (with `text_elements`), `localImage {path}`,
   `image {url|fileId}`, `localAudio {path}`, `audio {url}`, `skill {name,path}`,
   `mention {name,path}`. There is no generic file input. `localAudio` is forwarded to
   the model as audio input (WAV, MP3, M4A, WebM, OGG; 50 MiB decoded limit); it
   is not a transcription request.
7. `thread/realtime/*` is the app's voice conversation mode (session bound to a
   thread, `outputModality: "text"|"audio"`, audio chunks appended, transcript
   notifications for both roles). It drives a realtime model and is not a
   transcription endpoint. It is hidden from the exported schema.
8. `Thread` records carry `id`, `name`, `preview`, `cwd`, `source`
   (`cli|vscode|exec|appServer|unknown|{custom}|{subAgent}`), `parentThreadId`,
   `ephemeral`, `status`, `createdAt`, `recencyAt`, `model`, `reasoningEffort`.
   `thread/list` reads the rollout store, so CLI-created threads appear there even
   though the CLI never talks to the daemon.
9. `thread/attachment/*` is a generic persisted store keyed by
   `(threadId, attachmentType, identityKey)` with an arbitrary JSON payload, and
   `thread/attachmentOwner/list` finds threads by `(attachmentType, identityKey)`.
10. OpenCodex (the account's inference gateway at `http://127.0.0.1:10101/v1`) serves
    `POST /v1/audio/transcriptions` (multipart, one file ≤ 25,000,000 bytes, model
    `gpt-4o-transcribe` as the subscription identifier, optional `language` and
    `prompt`) on the ChatGPT subscription path. It also serves the Realtime
    transcription WebSocket (`/v1/realtime?intent=transcription`) used by the earlier
    cc-connect patch.
11. `codex app-server generate-ts --out <dir>` emits TypeScript types for the whole
    protocol (`ClientRequest`, `ServerNotification`, `v2/*`). The realtime
    methods are absent from the generated unions and need a local supplement.

## 4. Architecture

```
Telegram Bot API  ◄──long polling / sendMessage / forum topic API──►  codex_telegram_client
                                                                           │
                                                                     JSON-RPC 2.0 over
                                                                     WebSocket over
                                                                     Unix socket
                                                                           ▼
                                                            codex app-server daemon (per account)
                                                                           │
                                                      rollout store, models, skills, approvals, …
```

Modules (one directory each under `src/`):

- `codex/` — daemon connection: socket discovery, WebSocket client, JSON-RPC
  request/response correlation, notification dispatch, server-request handling,
  reconnect with backoff, daemon auto-start. Exposes typed `request(method, params)`
  and `on(notification, handler)`. Contains the generated protocol types and a
  small hand-written supplement for hidden methods.
- `telegram/` — Bot API client (grammY), update routing restricted to the
  configured supergroup, forum topic operations, message send/edit queue with
  per-chat rate limiting and 429 handling, HTML rendering, file upload/download.
- `sync/` — the thread ↔ topic mapping, both directions, plus the reconcile
  loop. Owns the SQLite tables `topics` and `sync_state`.
- `turns/` — input assembly (text, media, voice, skills) into `turn/start` or
  `turn/steer`, and the per-turn renderer that turns item notifications into
  Telegram messages (streaming agent message, progress, approvals, questions).
- `files/` — inbound attachment staging and the outbound file registry
  (`/get` commands, snapshots).
- `voice/` — transcription providers.
- `render/` — Markdown → Telegram HTML, path/link rewriting, chunking.
- `store/` — SQLite access (`node:sqlite`, built into Node 24).
- `config/` — TOML config loading and validation.
- `cli.ts` — entry point; `run`, `doctor`, `link` subcommands.

Rule of thumb for every feature: find the daemon notification or Telegram update
that carries the fact, write a handler, persist what must survive a restart in
SQLite, and keep Codex prompts untouched unless §7.4 says otherwise.

## 5. Daemon connection

5.1 Discovery. Default socket path is `$CODEX_HOME/app-server-control/app-server-control.sock`
with `CODEX_HOME` defaulting to `~/.codex`. Override with `codex.socket`. Alternative
transport `codex.transport = "proxy"` spawns `codex app-server proxy` and runs the
WebSocket handshake over its stdio, for hosts where the socket directory is not
reachable from the service's mount namespace.

5.2 Handshake. `initialize` with `clientInfo = { name: "codex_telegram_client", title: "Telegram", version }`
and `capabilities.experimentalApi = true`, then the `initialized` notification. The
client name is what the daemon records as the thread originator; keep it stable.

5.3 Auto-start. If the socket is missing or refuses the connection, run
`codex app-server daemon start` once, then retry with exponential backoff (1 s → 60 s).
Log at warn after the third consecutive failure; post one notice to the General
topic after five minutes of downtime and one when the connection returns.

5.4 Subscriptions. Item-level notifications arrive only for threads this
connection has started or resumed. On connect, and on every reconnect, the client
calls `thread/loaded/list` and `thread/resume` for every mapped, non-archived thread
that the daemon currently has loaded, so turns driven from the app are rendered.
Other mapped threads are resumed lazily on the first Telegram message to their
topic or on a `thread/started` notification. `thread/resume` on a running thread
rejoins it without side effects.

5.5 Version guard. On connect, compare the daemon's reported version to the
version the bindings were generated from; warn on mismatch, refuse to start on a
major mismatch unless `codex.allow_version_mismatch = true`.

## 6. Topics and threads

6.1 Scope. The configured supergroup (`telegram.chat_id`) must have Topics enabled
and the bot must be an administrator with `can_manage_topics`. Updates from any
other chat are ignored and logged once per chat id. Only users in
`telegram.allowed_user_ids` may interact; messages from others are ignored
silently (no reply) to avoid probing.

6.2 Mapping. `topics(thread_id PK, message_thread_id UNIQUE, name, status, created_by, created_at, archived_at)`.
Each mapping is also written to the thread as an attachment
`{ attachmentType: "telegram.topic", identityKey: "<chat_id>:<message_thread_id>", payload: { chat_id, message_thread_id, bot_id } }`
so the link survives loss of the local database and is discoverable by other
clients. On startup with an empty database the client rebuilds the table from
`thread/attachmentOwner/list` filtered to this chat.

6.3 Telegram → Codex.

- Message in **General** (no `message_thread_id` or the General id): this is the
  "new chat" input field. The client creates the thread (`thread/start` with
  `cwd = codex.default_cwd`), creates a forum topic whose name is a provisional
  title derived from the first 40 characters of the text (or "Voice message" /
  "Image" for media-only openers), forwards the opener message into the new topic
  with `forwardMessage` (keeps the original author and media natively), posts in
  General a one-line pointer to the new topic that is deleted after
  `telegram.general_pointer_ttl_s` (default 60), and starts the turn in the topic.
  Replies go to the topic only.
- Message in a **mapped topic**: assemble input (§7) and call `turn/start`. If a turn
  is already running on that thread, call `turn/steer` (the app's behavior) unless
  `turns.busy_policy = "queue"`, in which case `thread/queue/add`. `/stop` calls
  `turn/interrupt`.
- Message in an **unmapped topic** (a topic created in Telegram): the
  `forum_topic_created` service message is received when the user creates it;
  the client creates a thread with `thread/start` and `thread/name/set` to the topic
  name, writes the mapping and acknowledges with a short bot message. If the
  service message was missed (downtime), the first user message in an unmapped
  topic triggers the same path using `getForumTopic`-less fallback: the topic name
  is unknown to the Bot API in that case, so the provisional title rule applies
  and the Codex name is updated when `thread/name/updated` arrives.
- `forum_topic_edited` with a new name → `thread/name/set`. Icon changes are ignored
  (the client owns status icons, §6.5).
- `forum_topic_closed` → `thread/archive`. `forum_topic_reopened` → `thread/unarchive`.
- Topic deletion is not reported by the Bot API. It is detected when a send fails
  with "message thread not found": the mapping is marked `orphaned` and the thread
  is archived if `sync.archive_on_topic_deleted = true` (default true).

6.4 Codex → Telegram.

- `thread/started` for a thread with no mapping, not ephemeral, no `parentThreadId`,
  and passing the `sync.include` filter (§10): create a forum topic named from
  `thread.name` or the preview, write the mapping, resume the thread so its turns
  render, and post the thread's `preview` as a quoted first line labelled with the
  source (for example "Alex · app" or "CLI"). The client's own `thread/start` calls
  are recognised by request id and skip this path.
- `thread/name/updated` → `editForumTopic(name)` when the name differs. Codex
  auto-naming therefore replaces the provisional title within the first turn.
- `thread/archived` → `closeForumTopic`, and after `sync.delete_closed_after_days`
  (default: never) `deleteForumTopic`. `thread/unarchived` → `reopenForumTopic`.
  `thread/deleted` → `deleteForumTopic` and remove the mapping.
- `thread/status/changed` → topic icon (§6.5).

6.5 Status icons. Forum topic icons are restricted to the custom emoji returned
by `getForumTopicIconStickers`. The client fetches that set at startup, picks one
icon per state from a configurable table (`telegram.icons.idle|running|waiting_approval|error`)
and calls `editForumTopic(icon_custom_emoji_id)` on state changes, coalesced to at
most one edit per topic per 5 s. "Waiting" is derived from an outstanding server
request on that thread; "running" from `turn/started` until `turn/completed`.

6.6 Reconcile. `thread/list` (pages of 100, non-archived then archived) is diffed
against the mapping on startup, on every reconnect, and every
`sync.reconcile_interval_s` (default 60):

- thread without mapping and passing the include filter → treat as `thread/started`;
- mapped thread now archived → treat as `thread/archived`; mapped archived thread
  now active → `thread/unarchived`;
- mapped thread missing from both lists → treat as `thread/deleted`;
- name mismatch → `editForumTopic`.

Notifications give low latency; the reconcile gives correctness after downtime
and covers CLI-created threads, which never emit notifications. The initial
reconcile is bounded by `sync.backfill` (§10) so a long history does not flood the
group with topics.

6.7 Mirroring turns started elsewhere. When a resumed thread receives
`turn/started` for a turn the client did not start, the user message is read from
the `userMessage` item and posted in the topic as a quoted line labelled with the
originator ("Alex · app"), and the turn is rendered exactly like a Telegram-started
turn. This is on by default (`sync.mirror_external_turns = true`).

## 7. Input: Telegram → turn/start

7.1 Text. The message text becomes one `text` input. Telegram formatting entities
are flattened to plain text except code blocks, which are rendered back as fenced
Markdown so the model sees them as code. Replies to a bot message quote the
replied text as a Markdown blockquote above the user text (quoting is a
presentation choice, not instruction injection).

7.2 Images. Photos and image documents are downloaded to the thread's inbox
(§7.5) and passed as `localImage { path }`. The caption, if any, is the `text` input;
a caption-less image is sent with no text item at all. Albums (media groups) are
collected for 1 s and sent as one turn.

7.3 Voice and audio (see §8). The transcript is sent as the `text` input. The
original audio file is also staged in the inbox so the model can be pointed at it
on request. When `voice.mode = "native_audio"`, the file is passed as
`localAudio { path }` instead and no transcription happens.

7.4 Other files. The protocol has no file input, so this is the one place where
text is added to the prompt. The document is saved into the inbox and a trailing
line is appended to the `text` input:

```
Attached file: /abs/inbox/report.pdf
```

The span is marked with a `text_elements` entry (`byteRange` over the path,
`placeholder: "report.pdf"`) so the app's transcript renders it as an attachment
chip rather than raw text. Several files produce several lines. No other prompt
text is ever added by the client; in particular there is no instruction about
where to save outputs, how to format replies, or who the sender is.

7.5 Inbox. `<state_dir>/threads/<thread_id>/inbox/` holds everything received for a
thread for the life of the thread. File names are the Telegram file name when
present, otherwise `<kind>-<message_id>.<ext>`; collisions get a `-N` suffix. The
directory is removed when the thread is deleted, and when it is archived if
`files.purge_inbox_on_archive = true` (default false).

7.6 Skills and commands. `skills/list` is cached per connection. A message starting
with `/name` where `name` matches a skill becomes a `skill { name, path }` input
followed by the rest of the message as `text`, which is how the app sends slash
skills. Client commands are the small fixed set in §11 and are checked first; an
unknown `/word` that is neither a client command nor a skill is sent through as
text unchanged so it never silently does something else. `setMyCommands` is
scoped to the supergroup and lists client commands plus skills.

7.7 Sender attribution. Multiple allowed users are supported; the Telegram
sender is stored with each turn in `turns(turn_id, thread_id, message_id, user_id, started_at)`
for logging and future per-user memory attribution. Nothing about the sender is
added to the prompt in this iteration.

## 8. Voice transcription

8.1 Default provider `openai_compatible`: `POST {voice.base_url}/audio/transcriptions`
with multipart `file`, `model` (default `gpt-4o-transcribe`), optional `language`
and `prompt`, bearer `voice.api_key`. Pointed at OpenCodex it uses the ChatGPT
subscription; pointed at api.openai.com, Groq or OpenRouter it uses that key.
Telegram voice notes are OGG/Opus, which the endpoint accepts directly, so
ffmpeg is not required. Audio documents in other containers are sent as-is and
the provider error is surfaced if unsupported.

8.2 Alternative provider `realtime`: the `/v1/realtime?intent=transcription` session
flow (decode to PCM16 with ffmpeg, `input_audio_buffer.append/commit`, wait for
`conversation.item.input_audio_transcription.completed`). Kept as a fallback for a
gateway without the HTTP endpoint; requires ffmpeg.

8.3 Codex-native paths and why they are not the default. `localAudio` attaches the
audio to the model request; the transcript never exists as text, cannot be shown
in the topic for correction, and depends on the selected model accepting audio
input through the gateway. `thread/realtime/*` starts a realtime voice session that
generates model output of its own; it is a conversation mode, not a transcription
call. Both are available behind `voice.mode = "native_audio"` and a spike task
(§14) so they can be re-evaluated per Codex release without redesign.

8.4 Presentation. The transcript is posted in the topic as a reply to the voice
message, in italics, before the turn starts, so the user sees what Codex received.
Transcription failures are reported in the topic and the turn is not started.

## 9. Output: notifications → Telegram

9.1 Agent message streaming. `item/started(agentMessage)` creates a placeholder
message; `item/agentMessage/delta` appends to a buffer that is flushed by
`editMessageText` at most every `telegram.stream_edit_interval_ms` (default 1200)
and only when the rendered text changed; `item/completed` renders the final text.
Text longer than 4096 characters after rendering is split at paragraph or code
fence boundaries into continuation messages; the live-edited message is always the
last one. Commentary and final answers are both agent messages; the client does
not distinguish them.

9.2 Rendering. Codex emits CommonMark. `render/` converts to Telegram HTML:
headings → bold lines; tables → `<pre>` monospace blocks; nested lists flattened
with indentation; `<blockquote expandable>` for quotes longer than 6 lines; links
preserved. Local paths are rewritten per §9.5.

9.3 Progress. Reasoning summaries, command executions, file changes, MCP tool
calls, web searches and plan updates are shown according to `telegram.progress`:

- `off`: nothing but agent messages;
- `compact` (default): one progress message per turn, edited in place, holding the
  last reasoning summary headline and a running list of the last 8 actions
  ("ran `go test ./...`", "edited 3 files", "searched the web"), rendered inside an
  expandable blockquote, deleted or collapsed to one line on `turn/completed` as
  configured by `telegram.progress_keep`;
- `verbose`: each item is a message (for debugging).

Progress message edits share the per-chat rate budget with streaming and lose to
it under pressure.

9.4 Turn end. `turn/completed` with `status != completed` (interrupted, failed) posts a
short status line. `error` notifications scoped to the thread are posted; the
message is the daemon's text with tokens redacted. `model/rerouted` posts one line.
Rate limit updates are not posted; `/status` shows them.

9.5 Local paths and files in output. Links and bare paths that resolve under the
thread cwd, the inbox, or an absolute path readable by the client are classified:

- image path (`![alt](path)` or a bare path with an image extension): the image is
  sent natively with `sendPhoto` (or `sendDocument` above 10 MB) as a reply to the
  agent message, and the link text stays in the message as plain text;
- link with `:line` suffix (code references such as `[app.py](/abs/app.py:12)`): rendered
  as `<code>app.py:12</code>`, no command, because these are navigation aids, not
  deliverables;
- any other existing regular file: registered in the file registry (§9.6) and
  rendered as `<code>report.pdf</code> /get_report_pdf` where the second token is a
  Telegram bot command entity; tapping it sends the command into the topic.
  Paths that do not exist at render time are left as code spans.

Codex is never told about this mechanism; it writes ordinary Markdown.

9.6 File registry. `files(id PK, thread_id, message_id, slug UNIQUE(thread_id, slug), path, size, mtime, sha256, snapshot_path, created_at)`.

- `slug` is the base name lower-cased with every character outside `[a-z0-9]`
  replaced by `_`, truncated so that `/get_<slug>` fits Telegram's 32-character
  command limit. If the slug already exists in this thread **for a different
  path**, a numeric suffix is inserted before the extension part:
  `report.pdf` → `report_pdf`, second distinct `report.pdf` → `report_1_pdf`, matching
  the `file-name-1.txt` convention. The same path referenced again in a later
  message reuses its slug.
- On registration the file is hard-linked (same filesystem) or copied into
  `<state_dir>/threads/<thread_id>/outbox/<id>/<basename>` when its size is within
  `files.snapshot_max_bytes` (default 50 MB, Telegram's bot upload limit), so
  `/get_<slug>` always delivers the bytes the message pointed at even if Codex later
  rewrote the file. Above the limit only the path is recorded and `/get` explains
  that the file is too large for Telegram.
- `/get_<slug>` sends the snapshot (or the live file if no snapshot exists and the
  path still matches size and mtime, otherwise the live file with a note that it
  changed) as a reply to the command; images go through `sendPhoto` unless
  `/get` is followed by `raw`. The registry is per thread for the life of the
  thread, so a command tapped in a message from ten turns ago resolves to the
  file that message referenced.

9.7 Approvals and questions. Server requests become inline keyboards attached to
a message in the topic, with the request details rendered (command text, diff
summary, question text). Buttons: approve once / approve for session / decline
for approvals; one button per option plus free-text handling for
`item/tool/requestUserInput`. Labels longer than Telegram's practical button width
are replaced by numbered buttons with the options listed in the message text.
Free text is accepted as a reply to the question message. Each pending request
is persisted so a reply after restart still resolves it; unanswered requests
time out only if the daemon says so (`serverRequest/resolved`). Callback data is
`a:<request_id>:<choice>` and is verified against the persisted request.

9.8 Receipts and presence. On accepting a message the bot reacts 👀; when the
turn's first `item/started` arrives the reaction changes to ✍️; on
`turn/completed` it becomes ✅ (or ❌ on failure). `sendChatAction(typing)` is
refreshed every 4 s while a turn is running. Both are switchable (`telegram.reactions`,
`telegram.typing`).

9.9 Downtime. Telegram updates that were queued while the client was down are
not executed. On startup the client drains `getUpdates` once, counts skipped user
messages per topic, and posts one notice per affected topic ("3 messages between
14:02 and 14:20 were not processed; resend what is still relevant"). The last
processed `update_id` is persisted so this is exact.

## 10. Configuration

`~/.config/codex_telegram_client/config.toml` (override with `--config`). Secrets may be
given as environment variables named in the file (`token_env = "TG_BOT_TOKEN"`).

```toml
[telegram]
token_env = "CTC_TELEGRAM_TOKEN"
chat_id = -1001234567890            # the one supergroup served
allowed_user_ids = [12345678]
progress = "compact"                # off | compact | verbose
progress_keep = "collapse"          # delete | collapse | keep
stream_edit_interval_ms = 1200
reactions = true
typing = true
general_pointer_ttl_s = 60

[telegram.icons]                    # custom emoji ids from getForumTopicIconStickers
idle = ""
running = ""
waiting_approval = ""
error = ""

[codex]
socket = ""                         # default: $CODEX_HOME/app-server-control/app-server-control.sock
transport = "socket"                # socket | proxy
default_cwd = "/home/codex"
allow_version_mismatch = false

[sync]
reconcile_interval_s = 60
backfill = "since_link"             # none | since_link | all | "7d"
include_sources = ["appServer", "cli", "vscode"]   # thread.source values mirrored
include_cwd_prefixes = []           # empty = all
mirror_external_turns = true
archive_on_topic_deleted = true
delete_closed_after_days = 0        # 0 = never delete, only close

[turns]
busy_policy = "steer"               # steer | queue

[voice]
mode = "transcribe"                 # transcribe | native_audio | off
provider = "openai_compatible"      # openai_compatible | realtime
base_url = "http://127.0.0.1:10101/v1"
api_key_env = "CTC_VOICE_API_KEY"
model = "gpt-4o-transcribe"
language = ""

[files]
snapshot_max_bytes = 52428800
purge_inbox_on_archive = false

[state]
dir = "~/.local/state/codex_telegram_client"
```

Every key has a default; an empty file plus the two secrets is a valid
configuration. `ctc doctor` validates the file, connects to the daemon, calls
`getMe` and `getChat`, checks bot admin rights and `can_manage_topics`, and checks the
voice endpoint with a 1 s silent clip.

## 11. Client commands

Kept deliberately small; everything else is a Codex skill or plain text.

| Command | Scope | Effect |
|---|---|---|
| `/stop` | topic | `turn/interrupt` |
| `/status` | topic or General | thread id, model, effort, cwd, running state, rate limits, pending approvals |
| `/model [name]` | topic | show `model/list` as buttons, or set via `turn/settings/update` |
| `/effort [level]` | topic | same for reasoning effort |
| `/archive` | topic | `thread/archive` (the topic closes through the normal sync path) |
| `/get_<slug>` | topic | deliver a registered file (§9.6) |
| `/sync` | General | run a reconcile now and report counts |
| `/new [cwd]` | General | start a thread in a given directory; without text, same as writing in General |

Codex-side slash skills pass through (§7.6). There is no `/new` in topics: a topic is
one thread for its whole life.

## 12. Protocol bindings and upgrades

`npm run protocol:generate` runs `codex app-server generate-ts --out src/codex/generated`
and `codex app-server generate-json-schema --out schema/`, records the Codex version
in `src/codex/generated/VERSION`, and the result is committed. `src/codex/supplement.ts`
declares the hidden realtime methods with hand-written types and a comment
pointing at the probe that established them. `npm run protocol:check` re-generates
into a temporary directory and fails CI if the committed bindings differ from the
installed Codex, so a Codex upgrade shows up as a reviewable diff.

## 13. Behaviors carried over from the cc-connect fork

| cc-connect fork feature | Here |
|---|---|
| Native private topic openers (#1) | Not needed: General-message flow in a supergroup (§6.3) |
| Resume failure policy (#2) | `thread/resume` failure posts an error in the topic; no silent new session |
| Downtime summaries (#3) | §9.9 |
| Sessions across directories (#4) | `thread/list` without cwd filter |
| Voice via Realtime gateway (#9) | §8, HTTP endpoint by default, Realtime as fallback |
| Read receipts (#10) | §9.8 |
| Codex → Telegram topic sync, supergroup sync, archive sync (#7, #11, #15, #17) | §6.4, §6.6 via notifications |
| Native skills from slash commands (#13) | §7.6 via `skill` input |
| Topic status icons (#12) | §6.5 |
| Long button labels (#20) | §9.7 |
| Persistent typing (#22) | §9.8 |
| Busy-message steering and `/queue` (#21) | `turns.busy_policy`, `turn/steer` and `thread/queue/*` |
| Rich replies and collapsed progress (#23) | §9.1–9.3 |
| Shared Codex server (#25) | The only mode (§5) |
| Preserve session on effort change (#26) | `turn/settings/update` on the same thread |
| Captionless images (#27) | §7.2 |
| Response files without agent-side commands (#28) | §9.5–9.6 with per-message registry and snapshots |

## 14. Work breakdown

Each item is independently testable; order is the dependency order.

1. Repository scaffold: TypeScript strict, ESM, Node 24, `tsx` for dev, `tsc` build,
   `node:test`, Biome for lint/format, `npm run protocol:generate`.
2. `codex/` client: socket + proxy transports, JSON-RPC correlation, typed request
   helper, notification bus, server-request bus, reconnect, auto-start, version
   guard. Tests against a fake WebSocket server replaying recorded frames.
3. `store/` and `config/`: schema, migrations, config defaults and validation.
4. `telegram/`: grammY bot bound to one chat, update filter, send/edit queue with
   rate limiting, forum topic wrappers, file download/upload.
5. `sync/`: mapping, both directions, attachments mirror, reconcile, status icons.
6. `turns/` input: text, images, albums, files with text_elements, skills, steer and
   queue policies.
7. `render/` and `turns/` output: streaming, chunking, Markdown → HTML, progress
   modes, turn end states.
8. `files/`: path classification, registry, snapshots, `/get_<slug>`, native image
   sending.
9. Approvals and user-input requests with persistence.
10. `voice/`: openai_compatible provider, realtime fallback, transcript presentation,
    `native_audio` mode.
11. Receipts, typing, downtime notices, General pointer cleanup.
12. `ctc doctor`, `ctc link` (one-time helper that prints the chat id and checks
    rights), systemd user unit template, README.
13. Spike (time-boxed, after 10): on an ephemeral thread, drive
    `thread/realtime/start(outputModality: "text")` + `appendAudio` + `stop` and
    record whether a user-role `transcript/done` can be obtained without a model
    response; and send one `localAudio` turn through OpenCodex to record whether the
    default model accepts audio input. Outcome goes into §8.3.

## 15. Acceptance scenarios

Written from the user's point of view; each becomes an integration test against a
fake daemon (recorded notification streams) and a fake Bot API.

1. Write in General → a topic appears with the opener forwarded, the pointer in
   General disappears after the TTL, the reply streams in the topic, the topic is
   renamed when Codex names the thread.
2. Create a topic in Telegram, write in it → a thread with that name exists in
   `thread/list` and the reply arrives in the topic.
3. Start a thread in the Codex app → a topic appears; send a turn from the app →
   the prompt appears quoted with "· app" and the reply renders; archive in the
   app → the topic closes; unarchive → it reopens.
4. Close a topic in Telegram → `thread/archive` is called; reopen → `thread/unarchive`.
5. Stop the client, create two threads with the CLI and archive one in the app,
   start the client → one topic created, one closed, within one reconcile.
6. Send a voice note → italic transcript reply, then the turn runs on that text.
7. Send a photo without caption → turn with a single `localImage` input.
8. Send a PDF with caption → turn text ends with the attached-file line carrying a
   `text_elements` span; Codex can read the path.
9. Codex replies with `[report.pdf](/abs/out/report.pdf)` → message shows
   `report.pdf /get_report_pdf`; Codex rewrites the file; tapping the command still
   delivers the original bytes. A later message points at a different
   `report.pdf` → its command is `/get_report_1_pdf`.
10. Codex replies with `![chart](/abs/out/chart.png)` → the image arrives as a photo.
11. A command approval request → keyboard; tap approve → the command runs; restart
    the client between request and tap → the tap still resolves.
12. Write while a turn is running → `turn/steer` (default) or queued; `/stop` interrupts.
13. The daemon is restarted → the client reconnects, resumes mapped loaded threads,
    posts nothing unless downtime exceeded five minutes.
14. A message from a non-allowed user or another chat is ignored.

## 16. Open decisions

Each has a default so work can start; change the default here if you disagree.

- D1 General pointer: a transient pointer message (default) versus leaving the
  opener in General. Default chosen so General stays an empty input field.
- D2 Thread cwd for topics created in Telegram: `codex.default_cwd` (default) versus
  asking with a project keyboard on first message.
- D3 Closing versus deleting topics on archive: close (default), optional delete
  after N days.
- D4 Mirroring external turns: on by default; the app user's prompts appear as
  labelled quotes.
- D5 Voice default: HTTP transcription through OpenCodex (default) versus
  Codex-native audio input; revisit after the §14.13 spike.
- D6 Outbound file commands: `/get_<slug>` command entities (default, matches the
  stated requirement) with an optional inline "📎 name" button per message
  (`files.buttons = false`) if tapping commands proves clumsy on mobile.

