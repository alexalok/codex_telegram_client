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
   `turn/start|steer|interrupt`, `thread/queue/add|list`, `skills/list` (takes `cwds?: string[]`,
   `forceReload?`), `model/list`, `account/rateLimits/read`.
4. Notifications used: `thread/started|archived|unarchived|deleted|closed|name/updated|status/changed`,
   `turn/started|completed`, `item/started|completed`, `item/agentMessage/delta`,
   `item/reasoning/summaryTextDelta`, `item/commandExecution/outputDelta`, `turn/plan/updated`,
   `thread/queue/changed`, `model/rerouted`, `serverRequest/resolved`, `error`, `warning`.
   *Verify (§15.2):* which lifecycle notifications reach every connection and which
   only subscribed ones.
5. Server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
   `item/permissions/requestApproval`, `item/tool/requestUserInput`, `item/tool/call`,
   `mcpServer/elicitation/request`, `account/chatgptAuthTokens/refresh`, `attestation/generate`,
   legacy `execCommandApproval`, `applyPatchApproval`. Their params and response types
   differ per method (permission approvals require a profile and scope; command
   and file approvals carry context, not a decision list). A `requestUserInput`
   question is `{ id, header, question, isOther, isSecret, options | null }`.
   *Verify (§15.9):* whether open requests are re-issued to a new connection on
   `thread/resume`.
6. `turn/start.input[]`: `text {text, text_elements[]}`, `localImage {path}`, `image`,
   `localAudio {path}`, `audio`, `skill {name,path}`, `mention`. `turn/start` accepts
   `clientUserMessageId`; the generated `userMessage` item has a `clientId` field;
   `thread/queue/list` returns `QueuedSubmission { id, input, clientUserMessageId }`, so
   queued inputs are correlatable without echo support. *Verify (§15.6):* that
   `clientId` echoes `clientUserMessageId`, and whether `turn/steer` accepts one. No
   generic file input exists. `localAudio` is model audio input, not transcription.
7. `Thread.status` is runtime status (`notLoaded|idle|active|systemError`), not archive
   state. Archive membership is only observable through `thread/list(archived)` and
   the archive notifications. `thread/read` establishes existence. *Verify (§15.5):*
   whether archive, unarchive and rename advance `recencyAt`; §6.6 does not depend
   on it but its latency does.
8. `thread/list` is backed by the rollout store, so CLI-created threads appear.
   *Verify (§15.5):* whether a `thread/start`ed thread with no turn is listed, and
   whether the daemon auto-names app-server threads (emits `thread/name/updated`)
   and whether an explicit `thread/name/set` suppresses that.
9. OpenCodex (`http://127.0.0.1:10101/v1`) serves `POST /v1/audio/transcriptions`
   (multipart, ≤ 25,000,000 bytes, model `gpt-4o-transcribe` on the subscription).
10. `codex app-server generate-ts` emits TypeScript for the protocol.
11. The `agentMessage` item carries `phase: "commentary" | "partial_answer" | "final_answer" | null`
    (generated `MessagePhase`); its documentation says providers do not emit it
    consistently and `null` means unknown. `item/started` carries the whole item, so
    a provider-set phase is known at start. *Verify (§15.7):* which phases the
    default models emit in practice, whether `null` and phased items mix within a
    turn, and how the app renders `partial_answer`.
12. *Verify (§15.8):* the directory where Codex stores generated images
    (expected under `$CODEX_HOME`), since §9.6 exempts it from the deny list.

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

5.4 Process startup, in this order:

1. open the store, then connect to the daemon; if the daemon is down, the
   Telegram-side parts of steps 2 and 3 still run and daemon-side work waits for
   the connection;
2. drain Telegram updates into the journal (§9.11); service updates become
   desired-state intents (§6.2); content updates dated before process start are
   marked `skipped` and counted, later ones stay `new`;
3. finish creation intents (§6.6 step 1), which do not depend on thread ids;
4. recover unfinished work (§9.8): `inputs` not in a terminal state, `sends` in
   `in_flight`, `output_media` not terminal, and `turns` without `completed_at`. For each
   affected thread `thread/resume` even if it is not loaded, read `thread/turns/list`
   and `thread/items/list`, reconcile, and only then release the live
   notifications buffered for that thread;
5. run the reconcile (§6.6) with a complete scan;
6. `thread/resume` every mapped, non-archived thread that `thread/loaded/list` shows
   as loaded;
7. start the single long-poll loop and process journal rows in state `new`.

