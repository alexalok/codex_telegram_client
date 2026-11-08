# codex_telegram_client — Technical Task

Status: draft v3, under review. Implementation has not started.

## 1. Purpose

A Telegram client for Codex. One running instance serves one Codex installation
(one Linux account, one Codex daemon) and one Telegram supergroup with Topics
enabled. Every Codex thread is a topic in that supergroup; every topic is a Codex
thread. Typing into a topic is equivalent to typing into the Codex app's input
field for that thread. Creating, renaming and archiving on either side is
mirrored to the other, with the limits stated in §6.9.

The client connects to the Codex app-server daemon that already runs for the
account, the same way the Codex desktop app does. It does not spawn its own
Codex process, does not wrap other coding agents, and does not reimplement
anything the daemon already provides (thread storage, naming, status, history,
approvals, skills, models).

This document replaces the cc-connect fork as the specification of the Telegram
surface. Behaviors inherited from that fork are listed in §14.

## 2. Goals and non-goals

Goals

- Codex-first and Codex-only. No agent abstraction layer.
- Thin client over the daemon: Telegram is a rendering and input layer.
- Transparent conversion of protocol events into Telegram messages and of
  Telegram updates into protocol calls. The user's text is modified only in the
  two cases listed in §7.4.
- Small codebase, few dependencies, every behavior a handler on a daemon
  notification or a Telegram update.
- Type-exact protocol usage via bindings generated from the installed Codex.
- Correct after restarts and reconnects: every side effect is preceded by a
  persisted intent; every destructive action needs positive confirmation from
  the authoritative side; reconciliation never relies on a notification having
  been seen. Where exactly-once cannot be guaranteed (§9.8) the document says
  so and defines the recovery.

Non-goals (this iteration)

- Direct messages with the bot.
- Multiple supergroups or multiple Codex installations per process.
- Other messaging platforms or other agents.
- Full transcript mirroring of turns typed in the app or CLI (§6.7).
- Text-to-speech, realtime voice conversation, audio-to-model input.
- Deleting Telegram topics for any reason other than `thread/deleted`.

## 3. Verified environment facts and assumptions

Checked on the target host (Codex CLI 0.164.0, Node 24.21); commands and
evidence are in `docs/protocol-notes.md`. Items marked *verify* are assumptions
that the work item in §15 confirms before dependent code is written; if an
assumption fails, this document is updated first.

1. Each account runs `codex app-server daemon`. Control socket
   `~/.codex/app-server-control/app-server-control.sock` (symlink into
   `/tmp/codex-daemon-<uid>/`, mode 0700). `codex app-server daemon start` is idempotent.
2. The socket speaks WebSocket carrying JSON-RPC 2.0, no authentication.
   `codex app-server proxy` relays stdio to it (the desktop app's SSH path).
3. Methods used: `initialize`, `thread/start|resume|archive|unarchive|list|loaded/list|read|turns/list|items/list|name/set|settings/update|unsubscribe`,
   `turn/start|steer|interrupt`, `thread/queue/add`, `skills/list` (takes `cwds?: string[]`,
   `forceReload?`), `model/list`, `account/rateLimits/read`.
4. Notifications used: `thread/started|archived|unarchived|deleted|closed|name/updated|status/changed`,
   `turn/started|completed`, `item/started|completed`, `item/agentMessage/delta`,
   `item/reasoning/summaryTextDelta`, `item/commandExecution/outputDelta`, `turn/plan/updated`,
   `model/rerouted`, `serverRequest/resolved`, `error`, `warning`. *Verify (§15.2):* which
   lifecycle notifications reach every connection and which only subscribed ones.
5. Server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
   `item/permissions/requestApproval`, `item/tool/requestUserInput`, `item/tool/call`,
   `mcpServer/elicitation/request`, `account/chatgptAuthTokens/refresh`, `attestation/generate`,
   legacy `execCommandApproval`, `applyPatchApproval`. Their params and response types
   differ per method (permission approvals require a profile and scope; command
   and file approvals carry context, not a decision list). *Verify (§15.9):* whether
   open requests are re-issued to a new connection on `thread/resume`.
6. `turn/start.input[]`: `text {text, text_elements[]}`, `localImage {path}`, `image`,
   `localAudio {path}`, `audio`, `skill {name,path}`, `mention`. `turn/start` accepts
   `clientUserMessageId`; the generated `userMessage` item has a `clientId` field.
   *Verify (§15.6):* that `clientId` echoes `clientUserMessageId`, and whether `turn/steer`
   accepts one. No generic file input exists. `localAudio` is model audio input, not
   transcription.
7. `Thread.status` is runtime status (`notLoaded|idle|active|systemError`), not archive
   state. Archive membership is only observable through `thread/list(archived)` and
   the archive notifications. `thread/read` establishes existence.
8. `thread/list` is backed by the rollout store, so CLI-created threads appear.
   *Verify (§15.5):* whether a `thread/start`ed thread with no turn is listed, and
   whether the daemon auto-names app-server threads (emits `thread/name/updated`)
   and whether an explicit `thread/name/set` suppresses that.
9. OpenCodex (`http://127.0.0.1:10101/v1`) serves `POST /v1/audio/transcriptions`
   (multipart, ≤ 25,000,000 bytes, model `gpt-4o-transcribe` on the subscription).
10. `codex app-server generate-ts` emits TypeScript for the protocol.
11. *Verify (§15.7):* the `agentMessage` item carries a phase or kind distinguishing
    commentary from the final answer.

Telegram Bot API constraints (reference and FAQ): about 20 messages per minute
per group shared by all topics, `retry_after` on 429; 4096 characters of visible
text per message (after entity parsing); 64 bytes of callback data; command
names `[a-z0-9_]{1,32}`, 100 registered commands; `getFile` ≤ 20 MB, uploads ≤ 50 MB,
photos ≤ 10 MB with width+height ≤ 10000 and aspect ≤ 20; topic names ≤ 128
characters, icons from `getForumTopicIconStickers`; `deleteForumTopic` needs
`can_delete_messages`; `getUpdates` ≤ 100 per call, 24-hour retention; no API to
list topics or read a topic's state; reactions from a fixed set (👀 ✍ 👌 💔 are
in it, ✅ ❌ are not); a non-reply message in a topic carries `reply_to_message` with
`forum_topic_created.name`; `forwardMessages` returns the new message ids; anonymous
admins post as `GroupAnonymousBot`.