A daemon reconnect while the process runs is a different sequence: the poller
keeps running and journaling, steps 4–6 run again under the same mutexes, there
is no drain, and there is never a second poller.

5.5 Subscriptions. Item-level notifications arrive only for started or resumed
threads. Each mapped row carries `subscribed` for the current connection, set by
`thread/start`/`thread/resume` and cleared on disconnect or `thread/unsubscribe`. A
thread is resumed before its first send (§6.3), at startup step 6, and when it is
not subscribed and either a `thread/loaded/list` entry shows runtime status `active`
or a `thread/status/changed` to `active` arrives (if §15.2 shows those are global).
Loaded membership alone never triggers a resume, so an unsubscribed thread the
app keeps loaded is not resubscribed until it does something.
`codex.unsubscribe_idle_hours` defaults to 0 (never unsubscribe) and exists for
operators who find, from the §15.2 pinning check, that subscriptions hold threads
in memory. *Verify (§15.2):* `thread/resume` on a loaded thread is side-effect free;
whether a subscription pins the thread.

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
from lifecycle: `tg_closed` / `codex_archived` hold the last confirmed values, and
each mirrored attribute has its own intent columns: `desired_name`,
`desired_name_from ∈ {telegram, codex}`, `desired_name_applied_at`, and
`desired_archived`, `desired_archived_from`, `desired_archived_applied_at` (`NULL`
while unapplied). A rename and an archive pending at the same time therefore do
not disturb each other. Every mirrored change first writes the desired value and
source, then performs the RPC or Bot API call, then marks it applied. The
reconcile applies unapplied intents before it compares authoritative state, so a
failed `thread/name/set` is retried instead of being overwritten by Codex's old
name. All work on a row runs under an in-process mutex keyed by the row id; the
reconcile takes the same mutexes. `name_source ∈ {user, provisional, codex}` records
who named the topic; `cwd` records the working directory chosen at creation.
Per-topic files live in `<state_dir>/topics/<topic_id>/{inbox,outbox}/`, keyed by
the row id so they exist before the thread does.

6.3 Telegram → Codex.

- **Message in General** is the "new chat" input. Steps, each checkpointed in
  the row: (a) insert `topics(create_state=creating_topic, cwd)` where `cwd` is the
  sender's `user_prefs.pending_cwd`, consumed and copied in the same transaction,
  else `codex.default_cwd`; (b) persist the input (§7.8) with this `topic_id`,
  download its media into the topic inbox (§7.5), set `opener_input_id`;
  (c) `createForumTopic` through a `sends` row (§9.8) with a provisional name (first
  40 characters of the text or "Voice message" / "Image" / "File"),
  `name_source=provisional`; store `message_thread_id`; (d) `forwardMessages` of the
  opener into the topic through a `sends` row, store the returned ids as
  `forwarded_message_ids`; (e) delete the original(s) from General, `opener_deleted=1`;
  (f) set `pending_thread` and process the persisted input (not a synthetic update)
  as the topic's first message, rendering replies against the forwarded copy.
  The `sends` rows give (c) and (d) a persisted attempt count: a lost response is
  retried once, and a possible empty duplicate topic or duplicate forward is
  accepted (an unknown empty topic becomes `pending_thread` if anyone writes in
  it). Steps (e)–(f) are idempotent via the stored ids and are completed by §6.6
  step 1 after a crash.
- **First message in a `pending_thread` topic**: set `creating_thread`, call
  `thread/start` with the row's `cwd` (for topics created in Telegram this is
  `codex.default_cwd`; the per-user `/new` override applies to General openers only,
  §6.8), store the thread id on the row **before** releasing the `thread/started`
  buffer (§6.4), set `ready`. If `name_source = user` call `thread/name/set`; if
  `provisional`, do not, so Codex's own naming can arrive. Then send the turn.
  Threads are created on the first message, never on topic creation, so an
  unused topic has no thread.
- **Message in a `ready` topic**: if the row is not `subscribed`, `thread/resume` first
  and take the running state from the response. Then assemble input (§7) and
  send: `turn/start` when idle; when a turn is running, `turn/steer`
  (`turns.busy_policy = "steer"`, default) or `thread/queue/add` (`queue`). If `turn/steer`
  is rejected because the turn ended, fall back to `turn/start`.
- **Message in an unknown topic** (created while the client was down or before
  linking): name from `reply_to_message.forum_topic_created.name` (`name_source=user`)
  or provisional; insert `pending_thread` with `cwd = codex.default_cwd`; continue as
  above.
- `forum_topic_created` → insert `pending_thread` with the name, `name_source=user`. No
  daemon call, no acknowledgement message.
- `forum_topic_edited` with a name → `desired_name` from telegram and
  `name_source=user`; if the row has a thread, `thread/name/set`; if `pending_thread`,
  only the stored name changes. Icon-only edits are ignored.
- `forum_topic_closed` → `desired_archived=true` from telegram; `thread/archive` if a
  thread exists, otherwise just `tg_closed=1` (a closed pending topic stays
  pending). `forum_topic_reopened` → the reverse. Service messages whose `from` is the
  bot are ignored; "not modified" errors count as success.
- Topic deletion is not reported. It is detected when a send fails with
  "message thread not found", or by §6.6 step 4. The row becomes orphaned: the
  thread id moves to `former_thread_id`, `thread_id` becomes `NULL`, `orphaned=1`, and
  if `sync.archive_on_topic_deleted` (default true) the thread is archived.
  Orphaned rows are skipped by rendering, sync and the loaded-list diff. Any
  later notification or discovery for that thread takes the unmapped path (§6.4)
  and creates a fresh topic; the file registry is per thread, so old `/get`
  commands keep working in the new topic. `/sync` lists orphaned rows.
- A message in a closed topic gets "this chat is archived; reopen the topic to
  continue" and no turn.

6.4 Codex → Telegram.

- `thread/started` is buffered while any `thread/start` from this client is
  outstanding (its response handler stores the thread id first). Then: if the id
  is mapped, nothing. Otherwise, if not ephemeral, no `parentThreadId`, and passing
  `sync.include_*`: insert `(thread_id, creating_topic)`, `createForumTopic` through a
  `sends` row, named from `thread.name` or the first 40 characters of `preview` (≤ 128),
  set `ready`, `thread/resume`, post the `preview` quoted and labelled by source
  (§6.7).
- `thread/name/updated` → if different from the confirmed Telegram name:
  `desired_name` from codex, `editForumTopic`, `name_source=codex`. This is how a
  provisional General title becomes Codex's title (subject to §3.8).
- `thread/archived` → `desired_archived` from codex, `closeForumTopic`. `thread/unarchived` →
  `reopenForumTopic`.
- `thread/deleted` → `deleteForumTopic` for the mapped row, delete every row whose
  `thread_id` or `former_thread_id` matches together with their
  `<state_dir>/topics/<topic_id>/` directories and the thread's `files` rows. The only
  deleting path.
- `thread/status/changed`, `turn/started`, `turn/completed` and open server requests
  drive the topic icon (§6.5).

6.5 Status icons (opt-in). `getForumTopicIconStickers` is fetched at startup and the
configured ids validated; empty disables. States `running`, `waiting` (open server
request), `idle`. Coalesced to one edit per topic per 5 s, lane 4 (§9.1). Telegram
posts a service message per icon change; this is accepted by whoever enables
the feature.

6.6 Reconcile. Runs at startup (§5.4 step 5), on reconnect, every
`sync.reconcile_interval_s` (default 60) and on `/sync`. Never destructive. A tick is
either *partial* (the default) or *complete* (every `sync.full_scan_every_ticks`
ticks, default 10, plus startup, reconnect and `/sync`).

1. Finish intents: rows in `creating_topic` (retry per §6.3 within the `sends`
   attempt limit), rows with `forwarded_message_ids` but `opener_deleted=0` (delete),
   rows in `pending_thread` with a persisted opener input (process it), rows in
   `creating_thread` (if a thread id was stored, continue; if not, the input returns
   to `pending` and a possible duplicate thread is found by discovery and gets its
   own topic), and unapplied `desired_name` / `desired_archived` values (re-issue the
   RPC or Bot API call).
2. Discovery: page `thread/list` (non-archived) newest first; threads with
   `recencyAt` (or `createdAt` when null) after `sync_state.discovery_cutoff`, unmapped
   and passing filters, are handled as `thread/started`. On a partial tick paging
   stops once a page is entirely older than the cutoff. The cutoff is set on
   first run from `sync.backfill` (`none`: now, `all`: 0, or a duration) and never
   moves. Archived threads are not discovered: a thread the group never saw does
   not get a closed topic (D7).