## 4. Architecture

````
Telegram Bot API  ◄── long polling / sendMessage / forum topic API ──►  codex_telegram_client
                                                                              │
                                                                   JSON-RPC 2.0 over WebSocket
                                                                   over the daemon's Unix socket
                                                                              ▼
                                                              codex app-server daemon (per account)
````

Modules under `src/`: `codex/` (connection, correlation, dispatch, reconnect, generated
types), `telegram/` (one-chat bot, send queue, forum ops, files), `sync/` (mapping,
intents, reconcile), `turns/` (input assembly, renderer, recovery), `files/`
(inbox, outbound registry), `voice/`, `render/` (Markdown → HTML, chunking),
`store/` (SQLite, §12), `config/`, `cli.ts` (`run`, `doctor`, `link`).

Design rules: a feature is a handler on a notification or an update; anything
that must survive a restart is a row in §12; retried side effects write an
intent row first and run under a per-key mutex; destructive operations require
confirmation from the authoritative side; desired state is stored separately
from confirmed state (§6.2).

## 5. Daemon connection

5.1 Discovery. `codex.socket` defaults to
`$CODEX_HOME/app-server-control/app-server-control.sock`. `codex.transport = "proxy"`
spawns `codex app-server proxy` and runs the WebSocket handshake over its stdio.

5.2 Handshake. `initialize` with `clientInfo = { name: "codex_telegram_client", title: "Telegram", version }`,
`capabilities.experimentalApi = true`, then `initialized`. If the response carries a
server version it is logged and compared with `src/codex/generated/VERSION`;
otherwise `codex --version` is used. Mismatch is a warning only.

5.3 Auto-start and reconnect. On failure run `codex app-server daemon start` once,
then retry with exponential backoff (1 s → 60 s). After five minutes of downtime
post one notice in General; one more when the connection returns. Outstanding
JSON-RPC requests fail with `ConnectionLost` when the socket closes; §7.8 defines
what may be retried.

5.4 Startup and reconnect sequence, in this order:

1. connect to the daemon;
2. drain Telegram updates (§9.11), applying service updates as desired-state
   intents (§6.2) and skipping user content;
3. recover unfinished local work (§9.8): for every turn in `turns` without
   `completed_at`, and every input in state `pending`/`uncertain`, `thread/resume` the
   thread even if it is not loaded, read `thread/turns/list` and `thread/items/list`,
   and reconcile rendered output before processing any live notification for
   that thread (live notifications for it are buffered meanwhile);
4. run the reconcile (§6.6);
5. `thread/resume` every mapped non-archived thread in `thread/loaded/list`;
6. start long polling.

5.5 Subscriptions. Item-level notifications arrive only for started or resumed
threads. Besides step 5 above, a mapped thread is resumed before its first send
(§6.3) and whenever the per-tick `thread/loaded/list` diff shows it became loaded.
*Verify (§15.2):* `thread/resume` on a loaded thread is side-effect free, and whether a
subscription pins the thread in memory; if it does, the client calls
`thread/unsubscribe` after `codex.unsubscribe_idle_hours` (default 6).

## 6. Topics and threads

6.1 Scope and permissions. `telegram.chat_id` is a forum supergroup. The bot is an
administrator with `can_manage_topics` and `can_delete_messages`. Updates from other
chats are ignored (logged once per chat id). Only `telegram.allowed_user_ids` may
interact; messages, callbacks and edits from others are ignored silently.
`edited_message` updates are ignored. `doctor` warns when an allowed user has
anonymous posting enabled, since their messages arrive as `GroupAnonymousBot` and
are dropped.

6.2 Mapping and desired state. One row per topic in `topics` (§12). Creation state
`create_state ∈ {creating_topic, pending_thread, creating_thread, ready}` is separate
from lifecycle: `tg_closed` / `codex_archived` as last confirmed values, and
`desired_name`, `desired_archived` with `desired_from ∈ {telegram, codex}` and
`desired_applied_at NULL` while unapplied. Every mirrored change first writes the
desired value and source, then performs the RPC or Bot API call, then marks it
applied. The reconcile applies unapplied intents before it compares
authoritative state, so a failed `thread/name/set` is retried instead of being
overwritten by Codex's old name. All work on a thread id or topic id runs under
an in-process mutex keyed by the row id; the reconcile takes the same mutexes.
`name_source ∈ {user, provisional, codex}` records who named the topic.