3. State: every mapped `ready` thread seen in a list page is compared with its
   confirmed state — seen in the archived list while confirmed non-archived →
   handle as `thread/archived`; seen in the non-archived list while confirmed
   archived → `thread/unarchived`; name differs from confirmed and no unapplied
   telegram name intent → `editForumTopic`. On a partial tick the pages are those
   from step 2 plus `thread/list(archived=true)` newest first until a page is older
   than `last_reconcile_at` minus one interval, so it only catches changes that
   moved a thread's recency. On a complete tick both lists are paged to the end
   (`limit` 100; about 20 requests per 1000 threads) and every mapped thread is
   classified as non-archived, archived or absent. Only a complete tick can
   conclude absence; mapped threads older than the discovery cutoff are
   checked by complete ticks only. *Verify (§15.5):* if archive, unarchive and rename
   advance `recencyAt`, partial ticks already see them and
   `full_scan_every_ticks` can be raised; if not, the complete tick is the
   mechanism and the worst-case latency is `full_scan_every_ticks × interval`
   (10 minutes by default).
4. Existence: threads classified absent by a complete tick, plus threads with
   `missing_ticks ≥ 1`, get `thread/read`, at most `sync.read_batch` (default 20) per
   tick, the rest on the next tick. A successful read resets `missing_ticks` (the
   thread exists but is unlisted; logged). A definitive not-found increments it;
   at 2 the topic is closed and the row orphaned per §6.3. Any other error
   leaves the counter unchanged. Rows are never deleted here.
5. Loaded: `thread/loaded/list` evaluated per §5.5.

Live notifications give latency; this loop gives correctness after downtime and
covers CLI-created threads, which never notify. A tick on which any `thread/list`
page fails skips steps 3–4 and does not count as complete.

6.7 Turns started elsewhere. When a subscribed thread emits `turn/started` for a
turn the client did not start — determined by the `userMessage` item's `clientId` not
matching any `inputs.client_user_message_id`, or, if §15.6 finds no echo, the turn id
not matching the id returned by this client's `turn/start`, with text comparison as
the last resort for this labelling only (it never decides delivery, §7.8) — the
user text is posted in the topic as a quote labelled by the thread's `source`
(`app`, `CLI`, `VS Code`, else `external`). No person's name is attached. The reply is
rendered like any other turn. `sync.mirror_external_turns` (default true) controls
the quote only.

6.8 Per-user `/new <cwd>`. Stored in `user_prefs(user_id, pending_cwd)`; when that
user's next General opener is accepted, the value is copied into the new topic
row's `cwd` and cleared in the same transaction (§6.3 step a). `/new` without an
argument clears it; another `/new` replaces it. The path must exist and be a
directory. Topics created manually in Telegram ignore it.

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
→ `text`; no caption → no text item. Media groups are collected from the journal
(§9.11) for 1 s after the first part; a crash during collection re-collects
from the journal on restart, since nothing is acknowledged outside it.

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

7.5 Inbox. `<state_dir>/topics/<topic_id>/inbox/`, keyed by the topic row so General
openers can stage media before a thread exists. Names: the Telegram file name
reduced to a safe basename (separators and control characters removed, `..`
rejected, ≤ 200 bytes) or `<kind>-<message_id>.<ext>`; `-N` on collision; created with
`wx`. Files over 20 MB are refused before download with a reply naming the Bot
API limit. Recorded in `inbox_files`. Removed with the topic directory on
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
one `inputs` row before any daemon call, holding the assembled payload (text,
element spans, local paths, transcript), the operation (`start|steer|queue`), the
`clientUserMessageId` (UUID), an `attempts` counter, and links to its journal rows via
`input_updates`. States: `pending` (not yet called) → `in_flight` (set, with
`attempts += 1`, in the transaction just before the call) → `sent | uncertain | failed`.

- A `pending` row found at recovery was never called: send it.
- An `in_flight` row found at recovery, or a `ConnectionLost` during the call, becomes
  `uncertain`.
- Resolving `uncertain` after `thread/resume`: for `start`/`steer`, read
  `thread/turns/list` and look for a `userMessage` whose `clientId` equals our id →
  `sent` with `turn_id`; for `queue`, read `thread/queue/list` for a `QueuedSubmission` with
  our `clientUserMessageId` → `sent`, and also check `thread/turns/list` in case the queue
  already started it.
- If nothing matches, echo support is confirmed (§15.6) and the thread is idle:
  wait 5 s, read again, then retry exactly once with the same
  `clientUserMessageId` (`attempts` becomes 2) and post "re-sent after a connection
  loss". A second unconfirmed outcome → `failed` with a notice.
- If echo support is absent, or the thread is running, or `attempts` is already 2:
  no automatic retry; the row stays `uncertain` and the user is told "I can't tell
  whether this reached Codex; resend if needed".

Text comparison never decides delivery. Queue operations follow the same rules.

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

9.2 Commentary versus final answer. Codex emits many `agentMessage` items per turn.
Classification uses `phase` (§3.11): `final_answer` → final; `commentary` and
`partial_answer` → commentary; `null` → unknown. A turn runs in *phase mode* if its
first agent message carries a non-null phase, otherwise in *fallback mode*; an
unknown phase inside phase mode counts as commentary. Only final answers get
their own Telegram message(s), produced by one idempotent `finalizeItem(turn, item)`
function that renders, chunks, registers files and native images (§9.6–9.7) and
records `rendered_items` / `output_media`. It runs at `item/completed` in phase mode,
and in fallback mode at `turn/completed` with status `completed` on the turn's last
agent message (promotion). Interrupted or failed turns promote nothing: the last
commentary stays in the collapsed progress message and §9.5 posts the status
line. Commentary is shown as the latest line of the turn's progress message
(§9.4), never scanned for paths, and not shown at all when `progress = "off"`.

9.3 Streaming. In phase mode `item/started` for a final-answer item creates a
placeholder and a `rendered_items` row; deltas are flushed by `editMessageText` on an
interval derived from the edit bucket: `60 s × live_editable_messages /
edits_per_minute`, floor `telegram.stream_edit_interval_ms` (default 1500), where live
editable messages include progress messages of running turns. In fallback mode
the final answer is not streamed: deltas update the progress message and the
answer is posted whole at promotion. Before each edit, open Markdown constructs
are closed so the HTML is valid. `finalizeItem` renders from the item alone and
edits the messages in `rendered_items`, adding continuations as needed, so a
renderer that missed every delta still produces the right result. Text over 4096
visible characters splits at paragraph or fence boundaries, falling back to a
hard split on a code point boundary outside tags and entities; each chunk is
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

9.6 Local paths in output. Processed inside `finalizeItem` (§9.2), so once per final
item, with the result recorded in `output_media` so a restart does not resend.
Markdown links and bare absolute paths are considered when the path, after
`realpath`, is a regular file and passes these rules in order:

- exemptions, always allowed: the topic's own inbox and outbox, and Codex's
  generated-image directory (§3.12);
- deny list, which beats allowed roots: `$CODEX_HOME`, `~/.ssh`, `~/.gnupg`, the client's
  config directory, `state_dir`;
- allowed roots: `files.allowed_roots`, the thread cwd and `/tmp`; within the matched
  root, any dot-prefixed segment below the root denies (`<cwd>/.env` is refused;
  a root under `~/.local/state` is fine).

Then:

- image extension → `sendPhoto` as a reply to the agent message, `sendDocument` if
  over 10 MB or if `sendPhoto` fails for any reason; once per message; link text
  stays as plain text;
- link with `:line` → `<code>app.py:12</code>`, no command;
- other file → registered (§9.7), rendered `<code>report.pdf</code> /get_report_pdf`
  with the command as a bot command entity. Tapping sends it in the same topic
  (standard client behavior; manual check in §15.8).

Everything else is left as a code span. Codex is never told about this.

9.7 File registry. Immutable rows in `files`, identity `(thread_id, path, content_key)`.
Registration: `stat` the file; if `(path, size, mtime_ns)` equals the newest row for
that path, reuse it without copying. Otherwise, if `size ≤ files.snapshot_max_bytes`
(default 50 MB, the upload limit): copy with `fs.copyFile(src, dst, COPYFILE_FICLONE)`
to `<state_dir>/topics/<topic_id>/outbox/<tmp>`, hash the copy,
`content_key = sha256:<hex>`; if a row with that key exists, discard the copy and
reuse it; otherwise rename the copy into `outbox/<file_id>/<basename>` and insert
the row with its slug in one transaction. Larger files get
`content_key = stat:<size>:<mtime_ns>`, `snapshot_path NULL`, and `/get` answers "too
large for Telegram".

Slug: `path.parse(basename)` → `name`, `ext`; lower-case, map `[^a-z0-9]` → `_`, collapse
`_` runs; `ext` is cut to 8 characters; `name` with fewer than two alphanumerics
becomes `file`. Candidates are `<name>_<ext>`, then `<name>_<n>_<ext>` for `n = 1, 2, …`
(without `_<ext>` when there is none); for each candidate `name` is truncated to
`32 − len("/get_") − len(suffix)` using that candidate's actual suffix; the first
candidate unique in the thread wins; if the budget for `name` drops below 2 the
slug is `file_<file_id>`. `report.pdf` → `report_pdf`; same path, new content →
`report_1_pdf`.