6.3 Telegram → Codex.

- **Message in General** is the "new chat" input. Steps, each checkpointed in
  the row: (a) persist the input (§7.8) with the General message and its media
  group; (b) insert `topics(create_state=creating_topic, opener_input_id)`;
  (c) `createForumTopic` with a provisional name (first 40 characters of the text
  or "Voice message" / "Image" / "File"), `name_source=provisional`; store
  `message_thread_id`; (d) `forwardMessages` of the opener into the topic and store
  the returned ids as `forwarded_message_ids`; (e) delete the original(s) from
  General, store `opener_deleted=1`; (f) set `pending_thread` and process the
  persisted input (not a synthetic update) as the topic's first message,
  rendering replies against the forwarded copy. If step (c)'s response is lost,
  retry once; a possible empty duplicate topic is harmless (it becomes a
  `pending_thread` topic if anyone writes in it). Steps (d)–(f) are idempotent via
  the stored ids and are completed by §6.6 step 1 after a crash.
- **First message in a `pending_thread` topic**: set `creating_thread`, call
  `thread/start` (`cwd` from the sender's pending `/new` override or
  `codex.default_cwd`), store the thread id on the row **before** releasing the
  `thread/started` buffer (§6.4), set `ready`. If `name_source = user` (the topic was
  created and named in Telegram) call `thread/name/set`; if `provisional`, do not, so
  Codex's own naming can arrive. Then send the turn. Threads are created on the
  first message, never on topic creation, so an unused topic has no thread.
- **Message in a `ready` topic**: if the thread is not currently resumed on this
  connection, `thread/resume` first and take the running state from the response.
  Then assemble input (§7) and send: `turn/start` when idle; when a turn is running,
  `turn/steer` (`turns.busy_policy = "steer"`, default) or `thread/queue/add` (`queue`).
  If `turn/steer` is rejected because the turn ended, fall back to `turn/start`.
- **Message in an unknown topic** (created while the client was down or before
  linking): name from `reply_to_message.forum_topic_created.name` (`name_source=user`)
  or provisional; insert `pending_thread`; continue as above.
- `forum_topic_created` → insert `pending_thread` with the name, `name_source=user`. No
  daemon call, no acknowledgement message.
- `forum_topic_edited` with a name → `desired_name` from telegram; if the row has a
  thread, `thread/name/set`; if `pending_thread`, only the stored name changes and
  `name_source=user`. Icon-only edits are ignored.
- `forum_topic_closed` → `desired_archived=true` from telegram; `thread/archive` if a
  thread exists, otherwise just `tg_closed=1` (a closed pending topic stays
  pending). `forum_topic_reopened` → the reverse. Service messages whose `from` is the
  bot are ignored; "not modified" errors count as success.
- Topic deletion is not reported. It is detected when a send fails with
  "message thread not found": `orphaned=1` and, if `sync.archive_on_topic_deleted`
  (default true), `thread/archive`.
- A message in a closed topic gets "this chat is archived; reopen the topic to
  continue" and no turn.

6.4 Codex → Telegram.

- `thread/started` is buffered while any `thread/start` from this client is
  outstanding (its response handler stores the thread id first). Then: if the id
  is mapped, nothing. Otherwise, if not ephemeral, no `parentThreadId`, and passing
  `sync.include_*`: insert `(thread_id, creating_topic)`, `createForumTopic` named from
  `thread.name` or the first 40 characters of `preview` (≤ 128), set `ready`,
  `thread/resume`, post the `preview` quoted and labelled by source (§6.7).
- `thread/name/updated` → if different from the confirmed Telegram name:
  `desired_name` from codex, `editForumTopic`, `name_source=codex`. This is how a
  provisional General title becomes Codex's title (subject to §3.8).
- `thread/archived` → `desired_archived` from codex, `closeForumTopic`. `thread/unarchived` →
  `reopenForumTopic`.
- `thread/deleted` → `deleteForumTopic`, delete the row, remove
  `<state_dir>/threads/<thread_id>/`. The only deleting path.
- `thread/status/changed`, `turn/started`, `turn/completed` and open server requests
  drive the topic icon (§6.5).

6.5 Status icons (opt-in). `getForumTopicIconStickers` is fetched at startup and the
configured ids validated; empty disables. States `running`, `waiting` (open server
request), `idle`. Coalesced to one edit per topic per 5 s, lane 4 (§9.1). Telegram
posts a service message per icon change; this is accepted by whoever enables
the feature.

6.6 Reconcile. Runs at startup (§5.4 step 4), on reconnect, every
`sync.reconcile_interval_s` (default 60) and on `/sync`. Never destructive.

1. Finish intents: rows in `creating_topic` (retry per §6.3), rows with
   `forwarded_message_ids` but `opener_deleted=0` (delete), rows in `pending_thread` with
   a persisted opener input (process it), rows in `creating_thread` (if a thread id
   was stored, continue; if not, the input returns to pending and the possible
   duplicate thread is found by discovery and gets its own topic), and unapplied
   `desired_*` values (re-issue the RPC or Bot API call).
2. Discovery: page `thread/list` (non-archived) newest first; for threads with
   `recencyAt` (or `createdAt` when null) after `sync_state.discovery_cutoff`, unmapped
   and passing filters, handle as `thread/started`. Stop paging once a page is
   entirely older than the cutoff. The cutoff is set on first run from
   `sync.backfill` (`none`: now, `all`: 0, or a duration) and never moves. Archived
   threads are not discovered: a thread the group never saw does not get a
   closed topic.
3. Archive state: page `thread/list(archived=true)` newest first until a page is
   older than `sync_state.last_reconcile_at` minus one interval; any mapped thread
   found whose confirmed state is not archived → handle as `thread/archived`. From
   the non-archived pages of step 2, any mapped thread whose confirmed state is
   archived → `thread/unarchived`; name differs from confirmed and no unapplied
   telegram intent → `editForumTopic`.
4. Existence: mapped `ready` threads not seen in steps 2–3 for this tick get
   `missing_ticks += 1` and a `thread/read`; not-found on two consecutive checks of
   that thread → `closeForumTopic`, `orphaned=1`. Any sighting resets the counter.
   Rows are never deleted here.
5. Loaded: `thread/loaded/list` diffed against resumed threads (§5.5).

Live notifications give latency; this loop gives correctness after downtime and
covers CLI-created threads, which never notify. On a tick where a `thread/list`
page fails, steps 3–4 are skipped for that tick.

6.7 Turns started elsewhere. When a resumed thread emits `turn/started` for a turn
the client did not start — determined by the `userMessage` item's `clientId` not
matching any `inputs.client_user_message_id`, or, if §15.6 finds no echo, the turn id
not matching the id returned by this client's `turn/start`, with text comparison as
the last resort — the user text is posted in the topic as a quote labelled by the
thread's `source` (`app`, `CLI`, `VS Code`, else `external`). No person's name is attached.
The reply is rendered like any other turn. `sync.mirror_external_turns` (default
true) controls the quote only.

6.8 Per-user `/new <cwd>`. Stored in `user_prefs(user_id, pending_cwd)`, consumed
atomically by that user's next accepted General opener; `/new` without an argument
clears it; another `/new` replaces it. The path must exist and be a directory.

6.9 Known limits of two-way sync. Telegram offers no way to list topics or read
their state, and retains undelivered updates for 24 hours. Telegram-side renames
and closes made during an outage longer than that are lost and Codex's state
wins at the next reconcile. The startup drain (§9.11) applies retained service
updates before the reconcile so they win within the window. `/sync` reports what
it changed and lists rows still in a creating state.

## 7. Input: Telegram → turn/start

7.1 Text. One `text` input. Entities are flattened except `pre`/`code` (fenced or
inline Markdown) and `text_link` (`[text](url)`). A leading `/command@botname` has the
suffix stripped before matching.

7.2 Images. Downloaded to the inbox (§7.5), passed as `localImage { path }`. Caption
→ `text`; no caption → no text item. Media groups are collected for 1 s into one
input.

7.3 Voice and audio (§8). The transcript is the `text` input. The audio is not
staged and not mentioned to the model.

7.4 Other files, and the two text transformations. A document is saved into the
inbox and a line is appended to the text:

````
Attached file: /abs/inbox/report.pdf
````

with a `text_elements` entry (`byteRange` in UTF-8 bytes via `Buffer.byteLength`,
`placeholder` = file name). App rendering of such spans is unverified and not a
requirement. The second transformation: a reply to a bot message prepends the
replied text as a Markdown blockquote. Nothing else is ever added to what the
user typed.

7.5 Inbox. `<state_dir>/threads/<thread_id>/inbox/`. Names: the Telegram file name
reduced to a safe basename (separators and control characters removed, `..`
rejected, ≤ 200 bytes) or `<kind>-<message_id>.<ext>`; `-N` on collision; created with
`wx`. Files over 20 MB are refused before download with a reply naming the Bot
API limit. Recorded in `inbox_files`. Removed with the thread directory on
`thread/deleted`.

7.6 Skills and commands. Skills are cached per cwd: `skills/list { cwds: [cwd] }` at
first use of a cwd and every 10 minutes while any mapped thread uses it. A
message starting with `/<word>` resolves in order: client command (§11); `/get_…`
(reserved; unknown slug → "not found", never forwarded); a skill in the thread's
cwd inventory whose name equals `word` or `word` with `_` → `-` (if both forms exist the
exact match wins) → `skill { name, path }` plus the rest as `text`; otherwise plain
text. `setMyCommands` (chat scope) registers client commands plus user-level skills
(not project skills) whose mapped names are valid `[a-z0-9_]{1,32}`, alphabetical,
up to the 100 cap. *Verify (§15.6):* whether the app also includes `$skill` in the
`text` item, and mirror that.

7.7 Sender attribution. Stored per input. Nothing added to the prompt.

7.8 Durable inputs and delivery. Every accepted message (or media group) becomes
one `inputs` row before any daemon call, holding the assembled `turn/start`
payload (text, element spans, local paths, transcript), the operation
(`start|steer|queue`), the `clientUserMessageId` (UUID) and the Telegram message ids
via `input_updates`. States: `pending → sent → uncertain | failed`. On
`ConnectionLost` during the call the row becomes `uncertain`. Recovery (§5.4 step 3):
resume the thread, read `thread/turns/list`; if a `userMessage` with the matching
`clientId` (or, failing echo support, matching text within the last two turns)
exists, mark `sent`; otherwise wait 5 s, read again, then retry exactly once and
post "your message was re-sent after a connection loss". Queue operations
follow the same policy. If retrying is impossible to judge safely (no echo, no
text match, the thread has a running turn), the row stays `uncertain` and the user
is told to resend.