`/get_<slug>` (tapped) or `/get <slug>` (typed) sends the snapshot with `sendDocument`
as a reply. Bytes other than the snapshot are never sent through an old command;
a missing snapshot answers "unavailable". The registry is per thread, which is per
topic, which is what "the chat" means in a forum; when a thread gets a new topic
after an orphaning (§6.3) its registry carries over.

The command form deviates from the requested `/get file-name.txt`: a tappable command
entity cannot contain spaces, dots or hyphens, and tapping `/get` in
`/get file-name.txt` would send only `/get`. See D6.

9.8 Sends and recovery of unfinished output. Every Bot API call that creates
something (`sendMessage`, `sendDocument`, `sendPhoto`, `forwardMessages`,
`createForumTopic`) goes through a `sends` row: `attempts` is incremented and `state`
set to `in_flight` in a transaction before the call; the result (message or topic
id) is persisted right after; `rendered_items`, `output_media` and `topics` reference
the row. Recovery (§5.4 step 4) treats the units separately: daemon completion
of a turn and delivery of its output are different facts, and a turn can be
`completed` while its final answer is still queued.

- `sends` in `in_flight`: `attempts < 2` → retry (this is the one place a duplicate can
  arise); otherwise `failed`, and the topic gets "a message may not have been
  delivered".
- `output_media` not terminal → run or finish its delivery.
- `inputs` not terminal → §7.8.
- `turns` without `completed_at`, and completed turns whose final item has no
  `rendered_items` row: after `thread/resume`, read `thread/turns/list` and
  `thread/items/list`, run `finalizeItem` for the final item (compare by item id and
  `last_text_hash`, edit or post as needed), mark the turn as the daemon reports;
  then release buffered live notifications for the thread.

Guarantee: at most one duplicate per `sends` row over any sequence of restarts,
and never a silently lost final answer; a give-up is always announced in the
topic. Scenario 17 covers both sides of the send/commit window.

9.9 Approvals and questions. Each server request is stored in `server_requests`
with a local short id for callback data (`a:<local_id>:<n>`). Rendering and
responses are method-specific adapters over the generated types: command and
file approvals offer the decisions their response type allows (approve once,
approve for session where the type permits, decline), permission approvals offer
the profile/scope choices from the request. `item/tool/requestUserInput` renders one
message per question following the generated question type: `options` as buttons
(numbered buttons for long labels), `options = null` or `isOther` → free text accepted
as a reply to that question message, `isSecret` → reply only, deleted after it is
read and never echoed. Answers are stored per question in
`server_request_answers` and the aggregate response is sent when every question is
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