## 8. Voice transcription

8.1 Provider: `POST {voice.base_url}/audio/transcriptions` with multipart `file` (voice
notes uploaded as `voice.ogg`, `audio/ogg`; Telegram serves `.oga` and OpenAI-style
endpoints infer the container from the name), `model` (default `gpt-4o-transcribe`),
optional `language`, bearer `voice.api_key`. Pointed at OpenCodex this uses the ChatGPT
subscription. No ffmpeg. Other audio containers are uploaded as-is. Size limits
per §7.5 and the endpoint's 25,000,000 bytes.

8.2 Presentation. The transcript is posted as an italic reply to the voice message
before the turn starts. On failure the error is posted and no turn starts.

8.3 Codex-native paths, deferred. `localAudio` sends audio to the model (no text to
show or correct; depends on model and gateway audio support). `thread/realtime/*`
is a conversation session producing model output. Neither is a transcription
facility; neither is implemented. §15.13 re-checks per Codex release.

## 9. Output: notifications → Telegram

9.1 Send queue. One queue per chat, four lanes: (1) final answer, approvals,
questions, errors; (2) new progress/transcript/notice messages, backfill topic
creation; (3) streaming and progress edits; (4) icon edits, reactions, typing.
Three token buckets: sends (`telegram.group_messages_per_minute`, default 18), edits
(`telegram.edits_per_minute`, default 60), presence (`telegram.presence_per_minute`,
default 60, since Telegram does not state whether chat actions and reactions
count toward the group budget). A 429 `retry_after` pauses the whole chat queue.
Every queued edit carries `(message_id, revision)`; a newer revision for the same
message replaces older queued ones, and an edit whose revision is older than the
message's last applied revision is dropped, so a final edit can never be
overwritten by a stale streaming edit. Lane 4 coalesces by `(kind, target)`.

9.2 Commentary versus final answer. Codex emits many `agentMessage` items per turn
(commentary) and one final answer. Only the final answer gets its own Telegram
message(s). Commentary is shown as the latest line of the turn's progress message
(§9.4); in `progress = "off"` mode it is not shown. The distinction uses the item's
phase field (§3.11); if none exists, every agent message before `turn/completed` is
treated as commentary and the last one as the final answer, promoted on
`turn/completed`.

9.3 Streaming. `item/started` for the final-answer item creates a placeholder and a
`rendered_items` row; deltas are flushed by `editMessageText` on an interval derived
from the edit bucket: `60 s × live_editable_messages / edits_per_minute`, floor
`telegram.stream_edit_interval_ms` (default 1500), where live editable messages
include progress messages of running turns. Before each edit, open Markdown
constructs are closed so the HTML is valid. `item/completed` renders from the item
alone and edits the messages in `rendered_items`, adding continuations as needed, so
a renderer that missed every delta still produces the right result. Text over
4096 visible characters splits at paragraph or fence boundaries, falling back to
a hard split on a code point boundary outside tags and entities; each chunk is
independently valid HTML. If Telegram rejects the HTML, the chunk is sent as plain
text.

9.4 Progress. Per `telegram.progress`: `off` (final answers only) or `compact`
(default): one progress message per turn, lane 3, holding the latest commentary
or reasoning headline and the last 8 actions in an expandable blockquote; on
`turn/completed` deleted (`progress_keep = "delete"`) or collapsed to one line
(`"collapse"`, default).

9.5 Turn end and errors. Non-completed `turn/completed` statuses post one line.
Thread-scoped `error` notifications are posted with tokens redacted. `model/rerouted`
posts one line. Rate limits only via `/status`.

9.6 Local paths in output. Processed once per final-answer item at `item/completed`,
with the result recorded in `output_media` so a restart does not resend. Markdown
links and bare absolute paths are considered when the path, after `realpath`, is
inside an allowed root and outside the deny list, and is a regular file:

- allowed roots: `files.allowed_roots` plus the thread cwd, the thread inbox and
  `/tmp`;
- deny list, which always wins: `$CODEX_HOME`, `~/.ssh`, `~/.gnupg`, the client's config
  directory, `state_dir` except the thread's own inbox/outbox, and any path with a
  dot-prefixed segment;
- image extension → `sendPhoto` as a reply to the agent message, `sendDocument` if
  over 10 MB or if `sendPhoto` fails for any reason; once per message; link text
  stays as plain text;
- link with `:line` → `<code>app.py:12</code>`, no command;
- other file → registered (§9.7), rendered `<code>report.pdf</code> /get_report_pdf`
  with the command as a bot command entity. Tapping sends it in the same topic
  (standard client behavior; manual check in §15.8).

Everything else is left as a code span. Codex is never told about this.

9.7 File registry. Immutable rows in `files`, identity `(thread_id, path, sha256)`
where `sha256` is computed over the **snapshot** after copying. Registration:
copy with `fs.copyFile(src, dst, COPYFILE_FICLONE)` to
`<state_dir>/threads/<thread_id>/outbox/<tmp>`, hash, look up `(thread, path, hash)`; if
it exists, discard the copy and reuse the row and slug; otherwise rename the
copy into `outbox/<file_id>/<basename>` and insert the row with its slug in one
transaction. Files over `files.snapshot_max_bytes` (default 50 MB, the upload limit)
get a row with `snapshot_path NULL` and `/get` answers "too large for Telegram".

Slug: `path.parse(basename)` → `name`, `ext`; lower-case, map `[^a-z0-9]` → `_`, collapse
`_` runs; `name` with fewer than two alphanumerics becomes `file`; slug is
`<name>[_<n>]_<ext>` (or `<name>[_<n>]`), `n ≥ 1` the smallest making it unique in the
thread; `name` is truncated to `32 − len("/get_") − len("_<n>_<ext>")` with the widest
`n` that could be needed (3 digits) reserved, before testing uniqueness.
`report.pdf` → `report_pdf`; same path, new content → `report_1_pdf`.

`/get_<slug>` (tapped) or `/get <slug>` (typed) sends the snapshot with `sendDocument`
as a reply. Bytes other than the snapshot are never sent through an old command;
a missing snapshot answers "unavailable". The registry is per thread, which is per
topic, which is what "the chat" means in a forum.

The command form deviates from the requested `/get file-name.txt`: a tappable command
entity cannot contain spaces, dots or hyphens, and tapping `/get` in
`/get file-name.txt` would send only `/get`. See D6.

9.8 Recovery of unfinished output. For every turn without `completed_at` at startup,
after `thread/resume`: read `thread/turns/list` and `thread/items/list`; for each
final-answer item compare with `rendered_items` (by item id and `last_text_hash`) and
edit or post as needed; mark the turn completed if the daemon says so; then
release buffered live notifications for the thread. Sends are not exactly-once:
a crash between a successful `sendMessage` and persisting its id can duplicate one
message on recovery. The client minimizes the window (persist immediately after
the call) and the acceptance test asserts "at most one duplicate, never a lost
final answer".

9.9 Approvals and questions. Each server request is stored in `server_requests`
with a local short id for callback data (`a:<local_id>:<n>`). Rendering and
responses are method-specific adapters over the generated types: command and
file approvals offer the decisions their response type allows (approve once,
approve for session where the type permits, decline), permission approvals offer
the profile/scope choices from the request; `item/tool/requestUserInput` renders one
message per question (option buttons, numbered buttons for long labels, free text
only as a reply to that question message), stores answers per question in
`server_request_answers` and sends the aggregate response when every question is
answered; a plain topic message is always a steer. Callbacks and replies are
checked against `allowed_user_ids`. Resolution is atomic per question; later taps
get "already answered". `mcpServer/elicitation/request` is answered with the
schema's decline/cancel result; `item/tool/call`, `attestation/generate` and
`account/chatgptAuthTokens/refresh` get JSON-RPC `-32601`. Open requests are marked
`stale` on disconnect and at startup; their keyboards are replaced by "expired —
answer in the Codex app or use /stop". If §15.9 shows the daemon re-issues them
on resume, the new request replaces the stale message in place.

9.10 Receipts and presence (lane 4). Reactions 👀 on accept, ✍ on the first
`item/started`, 👌 on success, 💔 on failure, configurable, rejected reactions
ignored; for General openers the target is the forwarded copy.
`sendChatAction(typing)` every 4 s while a turn runs. Both switchable.