9.11 Update journal and downtime drain. Every `getUpdates` result is written to
`updates(update_id PK, json, received_at, state)` in the same transaction that
advances `last_update_id` and `last_poll_at`; nothing is acknowledged to Telegram that
is not on disk. Processing reads rows in state `new` in order and marks them
`processed` or `skipped`; `input_updates` references them; rows older than 7 days are
pruned. At startup (§5.4 step 2) polling is paged until empty before anything is
sent. Service updates are applied as desired-state intents; content updates whose
`date` is before process start are marked `skipped` and counted per topic, and one
notice per affected topic is posted after step 6 ("3 messages between 14:02 and
14:20 were not processed; resend what is still relevant"); if `last_poll_at` is
older than 24 hours the notice says the count is a lower bound. Content updates
dated after process start stay `new` and are processed in step 7.

## 10. Configuration

`~/.config/codex_telegram_client/config.toml` (`--config` overrides). Secrets come from
environment variables named in the file. Required: `telegram.token_env`,
`telegram.chat_id`, non-empty `telegram.allowed_user_ids`. Everything else defaults.

```toml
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
unsubscribe_idle_hours = 0          # 0 = keep subscriptions; see §5.5

[sync]
reconcile_interval_s = 60
full_scan_every_ticks = 10          # complete thread/list scans; see §6.6
read_batch = 20                     # thread/read calls per tick for existence checks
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
allowed_roots = []                  # in addition to thread cwd and /tmp; deny list wins; see §9.6

[state]
dir = "~/.local/state/codex_telegram_client"
```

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

```
topics        id INTEGER PK, thread_id TEXT UNIQUE NULL, former_thread_id TEXT NULL,
              message_thread_id INTEGER UNIQUE NULL, create_state TEXT, cwd TEXT,
              name_source TEXT, tg_name TEXT, tg_closed INTEGER, codex_name TEXT, codex_archived INTEGER,
              desired_name TEXT NULL, desired_name_from TEXT NULL, desired_name_applied_at INTEGER NULL,
              desired_archived INTEGER NULL, desired_archived_from TEXT NULL, desired_archived_applied_at INTEGER NULL,
              opener_input_id INTEGER NULL, create_send_id INTEGER NULL, forward_send_id INTEGER NULL,
              forwarded_message_ids TEXT NULL, opener_deleted INTEGER DEFAULT 0,
              orphaned INTEGER DEFAULT 0, missing_ticks INTEGER DEFAULT 0, subscribed INTEGER DEFAULT 0,
              last_activity_at INTEGER, created_at, updated_at
sync_state    key TEXT PK, value TEXT       -- discovery_cutoff, last_reconcile_at, last_full_scan_tick,
                                            -- last_update_id, last_poll_at
user_prefs    user_id INTEGER PK, pending_cwd TEXT NULL
updates       update_id INTEGER PK, json TEXT, received_at INTEGER, state TEXT   -- new | processed | skipped
inputs        id INTEGER PK, topic_id INTEGER, user_id INTEGER, operation TEXT, payload TEXT (JSON turn input),
              client_user_message_id TEXT UNIQUE, state TEXT, attempts INTEGER DEFAULT 0, turn_id TEXT NULL,
              created_at, sent_at NULL
input_updates update_id INTEGER PK REFERENCES updates, input_id INTEGER, message_id INTEGER
sends         id INTEGER PK, kind TEXT, topic_id INTEGER NULL, payload_hash TEXT, attempts INTEGER,
              state TEXT, result TEXT NULL (JSON: message ids / topic id), created_at, finished_at NULL
turns         turn_id TEXT PK, thread_id TEXT, started_by TEXT, mode TEXT (phase | fallback),
              progress_message_id INTEGER NULL, started_at, completed_at NULL, status TEXT NULL
rendered_items item_id TEXT PK, thread_id, turn_id, send_ids TEXT (JSON), message_ids TEXT (JSON),
              last_text_hash TEXT, revision INTEGER
output_media  id INTEGER PK, item_id TEXT, path TEXT, kind TEXT, send_id INTEGER NULL, message_id INTEGER NULL, state TEXT
files         file_id INTEGER PK, thread_id, path, content_key TEXT, size, mtime_ns, slug, snapshot_path NULL,
              first_message_id, created_at, UNIQUE(thread_id, path, content_key), UNIQUE(thread_id, slug)
inbox_files   id INTEGER PK, topic_id, message_id, path, size, created_at
server_requests local_id INTEGER PK, thread_id, turn_id, rpc_id TEXT, method TEXT, params TEXT (JSON),
              message_ids TEXT (JSON), state TEXT, created_at, resolved_at NULL
server_request_answers request_local_id INTEGER, question_id TEXT, answer TEXT, PRIMARY KEY(request_local_id, question_id)
```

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
   contents; `serverRequest/resolved` semantics.
3. `store/` (including the `updates` journal and `sends`), `config/`.
4. `telegram/`: one-chat bot, update filter, journal-backed poller, queue with
   lanes, buckets and revisions, forum wrappers, file transfer with size checks.
   Includes one manual soak test against a real test group recording the
   measured 429 thresholds for sends and edits, so the fake's budget model is
   calibrated rather than assumed.
5. `sync/`: intents, desired state, both directions, partial and complete
   reconcile, orphaning, icons. *Verify:* `thread/start` without a turn in
   `thread/list`; daemon auto-naming and `thread/name/set` interaction; whether
   archive, unarchive and rename advance `recencyAt`; whether bots receive their own
   `forum_topic_*` service messages.
6. `turns/` input: inputs/input_updates, text, images, albums, files, skills per
   cwd, steer/queue, uncertain-input resolution. *Verify:* `clientId` echo;
   `turn/steer` and `clientUserMessageId`; `thread/queue/list` contents; app skill
   frame shape.
7. `render/` and output: phase and fallback modes, `finalizeItem`, streaming with
   revisions, chunking, HTML validity, progress, turn end, recovery (§9.8).
   *Verify:* phases emitted by the default models, `null` mixing, `partial_answer`
   presentation in the app.
8. `files/`: classification with exemptions, deny list and roots, registry,
   snapshots, `/get`, native images with `output_media`. *Verify:* Codex's
   generated-image directory. Manual command-tap check on iOS, Android, desktop.
9. Approvals and questions: adapters per method, question types, per-question
   answers, stale handling. *Verify:* re-issue on resume.
10. `voice/`.
11. Receipts, typing, downtime drain, General cleanup, `/new` per user.
12. `ctc doctor`, `ctc link`, systemd user unit template, README.
13. Documentation-only check (2 h box): does the current Codex expose a
    transcription facility usable from a client? Record in §8.3.

## 16. Acceptance scenarios

Integration tests against a fake daemon (recorded streams) and a fake Bot API
with a budget model calibrated by §15.4; fault injection where stated.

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
5. Stop the client; create two threads with the CLI; archive a mapped thread
   whose last activity is older than every other thread; start the client → two
   topics created and the old mapped one closed by the startup complete scan;
   nothing deleted.
6. A mapped thread is absent from a complete scan → `thread/read` succeeds → nothing,
   counter reset. Absent again and `thread/read` not-found → `missing_ticks = 1`, still
   open; on the next tick not-found again → topic closed, row orphaned. A tick with
   an injected paging failure changes nothing.
7. Crash injected after `createForumTopic` returns and before its `sends` result is
   persisted → on restart at most one extra empty topic exists, `attempts = 2`; the
   opener is processed exactly once (persisted input), the original is deleted
   from General. A second injected crash at the same point → `failed`, notice in
   General, no third topic.
8. Rename a topic in Telegram while the daemon is down → after reconnect
   `thread/name/set` is issued and the reconcile does not revert the name. A rename
   pending while Codex archives the same thread → both applied, neither lost.
9. Voice note → italic transcript, then the turn runs on that text.
10. Photo without caption → one `localImage` input, no text item.
11. PDF with caption → text ends with the attached-file line and a byte-accurate
    `text_elements` span.
12. With `allowed_roots = ["/abs/out"]`: `[report.pdf](/abs/out/report.pdf)` →
    `report.pdf /get_report_pdf`; file rewritten in place → new message gets
    `/get_report_1_pdf`, old command → old bytes; a file with a 12-character
    extension gets a slug within 32 characters.
13. With cwd = `$HOME`: Codex mentions `/home/u/.codex/auth.json`, `~/.ssh/id_ed25519` and
    `$HOME/.env` → code spans, no registration, no snapshot; a file the user sent
    (in the topic inbox under `~/.local/state/...`) mentioned back → delivered.
14. `![chart](/abs/out/chart.png)` → photo once; restart after the send → not sent
    again. An image under Codex's generated-image directory → photo.
15. Command approval → keyboard from the response type; approve → turn continues;
    second tap → "already answered". A two-question `requestUserInput` → response
    sent only after both answers; an `isSecret` question → the reply is deleted.
16. Write while a turn runs → `turn/steer`; write just after it ended (steer rejected)
    → `turn/start`; `/stop` interrupts.
17. Kill the client mid-stream → on restart the final answer is present exactly
    once by editing the placeholder. Kill between `sendMessage` and persisting its
    result → at most one duplicate. Kill after `turn/completed` with the final answer
    still queued → delivered on restart. Never a missing final answer.
18. Daemon restarts → reconnect, `in_flight` inputs resolved against
    `thread/turns/list` (and `thread/queue/list` for queued ones), no duplicate turn;
    with echo support disabled in the fake → no retry, "resend if needed" notice.
19. Five topics streaming with 30 commentary items each → final answers arrive
    within the fake's budget, no 429; commentary shows in progress messages only.
    A fallback-mode turn (null phases) → answer posted at `turn/completed`, not
    streamed; an interrupted fallback turn → no answer promoted.
20. Non-allowed user message, other-chat message, non-allowed callback, edited
    message → ignored.
21. `/new /srv/proj` by user A, then an opener by user B → B's thread uses the default
    cwd; A's next opener uses `/srv/proj` and clears the override; a topic A creates
    manually afterwards uses the default cwd.
22. Kill the client during a media group's 1 s collection → on restart both parts
    are processed as one input from the journal; nothing lost, nothing doubled.
23. Delete a topic in Telegram → next send orphans the row and archives the thread;
    unarchive in the app → a fresh topic is created and an old `/get` command in it
    delivers the file.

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