9.11 Downtime drain. At startup (§5.4 step 2) `getUpdates` is paged until empty
before anything is sent. Service updates are applied as desired-state intents;
user content older than startup is skipped and counted per topic; one notice per
affected topic is posted ("3 messages between 14:02 and 14:20 were not processed;
resend what is still relevant"). If `sync_state.last_poll_at` is older than 24 hours
the notice says the count is a lower bound. `last_update_id` and `last_poll_at` are
persisted after every successful poll.

## 10. Configuration

`~/.config/codex_telegram_client/config.toml` (`--config` overrides). Secrets come from
environment variables named in the file. Required: `telegram.token_env`,
`telegram.chat_id`, non-empty `telegram.allowed_user_ids`. Everything else defaults.

```toml`
[telegram]
token_env = "CTC_TELEGRAM_TOKEN"
chat_id = -1001234567890
allowed_user_ids = [12345678]
progress = "compact"                # off | compact
progress_keep = "collapse"          # delete | collapse
stream_edit_interval_ms = 1500      # floor; actual interval derives from edits_per_minute
group_messages_per_minute = 18
edits_per_minute = 60
presence_per_minute = 60
reactions = true
typing = true

[telegram.icons]                    # custom emoji ids; empty = no icon changes
idle = ""
running = ""
waiting = ""

[codex]
socket = ""                         # default: $CODEX_HOME/app-server-control/app-server-control.sock
transport = "socket"                # socket | proxy
default_cwd = ""                    # default: $HOME
unsubscribe_idle_hours = 6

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
allowed_roots = []                  # in addition to thread cwd, thread inbox, /tmp; deny list always wins

[state]
dir = "~/.local/state/codex_telegram_client"
````

`ctc doctor` validates the file, connects to the daemon, calls `getMe`/`getChat`, checks
`is_forum`, `can_manage_topics`, `can_delete_messages`, anonymous posting of allowed
users, icon ids, and the voice endpoint with a 1 s silent clip.

## 11. Client commands

| Command | Scope | Effect |
|---|---|---|
| `/stop` | topic | `turn/interrupt` |
| `/status` | topic or General | thread id, model, effort, cwd, running state, rate limits, open requests |
| `/model [name]` | topic | buttons from `model/list`, or set via `thread/settings/update` (*verify §15.11*) |
| `/effort [level]` | topic | same for reasoning effort |
| `/archive` | topic | `thread/archive` |
| `/get_<slug>`, `/get <slug>` | topic | deliver a registered file (§9.7) |
| `/sync` | General | run the reconcile now; report changes and rows still creating |
| `/new [cwd]` | General | per-user one-shot cwd for the next opener (§6.8); no argument clears |

## 12. Data model

SQLite at `<state_dir>/state.db`, WAL, numbered migrations.

````
topics        id INTEGER PK, thread_id TEXT UNIQUE NULL, message_thread_id INTEGER UNIQUE NULL,
              create_state TEXT, name_source TEXT, tg_name TEXT, tg_closed INTEGER, codex_name TEXT,
              codex_archived INTEGER, desired_name TEXT NULL, desired_archived INTEGER NULL,
              desired_from TEXT NULL, desired_applied_at INTEGER NULL,
              opener_input_id INTEGER NULL, forwarded_message_ids TEXT NULL, opener_deleted INTEGER DEFAULT 0,
              orphaned INTEGER DEFAULT 0, missing_ticks INTEGER DEFAULT 0, resumed INTEGER DEFAULT 0,
              last_activity_at INTEGER, created_at, updated_at
sync_state    key TEXT PK, value TEXT       -- discovery_cutoff, last_reconcile_at, last_update_id, last_poll_at
user_prefs    user_id INTEGER PK, pending_cwd TEXT NULL
inputs        id INTEGER PK, topic_id INTEGER, user_id INTEGER, operation TEXT, payload TEXT (JSON turn input),
              client_user_message_id TEXT UNIQUE, state TEXT, turn_id TEXT NULL, created_at, sent_at NULL
input_updates update_id INTEGER PK, input_id INTEGER, message_id INTEGER
turns         turn_id TEXT PK, thread_id TEXT, started_by TEXT, progress_message_id INTEGER NULL,
              started_at, completed_at NULL, status TEXT NULL
rendered_items item_id TEXT PK, thread_id, turn_id, message_ids TEXT (JSON), last_text_hash TEXT, revision INTEGER
output_media  id INTEGER PK, item_id TEXT, path TEXT, kind TEXT, message_id INTEGER NULL, state TEXT
files         file_id INTEGER PK, thread_id, path, sha256, size, slug, snapshot_path NULL, first_message_id, created_at,
              UNIQUE(thread_id, path, sha256), UNIQUE(thread_id, slug)
inbox_files   id INTEGER PK, thread_id, message_id, path, size, created_at
server_requests local_id INTEGER PK, thread_id, turn_id, rpc_id TEXT, method TEXT, params TEXT (JSON),
              message_ids TEXT (JSON), state TEXT, created_at, resolved_at NULL
server_request_answers request_local_id INTEGER, question_id TEXT, answer TEXT, PRIMARY KEY(request_local_id, question_id)
````

## 13. Protocol bindings and upgrades

`npm run protocol:generate` runs `codex app-server generate-ts --out src/codex/generated`,
records the Codex version in `src/codex/generated/VERSION`, committed.
`npm run protocol:diff` regenerates into a temporary directory and prints the diff
when upgrading Codex on the host. No CI dependency on a Codex binary.

## 14. Behaviors carried over from the cc-connect fork

| cc-connect fork feature | Here |
|---|---|
| Native private topic openers (#1) | Not needed: General flow (§6.3) |
| Resume failure policy (#2) | `thread/resume` failure posts an error; no silent new thread |
| Downtime summaries (#3) | §9.11 |
| Sessions across directories (#4) | `thread/list` without cwd filter |
| Voice via Realtime gateway (#9) | §8, HTTP endpoint |
| Read receipts (#10) | §9.10 |
| Topic/supergroup/archive sync (#7, #11, #15, #17) | §6.4, §6.6 |
| Native skills from slash commands (#13) | §7.6 |
| Topic status icons (#12) | §6.5 |
| Long button labels (#20) | §9.9 |
| Persistent typing (#22) | §9.10 |
| Busy-message steering and `/queue` (#21) | `turns.busy_policy` |
| Rich replies and collapsed progress (#23) | §9.2–9.4 |
| Shared Codex server (#25) | The only mode (§5) |
| Preserve session on effort change (#26) | `thread/settings/update` |
| Captionless images (#27) | §7.2 |
| Response files without agent-side commands (#28) | §9.6–9.7 |

## 15. Work breakdown

Dependency order. *Verify* items record results in `docs/protocol-notes.md`; a
contradicted assumption updates this document before dependent code.

1. Scaffold: TypeScript strict, ESM, Node 24, `tsx`, `tsc`, `node:test`, Biome,
   `protocol:generate`.
2. `codex/` client with fake-server tests. *Verify:* notification scope; `thread/resume`
   on a loaded thread; whether subscriptions pin threads; `initialize` response
   contents.
3. `store/`, `config/`.
4. `telegram/`: one-chat bot, update filter, queue with lanes, buckets and
   revisions, forum wrappers, file transfer with size checks.
5. `sync/`: intents, desired state, both directions, reconcile, icons. *Verify:*
   `thread/start` without a turn in `thread/list`; daemon auto-naming and
   `thread/name/set` interaction; whether bots receive their own `forum_topic_*`
   service messages.
6. `turns/` input: inputs/input_updates, text, images, albums, files, skills per
   cwd, steer/queue. *Verify:* `clientId` echo; `turn/steer` and `clientUserMessageId`;
   app skill frame shape.
7. `render/` and output: commentary vs final, streaming with revisions, chunking,
   HTML validity, progress, turn end, recovery (§9.8). *Verify:* agent message
   phase field.
8. `files/`: classification with roots and deny list, registry, snapshots,
   `/get`, native images with `output_media`. Manual command-tap check on iOS,
   Android, desktop.
9. Approvals and questions: adapters per method, per-question answers, stale
   handling. *Verify:* re-issue on resume.
10. `voice/`.
11. Receipts, typing, downtime drain, General cleanup, `/new` per user.
12. `ctc doctor`, `ctc link`, systemd user unit template, README.
13. Documentation-only check (2 h box): does the current Codex expose a
    transcription facility usable from a client? Record in §8.3.

## 16. Acceptance scenarios

Integration tests against a fake daemon (recorded streams) and a fake Bot API
with a budget model; fault injection where stated.

1. Write in General → topic created, opener forwarded, original deleted, reply
   streams in the topic; a `thread/name/updated` renames the topic (provisional
   title not pushed to Codex).
2. Create and name a topic in Telegram, write in it → `thread/start` on that first
   message, `thread/name/set` with the user's name, reply in the topic.
3. Start a thread in the app → topic appears; a turn from the app → quoted prompt
   labelled "app"; archive in the app → topic closes; unarchive → reopens.
4. Close a topic in Telegram → `thread/archive`; reopen → `thread/unarchive`; the bot's
   own close does not trigger a second archive. Closing a `pending_thread` topic
   makes no daemon call.
5. Stop the client; create two threads with the CLI; archive an already mapped
   thread in the app; start the client → two topics created, the mapped one
   closed, within one reconcile; nothing deleted.
6. A mapped thread is absent from both lists for one tick (injected paging
   failure) → nothing; absent again and `thread/read` not-found → topic closed,
   orphaned.
7. Crash injected after `createForumTopic` and before the mapping write → on restart
   at most one extra empty topic exists; the opener is still processed exactly
   once (persisted input), the original is deleted from General.
8. Rename a topic in Telegram while the daemon is down → after reconnect
   `thread/name/set` is issued and the reconcile does not revert the name.
9. Voice note → italic transcript, then the turn runs on that text.
10. Photo without caption → one `localImage` input, no text item.
11. PDF with caption → text ends with the attached-file line and a byte-accurate
    `text_elements` span.
12. With `allowed_roots = ["/abs/out"]`: `[report.pdf](/abs/out/report.pdf)` →
    `report.pdf /get_report_pdf`; file rewritten in place; old command → old bytes;
    new message → `/get_report_1_pdf`.
13. With cwd = `$HOME`: Codex mentions `/home/u/.codex/auth.json` and `~/.ssh/id_ed25519` →
    code spans, no registration, no snapshot.
14. `![chart](/abs/out/chart.png)` → photo once; restart after the send → not sent
    again.
15. Command approval → keyboard from the response type; approve → turn continues;
    second tap → "already answered". A two-question `requestUserInput` → response
    sent only after both answers.
16. Write while a turn runs → `turn/steer`; write just after it ended (steer rejected)
    → `turn/start`; `/stop` interrupts.
17. Kill the client mid-stream → on restart the final answer is present exactly
    once by editing the placeholder; kill between `sendMessage` and persisting →
    at most one duplicate, never a missing final answer.
18. Daemon restarts → reconnect, pending inputs checked against `thread/turns/list`,
    no duplicate turn.
19. Five topics streaming with 30 commentary items each → final answers arrive
    within the fake's budget, no 429; commentary shows in progress messages only.
20. Non-allowed user message, other-chat message, non-allowed callback, edited
    message → ignored.
21. `/new /srv/proj` by user A, then an opener by user B → B's thread uses the default
    cwd; A's next opener uses `/srv/proj` and clears the override.

## 17. Open decisions

- D1 General openers are forwarded into the new topic and deleted from General.
- D2 cwd for Telegram-created topics: `codex.default_cwd` (default `$HOME`) with the
  per-user `/new <cwd>` override. No project picker.
- D3 Archive maps to closing; delete only on `thread/deleted`.
- D4 External turns quoted with the source label only.
- D5 Voice through OpenCodex HTTP transcription; Codex-native paths deferred.
- D6 `/get_<slug>` command entities instead of `/get file-name.txt` (tappable commands
  cannot carry spaces, dots or hyphens); suffixing follows the requested
  `file-name-1.txt` shape. Needs the user's confirmation. Alternative: an inline
  "📎 report.pdf" button per message.
- D7 Archived threads never seen by the group are not backfilled as closed
  topics.

