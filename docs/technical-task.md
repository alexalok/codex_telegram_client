# codex_telegram_client — Technical Task

Status: implementation in progress; verified protocol corrections are recorded below.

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
- Preserving Telegram topic contents after archive; archiving deletes the topic.

## 3. Verified environment facts and assumptions

Checked on the target host (Codex CLI 0.164.0, Node 24.21); commands and
evidence are in `docs/protocol-notes.md`. Items marked _verify_ are assumptions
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
   Verified: lifecycle and status notifications reach all initialized connections;
   turn and item notifications reach subscribed connections only.
5. Server requests: `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
   `item/permissions/requestApproval`, `item/tool/requestUserInput`, `item/tool/call`,
   `mcpServer/elicitation/request`, `account/chatgptAuthTokens/refresh`, `attestation/generate`,
   legacy `execCommandApproval`, `applyPatchApproval`. Their params and response types
   differ per method (permission approvals require a profile and scope; command
   and file approvals carry context, not a decision list). A `requestUserInput`
   question is `{ id, header, question, isOther, isSecret, options | null }`.
   Verified for command approvals: open requests are re-issued with the same
   RPC ID on resume. Other request kinds remain unprobed.
6. `turn/start.input[]`: `text {text, text_elements[]}`, `localImage {path}`, `image`,
   `localAudio {path}`, `audio`, `skill {name,path}`, `mention`. `turn/start` accepts
   `clientUserMessageId`; the generated `userMessage` item has a `clientId` field;
   `thread/queue/list` returns `QueuedSubmission { id, input, clientUserMessageId }`, so
   queued inputs are correlatable. Verified: `clientId` echoes
   `clientUserMessageId` for both start and steer, after asynchronous persistence. No
   generic file input exists. `localAudio` is model audio input, not transcription.
7. `Thread.status` is runtime status (`notLoaded|idle|active|systemError`), not archive
   state. Archive membership is only observable through `thread/list(archived)` and
   the archive notifications. `thread/read` establishes existence. Verified:
   archive, unarchive and rename do not advance `recencyAt`; complete scans
   provide their reconciliation latency.
8. `thread/list` is backed by the rollout store, so CLI-created threads appear.
   Verified: empty started threads are readable but absent from the non-archived
   list. App-server threads are auto-named; a pre-turn explicit name does not
   suppress the automatic name. Reapply a user name once per §6.4; that correction
   remained stable in the live probe.
9. OpenCodex (`http://127.0.0.1:10101/v1`) serves `POST /v1/audio/transcriptions`
   (multipart, ≤ 25,000,000 bytes, model `gpt-4o-transcribe` on the subscription).
10. `codex app-server generate-ts` emits TypeScript for the protocol.
11. The `agentMessage` item carries `phase: "commentary" | "partial_answer" | "final_answer" | null`
    (generated `MessagePhase`); its documentation says providers do not emit it
    consistently and `null` means unknown. `item/started` carries the whole item, so
    live 0.164.0 starts agent messages with `phase: null`; the phase arrives at completion. _Verify (§15.7):_ which phases the
    default models emit in practice, whether `null` and phased items mix within a
    turn, and how the app renders `partial_answer`.
12. The installed build documents `$CODEX_HOME/generated_images` as its image
    output directory; §9.6 exempts it. A real generated image was not produced
    solely for the directory check; see protocol-notes for the inspected sources.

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

```
Telegram Bot API  ◄── long polling / sendMessage / forum topic API ──►  codex_telegram_client
                                                                              │
                                                                   JSON-RPC 2.0 over WebSocket
                                                                   over the daemon's Unix socket
                                                                              ▼
                                                              codex app-server daemon (per account)
```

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
`$CODEX_HOME/app-server-control/app-server-control.sock`. The client always connects
to that socket directly; it runs on the daemon's host by design. Remote
operation through `codex app-server proxy` (the desktop app's SSH relay) is out of
scope.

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
   desired-state intents (§6.2); content updates **fetched by this drain** whose
   `date` is earlier than process start minus 5 s are marked `skipped` and counted;
   journal rows that were already present at startup in state `new` or
   `assembling` are previous work and are never skipped;
3. finish creation intents (§6.6 step 1), which do not depend on thread ids;
4. recover unfinished work (§9.8): `inputs` not in a terminal state, `sends` in
   `pending` or `in_flight`, `output_media` not terminal, `rendered_items` without
   `finalized_at` whose turn is completed, and `turns` without `completed_at`. For each
   affected thread `thread/resume` even if it is not loaded, read `thread/turns/list`
   and `thread/items/list`, reconcile, and only then release the live
   notifications buffered for that thread;
5. run the reconcile (§6.6) with a complete scan;
6. `thread/resume` every mapped, non-orphaned, non-archived thread that
   `thread/loaded/list` shows as loaded;
7. start the single long-poll loop and process journal rows in state `new`.

A daemon reconnect while the process runs is a different sequence: the poller
keeps running and journaling, steps 4–6 run again under the same mutexes, there
is no drain, and there is never a second poller.

5.5 Subscriptions. Item-level notifications arrive only for started or resumed
threads. Subscription state is per connection and kept in memory: `subscribed`
and, when the client itself unsubscribed a thread for idleness,
`unsubscribed_idle_at`; both are cleared on disconnect. A thread is resumed before
its first send (§6.3), at startup step 6, and on every reconcile tick for any
mapped, non-orphaned thread that `thread/loaded/list` shows loaded while not
subscribed — except threads this client unsubscribed for idleness, which are
resumed only when `thread/read` reports runtime status `active` or a
global `thread/status/changed` to `active` arrives. `thread/loaded/list` contains
thread IDs only, so a loaded entry itself has no status.

`topics.last_activity_at` is the completion time of the last turn the client
finalized or deliberately skipped; `mapThread` (§6.4) sets it to the thread's
latest turn, so history is never replayed. After any resume the client reads
`thread/turns/list`; among turns completed after `last_activity_at` that were not
started from Telegram (those are recovered by §9.8), it runs `finalizeItem` (§9.2)
for the latest one only and, if more were skipped, posts one line "N earlier
turns ran elsewhere and are not shown"; `last_activity_at` advances to the latest.
This keeps a turn that ran between ticks visible without mirroring transcripts
(§2 non-goal) or flooding the send budget after downtime.

`codex.unsubscribe_idle_hours` defaults to 0 (never unsubscribe) and exists for
operators who find, from the §15.2 pinning check, that subscriptions hold threads
in memory. Verified: resuming a loaded thread preserves history and runtime state; an
empty goal notification was observed. Long-term subscription pinning remains
inconclusive; retain the default of never unsubscribing.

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
from lifecycle: `codex_archived` holds confirmed archive state; `tg_closed` is a
legacy field no longer updated by close/reopen events, and
each mirrored attribute has its own intent columns: `desired_name`,
`desired_name_from ∈ {telegram, codex}`, `desired_name_applied_at`, and
`desired_archived`, `desired_archived_from`, `desired_archived_applied_at` (`NULL`
while unapplied). A rename and an archive pending at the same time therefore do
not disturb each other. Every mirrored change first writes the desired value and
source, then performs the RPC or Bot API call, then marks it applied. The
reconcile applies unapplied intents before it compares authoritative state, so a
failed `thread/name/set` is retried instead of being overwritten by Codex's old
name. An archived thread rejects rename and resume: its name intent remains
unapplied until a real unarchive. Never transiently unarchive to rename. When
both intents are pending on a non-archived thread, apply rename before archive. All work on a row runs under an in-process mutex keyed by the row id; the
reconcile takes the same mutexes. `name_source ∈ {user, provisional, codex}` records
who named the topic; `cwd` records the working directory chosen at creation.
Per-topic files live in `<state_dir>/topics/<topic_id>/{inbox,outbox}/`, keyed by
the row id so they exist before the thread does.

6.3 Telegram → Codex.

Only `is_topic_message = true` identifies a topic message; otherwise route to
General even when `message_thread_id` is present (General replies may carry the
replied-to message ID in that field).

- **Message in General** is the "new chat" input. Step (a) is one transaction:
  insert `topics(create_state=creating_topic, cwd)` where `cwd` is the sender's
  `user_prefs.pending_cwd` (consumed) else `codex.default_cwd`; insert the `inputs` row in
  state `assembling` with this `topic_id`, set `opener_input_id`; link the journal
  update(s) through `input_updates`. A journal row that is already linked to an
  input is never processed again; reprocessing resumes that input instead, so a
  crash here cannot create a second topic or lose the cwd override. Then
  (b) assemble: download media into the topic inbox (§7.5), transcribe voice,
  write the payload, set `pending`; (c) `createForumTopic` through a `sends` row
  (§9.8) with a provisional name (first 40 characters of the text or "Voice
  message" / "Image" / "File"), `name_source=provisional`; store `message_thread_id`;
  (d) `forwardMessages` of the opener into the topic through a `sends` row, store the
  returned ids as `forwarded_message_ids`; (e) delete the original(s) from General,
  `opener_deleted=1`; post "Created topic <name>" in General with the name linking
  to `https://t.me/c/<chat_id without -100>/<message_thread_id>`, using a durable
  topic-keyed `sends` notice and logging any failure without blocking the opener;
  (f) set `pending_thread` and process the persisted input (not a
  synthetic update) as the topic's first message, rendering replies against the
  forwarded copy. The `sends` rows give (c) and (d) a persisted attempt count: a
  lost response is retried once by re-running the step with the same row, and a
  possible empty duplicate topic or duplicate forward is accepted (an unknown
  empty topic becomes `pending_thread` if anyone writes in it). Steps (b)–(f) are
  idempotent via the stored state and are completed by §6.6 step 1 after a crash.
- **First message in a `pending_thread` topic**: set `creating_thread`, call
  `thread/start` with the row's `cwd` (for topics created in Telegram this is
  `codex.default_cwd`; the per-user `/new` override applies to General openers only,
  §6.8), store the thread id on the row **before** releasing the `thread/started`
  buffer (§6.4), set `ready`. If `name_source = user` call `thread/name/set`; if
  `provisional`, do not, so Codex's own naming can arrive. Then send the turn.
  Threads are created on the first message, never on topic creation, so an
  unused topic has no thread.
- **Message in a `ready` topic**: if the thread is not subscribed, `thread/resume` first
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
- `forum_topic_closed` and `forum_topic_reopened` are ignored, without state or
  daemon changes. Topic deletion is the Telegram counterpart of archive.
  `TOPIC_NOT_MODIFIED` and ordinary "not modified" mutation errors count as success.
- **Orphaning** has three causes with different consequences, both ending in the
  same tombstone shape, persisted before the external side effect: the thread id moves to
  `former_thread_id`, `thread_id` becomes `NULL`, `orphaned=1`, `orphan_cause` and
  `orphaned_at` are set, and the row is skipped by rendering, discovery and the
  loaded-list diff. (1) _Topic deleted in Telegram_ (not reported by Telegram;
  detected by a send failure or bounded no-op name probes): if
  `sync.archive_on_topic_deleted` (default true) the same transaction writes
  `desired_archived=true` from telegram, and §6.6 step 1 applies unapplied intents
  on orphaned rows against `former_thread_id`, so a failed or interrupted
  `thread/archive` is retried like any other intent. The resulting `thread/archived`
  is absorbed by the tombstone rule below. (2) _Thread absent in Codex_ (§6.6
  step 4): the topic is deleted; nothing is sent to the daemon. (3) _Thread archived_:
  persist an orphan-by-archive tombstone and a Codex-sourced deletion intent,
  then `deleteForumTopic`; retain the registry and former inbox/outbox.
  Tombstone rule: notifications for a `former_thread_id` (`thread/archived`,
  `thread/name/updated`, `thread/status/changed`, `thread/closed`) are ignored.
  Recreation happens only through `mapThread` (§6.4), and only on evidence of
  activity after the deletion: discovery when `recencyAt > orphaned_at`,
  `thread/unarchived`. Turn notifications are subscription-only; discovery is
  the mechanism for activity on orphaned threads, and its latency applies. The file registry is per thread, so old `/get` commands
  keep working in the new topic, and the former topic's inbox and outbox stay
  deliverable (§9.6). `/sync` and `/status` list orphaned rows.


6.4 Codex → Telegram.

- `mapThread(thread)` is the single entry point for giving an unmapped thread a
  topic. Preconditions: not ephemeral, no `parentThreadId`, passes `sync.include_*`
  unless the matched tombstone originated in Telegram (`opener_input_id IS NOT NULL`
  or `name_source = 'user'`). Only those tombstones bypass the scope filters;
  app/CLI tombstones, including manually orphaned ones, remain scope-filtered. It inserts `(thread_id, creating_topic)`, calls `createForumTopic` through a
  `sends` row named from `thread.name` or the first 40 characters of `preview` (≤ 128),
  sets `ready` with `last_activity_at` = the previous tombstone's watermark when
  recreating, otherwise the thread's latest completion (so first mapping replays
  nothing from history), `thread/resume`s, posts the `preview` quoted and
  labelled by source (§6.7), and for a recreated thread adds one line "topic
  recreated; the previous one was deleted".
- `thread/started` is buffered while any `thread/start` from this client is
  outstanding (its response handler stores the thread id first). Then: if the id
  is mapped, nothing; otherwise `mapThread`.
- `thread/unarchived` for an unmapped thread (including a `former_thread_id`) →
  `mapThread` creates a fresh topic and carries forward the previous activity
  watermark for normal latest-turn catch-up. A non-archived complete-scan entry
  also recreates an archive tombstone even when recency did not advance. Turn notifications are subscription-only, so new activity on an unmapped
  thread is found through discovery, not `turn/started`.
- `thread/name/updated` for a `name_source=user` row: the first differing daemon
  name writes a telegram-sourced desired-name intent to reapply the user name;
  persist `user_name_reapplied=1` before issuing it. Do not edit the Telegram name.
  If the daemon changes the name again after that correction, accept it as codex
  below; never loop. A new explicit Telegram rename resets the one-shot marker.
- Otherwise `thread/name/updated` → if different from the confirmed Telegram name:
  `desired_name` from codex, `editForumTopic`, `name_source=codex`. This is how a
  provisional General title becomes Codex's title (subject to §3.8).
- `thread/archived` → persist `desired_archived` and orphan-by-archive, then
  `deleteForumTopic`; no resume or rendering while archive is pending.
- `thread/deleted` → `deleteForumTopic` for the mapped row, delete every row whose
  `thread_id` or `former_thread_id` matches together with their
  `<state_dir>/topics/<topic_id>/` directories and the thread's `files` rows. This permanently removes the retained registry as well.
- `thread/status/changed`, `turn/started`, `turn/completed` and open server requests
  drive the topic icon (§6.5).

6.5 Status icons (opt-in). `getForumTopicIconStickers` is fetched at startup and the
configured ids validated; empty disables. States `running`, `waiting` (open server
request), `idle`. Coalesced to one edit per topic per 5 s, lane 4 (§9.1). Telegram
posts a service message per icon change; this is accepted by whoever enables
the feature.

6.6 Reconcile. Runs at startup (§5.4 step 5), on reconnect, every
`sync.reconcile_interval_s` (default 60) and on `/sync`. Never destructive. A tick is
either _partial_ (the default) or _complete_ (every `sync.full_scan_every_ticks`
ticks, default 10, plus startup, reconnect and `/sync`). Every `thread/list` call
passes explicit filters: `modelProviders: []` (all providers, so threads recorded
under a previous provider configuration are not invisible), `sourceKinds` set to
**every** value of the generated `ThreadSourceKind` union (omitting it would hide
non-interactive kinds, and a narrowed `sync.include_sources` must not hide threads
mapped earlier or eligible Telegram-originated recreations), `sortKey: "recency_at"`,
`sortDirection: "desc"`, `limit: 100`. `sync.include_sources` and
`sync.include_cwd_prefixes` are applied in exactly one place: `mapThread`'s
preconditions, including recreated app/CLI threads. Only tombstones with
`opener_input_id IS NOT NULL` or `name_source = 'user'` bypass those filters.

1. Finish intents: rows in `creating_topic` (retry per §6.3 within the `sends`
   attempt limit), inputs in `assembling` (resume assembly), rows with
   `forwarded_message_ids` but `opener_deleted=0` (delete), rows in `pending_thread` with
   a persisted opener input (process it), rows in `creating_thread` (if a thread id
   was stored, continue; if not, the input returns to `pending` and a possible
   duplicate empty thread is not listed; discovery finds it only after a turn
   exists (a stored ID is recovered with `thread/read`)), and unapplied
   `desired_name` / `desired_archived` values (re-issue the RPC or Bot API call;
   for orphaned rows the RPC targets `former_thread_id` and no Bot API call is made).
2. Discovery: page the non-archived list. For each unmapped thread, first look
   for a tombstone (`former_thread_id` match): if one exists, the thread goes to
   `mapThread` (§6.4) only when `recencyAt > orphaned_at`, and the ordinary cutoff
   rule is not consulted; otherwise it goes to `mapThread` when `recencyAt` (or
   `createdAt` when null) is after `sync_state.discovery_cutoff`. On a partial tick paging stops once a page is entirely
   older than the cutoff. The cutoff is set on first run from `sync.backfill`
   (`none`: now, `all`: 0, or a duration) and never moves. Archived threads are not
   discovered: a thread the group never saw does not get a topic (D7).
3. State: every mapped `ready` thread seen in a list page is compared with its
   confirmed state — seen in the archived list while confirmed non-archived →
   handle as `thread/archived`; seen in the non-archived list while confirmed
   archived → `thread/unarchived`; name differs from confirmed and no unapplied
   telegram name intent → `editForumTopic`. On a partial tick the pages are those
   from step 2 plus `thread/list(archived=true)` newest first until a page is older
   than `last_reconcile_at` minus one interval, so it only catches changes that
   moved a thread's recency. On a complete tick both lists are paged to the end
   (about 20 requests per 1000 threads) and every mapped thread is classified as
   non-archived, archived or absent; absent ones get `existence_check_pending=1`.
   Mapped threads older than the discovery cutoff are checked by complete ticks
   only. Verified archive, unarchive and rename do not advance `recencyAt`:
   complete ticks are the mechanism, with worst-case latency
   `full_scan_every_ticks × interval` (10 minutes by default).

4. Existence: rows with `existence_check_pending=1` or `missing_ticks ≥ 1` get
   `thread/read`, at most `sync.read_batch` (default 20) per tick, oldest flag first;
   the rest keep their flag for the next tick. A successful read clears the flag
   and resets `missing_ticks` (the thread exists but is unlisted; logged). A
   definitive not-found clears the flag and increments `missing_ticks`; at 2 the row
   is orphaned per §6.3 cause (2). Any other error leaves both unchanged. Rows
   are never deleted here.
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
made during an outage longer than that are lost and Codex's state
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

```
Attached file: /abs/inbox/report.pdf
```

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
up to the 100 cap. _Verify (§15.6):_ whether the app also includes `$skill` in the
`text` item, and mirror that.

7.7 Sender attribution. Stored per input. Nothing added to the prompt.

7.8 Durable inputs and delivery. Every accepted message (or media group) becomes
one `inputs` row before any daemon call, linked to its journal rows through
`input_updates` in the same transaction, holding the operation (`start|steer|queue`),
the `clientUserMessageId` (UUID), an `attempts` counter, and — once assembled — the
payload (text, element spans, local paths, transcript). States: `assembling`
(row exists, downloads or transcription in progress) → `pending` (payload
complete, not yet called) → `in_flight` (set, with `attempts += 1`, in the
transaction just before the call) → `sent | uncertain | failed`.

- An `assembling` row found at recovery resumes assembly from its journal rows.
- A `pending` row found at recovery was never called: send it.
- An `in_flight` row found at recovery, or a `ConnectionLost` during the call, becomes
  `uncertain`.
- Resolving `uncertain` after `thread/resume`: for `start`/`steer`, read
  `thread/turns/list` and look for a `userMessage` whose `clientId` equals our id →
  `sent` with `turn_id`; for `queue`, read `thread/queue/list` for a `QueuedSubmission` with
  our `clientUserMessageId` → `sent`, and also check `thread/turns/list` in case the queue
  already started it.
- Default (`turns.retry_uncertain = false`): no automatic retry; the row stays
  `uncertain` and the user is told "I can't tell whether this reached Codex; resend
  if needed".
- `turns.retry_uncertain = true` is unavailable on Codex 0.164.0 and is rejected
  at configuration load: live probes show `turn/start` and `turn/steer` respond
  before the user message is recorded, so absence from history is not conclusive.
  The option remains in the schema for a future daemon version verified to record
  before responding; no uncertain input is retried on this version.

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
facility used by this client; neither is implemented. §15.13 re-checks per Codex release.
The 2026-11-08 check of Codex 0.164.0 generated requests, installed CLI/binary,
and official App Server documentation established no supported standalone
transcription RPC. Audio inputs, realtime transcript notifications, and internal
transcription-model strings do not establish that contract. OpenAI's separate
Audio and Realtime transcription APIs do not change this daemon finding; retain
the HTTP path in §8.1. See the §15.13 evidence and links in protocol-notes.md.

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
Classification uses `phase` (§3.11): `final_answer` → final; `commentary` →
commentary; `partial_answer` and `null` → undetermined. A turn runs in _phase mode_
when any completed agent message carries a non-null phase. A null phase at
`item/started` never decides the mode; fallback is determined from completed
items. When a progress item is finalized, remove it from the headline and restore
the last non-answer headline (reasoning/commentary/action, or "Done"). A collapsed
progress message never contains final-answer text.
Only final answers get their own Telegram message(s), produced by one idempotent
`finalizeItem(turn, item)` function that renders, chunks, registers files and
native images (§9.6–9.7), records `rendered_items` / `output_media`, and sets
`rendered_items.finalized_at` only after its last send or edit has been applied.
It runs:

- in phase mode, at `item/completed` of a `final_answer` item;
- at `turn/completed` with status `completed`, when no item of the turn has been
  finalized: on the last agent message of the turn whose phase is not explicitly
  `commentary` (this is the whole rule in fallback mode, and the safety net in
  phase mode for a final answer that arrived with `null` or `partial_answer`).
  _Verify (§15.7):_ whether an answer can be split across several trailing
  `partial_answer` items; if so, the trailing run of undetermined items is
  concatenated and finalized as one.

Interrupted or failed turns promote nothing: the last commentary stays in the
collapsed progress message and §9.5 posts the status line. Undetermined and
commentary items are shown as the latest line of the turn's progress message
(§9.4) while the turn runs, are never scanned for paths, and are not shown at
all when `progress = "off"`.

9.3 Streaming. If `item/started` already identifies a final-answer item, it creates a
placeholder and a `rendered_items` row; deltas are flushed by `editMessageText` on an
interval derived from the edit bucket: `60 s × live_editable_messages /
edits_per_minute`, floor `telegram.stream_edit_interval_ms` (default 1500), where live
editable messages include progress messages of running turns. On live 0.164.0
phase is normally unknown until completion: deltas update progress and a completed
final is delivered once while its provisional progress text is removed. In fallback mode
the final answer is not streamed: deltas update the progress message and the
answer is posted whole at promotion. Before each edit, open Markdown constructs
are closed so the HTML is valid. `finalizeItem` renders from the item alone and
edits the messages in `rendered_items`, adding continuations as needed, so a
renderer that missed every delta still produces the right result. Text over 4096
visible characters splits at paragraph or fence boundaries, falling back to a
hard split on a code point boundary outside tags and entities; each chunk is
independently valid HTML. If Telegram rejects the HTML, the chunk is sent as plain
text.

9.4 Progress. `telegram.progress = "off"` by default: the typing indicator is the
activity signal; final answers and interrupted/failed status lines remain enabled.
Opt-in `"compact"` sends one progress message per turn, lane 3, holding the latest commentary
or reasoning headline and the last 8 actions in an expandable blockquote; on
`turn/completed` deleted (`progress_keep = "delete"`, default) or collapsed to one line
(`"collapse"`). A failed progress deletion is logged and does not fail turn finalization.

9.5 Turn end and errors. Non-completed `turn/completed` statuses post one line.
Thread-scoped `error` notifications are posted with tokens redacted. `model/rerouted`
posts one line. Rate limits only via `/status`.

9.6 Local paths in output. Processed inside `finalizeItem` (§9.2), so once per final
item, with the result recorded in `output_media` so a restart does not resend.
Markdown links and bare absolute paths are considered when the path, after
`realpath`, is a regular file and passes these rules in order:

- exemptions, always allowed: the inbox and outbox of every topic row whose
  `thread_id` or `former_thread_id` is this thread, and Codex's generated-image
  directory (§3.12);
- deny list, which beats allowed roots: `$CODEX_HOME`, `~/.ssh`, `~/.gnupg`, the client's
  config file itself (not its parent directory), `state_dir`;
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
Registration: `stat` the file. If `size ≤ files.snapshot_max_bytes` (default 50 MB, the
upload limit): stream-hash the live file, look up `(thread_id, path, sha256:<hex>)`;
a hit reuses the row and slug without copying. Otherwise copy with
`fs.copyFile(src, dst, COPYFILE_FICLONE)` to `<state_dir>/topics/<topic_id>/outbox/<tmp>`,
hash the copy; if the copy's hash differs from the live hash the file changed
under us — copy once more and use the copy's hash; then rename the copy into
`outbox/<file_id>/<basename>` and insert the row with its slug in one transaction.
The stored `content_key` is always the hash of the bytes in the snapshot. Files
over the limit get `content_key = stat:<size>:<mtime_ns>`, `snapshot_path NULL`, and
`/get` answers "too large for Telegram". If classification, copying, hashing, or
registration fails, keep the reference as a code span and continue rendering the
other references and final answer.

Slug: `path.parse(basename)` → `name`, `ext`; lower-case, map `[^a-z0-9]` → `_`, collapse
`_` runs and trim leading/trailing `_`; `ext` is cut to 8 characters and trimmed
again; `name` with fewer than two alphanumerics
becomes `file`. Candidates are `<name>_<ext>`, then `<name>_<n>_<ext>` for `n = 1, 2, …`
(without `_<ext>` when there is none); for each candidate `name` is truncated to
`32 − len("/get_") − len(suffix)` using that candidate's actual suffix, then any
trailing `_` created by truncation is trimmed before joining the suffix; the first
candidate unique in the thread wins; if the budget for `name` drops below 2 the
slug is `file_<file_id>`. `report.pdf` → `report_pdf`; same path, new content →
`report_1_pdf`.

`/get_<slug>` (tapped) or `/get <slug>` (typed) sends the snapshot with `sendDocument`
as a reply to the command, with the original basename as the upload file name
and a caption carrying the full original path as a code span, the snapshot size
and the time it was captured (for example `/home/u/proj/out/report.pdf` · 1.2 MB ·
captured 14:02, using local HH:MM and human-readable size), so the user can see
which file and which version arrived even
though the command itself is a slug. Bytes other than the snapshot are never
sent through an old command; a missing snapshot answers "unavailable" and still
names the full path. The registry is per thread, which is per
topic, which is what "the chat" means in a forum; when a thread gets a new topic
after an orphaning (§6.3) its registry carries over.

The command form deviates from the requested `/get file-name.txt`: a tappable command
entity cannot contain spaces, dots or hyphens, and tapping `/get` in
`/get file-name.txt` would send only `/get`. See D6.

9.8 Sends and recovery of unfinished output. Every Bot API call that creates
something (`sendMessage`, `sendDocument`, `sendPhoto`, `forwardMessages`,
`createForumTopic`) is a `sends` row owned by the unit that can regenerate it:
`owner_kind ∈ {final_item, output_media, topic_create, topic_forward, notice,
transcript, progress, request, get_reply}` with `owner_id` and a `seq` for owners
that send several messages; `UNIQUE(owner_kind, owner_id, seq)` means a logical
send can never get a second row. Owners whose data lives in another table
(`final_item` → `rendered_items`, `output_media`, `topic_*` → `topics`, `request` →
`server_requests`) regenerate from it; the small owners (`notice`, `transcript`,
`get_reply`, `progress`) store their text and target in `sends.payload` so a restart
can replay them verbatim. The owner row references `sends.id` before the call is
made. States: `pending` (row created, call not made) → `in_flight` (`attempts += 1` in
the same transaction, just before the call) → `done` (result persisted on the
row) | `failed`. Edits (`editMessageText`) are idempotent and do not use `sends`.

Turn completion is recorded in one transaction: `turns.completed_at`, `status`, and
`finalize_pending=1` when the status is `completed` and nothing of the turn has been
finalized yet. `finalizeItem` clears `finalize_pending` in the transaction that
sets `rendered_items.finalized_at` (or immediately, if the turn produced no agent
message). Recovery (§5.4 step 4) therefore treats daemon completion of a turn
and delivery of its output as different facts:

- `sends` in `pending` or `in_flight`: re-run the **owner** with the same row;
  `in_flight` with `attempts ≥ 2` → `failed` instead, and the owner decides what
  remains (a final item posts nothing more; a topic creation stays in
  `creating_topic` for `/sync`). The `in_flight` retry is the one place a duplicate
  can arise.
- `output_media` not terminal → run or finish its delivery.
- `inputs` not terminal → §7.8.
- `turns` with `finalize_pending=1` (covers a crash after completion but before any
  output row existed, and a crash with the final edit still queued): after
  `thread/resume`, read `thread/turns/list` and `thread/items/list`, run `finalizeItem` for
  the final item (compare by item id and `last_text_hash`, edit or post as needed).
- `turns` without `completed_at`: after `thread/resume`, if the daemon reports the turn
  completed, record completion as above and finalize; if it is still running,
  attach to it — streaming continues into the existing `rendered_items`
  placeholder and `finalizeItem` waits for the normal triggers — nothing is
  finalized early.

Then release buffered live notifications for the thread.

Guarantee: at most one duplicate per `sends` row over any sequence of restarts; a
final answer is never dropped without a durable record. A `failed` send is
logged, listed by `/status` (topic) and `/sync` (General), and announced in the
topic on a best-effort basis (the announcement is itself a `notice` send and may
fail). Scenario 17 covers both sides of the send/commit window.

9.9 Approvals and questions. Optional `codex.approvals_reviewer` is passed as
`approvalsReviewer` on thread start and resume; unset preserves the daemon default.
This applies to every mapped thread, including app/CLI threads, for as long as
this client resumes them. Set `"user"` to route approval requests to the client instead of automatic review.
Each server request is stored in `server_requests`
with a local short id for callback data (`a:<local_id>:<n>`). Rendering and
responses are method-specific adapters over the generated types:
command approval buttons mirror `availableDecisions` exactly (Codex 0.164 may omit
`decline`); `cancel` is labeled "No, stop turn" and an execpolicy amendment is
"Approve, remember prefix". Command cards include the reason, HTML-escaped command,
and proposed allow-prefix rule when present. File approvals offer the decisions
their response type allows (approve once,
approve for session where the type permits, decline), permission approvals offer
the profile/scope choices from the request. `item/tool/requestUserInput` renders one
message per question following the generated question type: `options` as buttons
(numbered buttons for long labels), `options = null` or `isOther` → free text accepted
as a reply to that question message, `isSecret` → reply only, and the question
text ends with "reply to this message to answer" (a plain message is a steer and
would be journaled and sent to Codex as such). Secret replies never reach disk:
the poller checks each incoming update, before journaling it, against the
`secret_prompts` table — one row per secret question message ever posted, never
pruned, since the Telegram message stays replyable indefinitely — and journals a
redacted copy
(text replaced by a marker, `state = processed`). As secondary recognition for the send-result
crash window, also redact replies when `reply_to_message.from.id` is the bot's
own ID and the replied-to text contains the fixed marker “🔒 Secret question —
reply to this message to answer”. Unknown marked prompts are expired; text from
other senders never triggers this rule. For an open request the answer is
held in memory; for a stale or resolved one the reply is deleted and answered
with "this question has expired" without persisting its contents. The Telegram
reply is deleted after it is read and never echoed. A restart before all answers
are in makes the request stale and the question is asked again if the daemon
re-issues it. Non-secret answers are stored per question in `server_request_answers`; the
aggregate response is sent when every question is answered; a plain topic
message is always a steer. Callbacks and replies are checked against
`allowed_user_ids`. Resolution is atomic per question; later taps get "already
answered". `mcpServer/elicitation/request` is answered with the schema's
decline/cancel result; `item/tool/call`, `attestation/generate` and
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
is not on disk (secret replies are journaled redacted, §9.9). Processing is
serial **per topic**: journal rows are dispatched by `message_thread_id` (General is
its own key) to one worker each, so a 20 MB download or a transcription in one
topic never delays another, while within a topic a start always precedes the
steer that followed it; service updates and callbacks go through the same
per-topic worker so they stay ordered against messages. A row already linked
through `input_updates` resumes its input instead of being processed again; rows
end as `processed` or `skipped`. Pruning removes only `processed` and `skipped` rows
older than 7 days together with their `input_updates` rows (there is no SQL
foreign key); unfinished work is kept regardless of age. At startup (§5.4 step 2)
polling is paged until empty before anything is sent. Among the updates fetched
by that drain, service updates are applied as desired-state intents and content
updates dated before process start minus 5 s are marked `skipped` and counted per
topic; one notice per affected topic is posted after step 6 ("3 messages between
14:02 and 14:20 were not processed; resend what is still relevant"); if
`last_poll_at` is older than 24 hours the notice says the count is a lower bound.
Drained content dated after that point, and every row that was already in the
journal at startup, is processed in step 7.

## 10. Configuration

`~/.config/codex_telegram_client/config.toml` (`--config` overrides). Secrets come from
environment variables named in the file. Required: `telegram.token_env`,
`telegram.chat_id`, non-empty `telegram.allowed_user_ids`. Everything else defaults.

```toml
[telegram]
token_env = "CTC_TELEGRAM_TOKEN"
chat_id = -1001234567890
allowed_user_ids = [12345678]
progress = "off"                    # off (default) | compact (opt-in)
progress_keep = "delete"            # delete (default) | collapse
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
default_cwd = ""                    # default: $HOME
unsubscribe_idle_hours = 0          # 0 = keep subscriptions; see §5.5
# Applies to every mapped thread (including app/CLI) while this client resumes it.
# approvals_reviewer = "user"        # user | auto_review | guardian_subagent; unset = daemon default

[sync]
reconcile_interval_s = 60
full_scan_every_ticks = 10          # complete thread/list scans; see §6.6
read_batch = 20                     # thread/read calls per tick for existence checks
topic_probe_batch = 5               # no-op name edits per tick, min with read_batch; 0 disables
backfill = "none"                   # none | all | "7d"
include_sources = ["appServer", "cli", "vscode"]
include_cwd_prefixes = []           # empty = all
mirror_external_turns = true
archive_on_topic_deleted = true

[turns]
busy_policy = "steer"               # steer | queue
retry_uncertain = false             # auto re-send after a connection loss; see §7.8 and D8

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

| Command                      | Scope            | Effect                                                                                                                |
| ---------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/stop`                      | topic            | `turn/interrupt`                                                                                                      |
| `/status`                    | topic or General | thread id, model, effort, cwd, running state, rate limits, open requests, failed sends; in General also orphaned rows |
| `/model [name]`              | topic            | buttons from `model/list`, or set via `thread/settings/update` (_verify §15.11_)                                      |
| `/effort [level]`            | topic            | same for reasoning effort                                                                                             |
| `/archive`                   | topic            | `thread/archive`                                                                                                      |
| `/get_<slug>`, `/get <slug>` | topic            | deliver a registered file (§9.7)                                                                                      |
| `/sync`                      | General          | run the reconcile now; report changes and rows still creating                                                         |
| `/new [cwd]`                 | General          | per-user one-shot cwd for the next opener (§6.8); no argument clears                                                  |

## 12. Data model

SQLite at `<state_dir>/state.db`, WAL, numbered migrations. Subscription state
(§5.5) and secret answers (§9.9) are in memory only.

```
topics        id INTEGER PK, thread_id TEXT UNIQUE NULL, former_thread_id TEXT NULL,
              message_thread_id INTEGER UNIQUE NULL, create_state TEXT, cwd TEXT,
              name_source TEXT, user_name_reapplied INTEGER DEFAULT 0, last_probed_at INTEGER DEFAULT 0, tg_name TEXT, tg_closed INTEGER, codex_name TEXT, codex_archived INTEGER,
              desired_name TEXT NULL, desired_name_from TEXT NULL, desired_name_applied_at INTEGER NULL,
              desired_archived INTEGER NULL, desired_archived_from TEXT NULL, desired_archived_applied_at INTEGER NULL,
              opener_input_id INTEGER NULL, forwarded_message_ids TEXT NULL, opener_deleted INTEGER DEFAULT 0,
              orphaned INTEGER DEFAULT 0, orphan_cause TEXT NULL, orphaned_at INTEGER NULL,
              missing_ticks INTEGER DEFAULT 0, existence_check_pending INTEGER DEFAULT 0,
              existence_check_flagged_at INTEGER NULL, last_activity_at INTEGER NULL, created_at, updated_at
sync_state    key TEXT PK, value TEXT       -- discovery_cutoff, last_reconcile_at, last_full_scan_tick,
                                            -- last_update_id, last_poll_at
user_prefs    user_id INTEGER PK, pending_cwd TEXT NULL
updates       update_id INTEGER PK, json TEXT, received_at INTEGER, state TEXT   -- new | processed | skipped
inputs        id INTEGER PK, topic_id INTEGER, user_id INTEGER, operation TEXT, payload TEXT NULL (JSON turn input),
              client_user_message_id TEXT UNIQUE, state TEXT, attempts INTEGER DEFAULT 0, turn_id TEXT NULL,
              created_at, sent_at NULL
input_updates update_id INTEGER PK, input_id INTEGER, message_id INTEGER
sends         id INTEGER PK, owner_kind TEXT, owner_id TEXT, seq INTEGER, topic_id INTEGER NULL,
              payload TEXT NULL (JSON, small owners only), attempts INTEGER DEFAULT 0, state TEXT,
              result TEXT NULL (JSON: message ids / topic id), created_at, finished_at NULL,
              UNIQUE(owner_kind, owner_id, seq)
turns         turn_id TEXT PK, thread_id TEXT, started_by TEXT, mode TEXT (phase | fallback),
              progress_message_id INTEGER NULL, started_at, completed_at NULL, status TEXT NULL,
              finalize_pending INTEGER DEFAULT 0
rendered_items item_id TEXT PK, thread_id, turn_id, send_ids TEXT (JSON), message_ids TEXT (JSON),
              last_text_hash TEXT, revision INTEGER, finalized_at INTEGER NULL
output_media  id INTEGER PK, item_id TEXT, path TEXT, kind TEXT, send_id INTEGER NULL, message_id INTEGER NULL, state TEXT
files         file_id INTEGER PK, thread_id, path, content_key TEXT, size, slug, snapshot_path NULL,
              first_message_id, created_at, UNIQUE(thread_id, path, content_key), UNIQUE(thread_id, slug)
inbox_files   id INTEGER PK, topic_id, message_id, path, size, created_at
server_requests local_id INTEGER PK, thread_id, turn_id, rpc_id TEXT, method TEXT, params TEXT (JSON),
              message_ids TEXT (JSON), state TEXT, created_at, resolved_at NULL
secret_prompts message_id INTEGER PK, request_local_id INTEGER, created_at   -- never pruned (§9.9)
server_request_answers request_local_id INTEGER, question_id TEXT, answer TEXT, PRIMARY KEY(request_local_id, question_id)
```

## 13. Protocol bindings and upgrades

`npm run protocol:generate` runs `codex app-server generate-ts --out src/codex/generated`,
records the Codex version in `src/codex/generated/VERSION`, committed.
`npm run protocol:diff` regenerates into a temporary directory and prints the diff
when upgrading Codex on the host. No CI dependency on a Codex binary.

## 14. Behaviors carried over from the cc-connect fork

| cc-connect fork feature                           | Here                                                         |
| ------------------------------------------------- | ------------------------------------------------------------ |
| Native private topic openers (#1)                 | Not needed: General flow (§6.3)                              |
| Resume failure policy (#2)                        | `thread/resume` failure posts an error; no silent new thread |
| Downtime summaries (#3)                           | §9.11                                                        |
| Sessions across directories (#4)                  | `thread/list` without cwd filter                             |
| Voice via Realtime gateway (#9)                   | §8, HTTP endpoint                                            |
| Read receipts (#10)                               | §9.10                                                        |
| Topic/supergroup/archive sync (#7, #11, #15, #17) | §6.4, §6.6                                                   |
| Native skills from slash commands (#13)           | §7.6                                                         |
| Topic status icons (#12)                          | §6.5                                                         |
| Long button labels (#20)                          | §9.9                                                         |
| Persistent typing (#22)                           | §9.10                                                        |
| Busy-message steering and `/queue` (#21)          | `turns.busy_policy`                                          |
| Rich replies and collapsed progress (#23)         | §9.2–9.4                                                     |
| Shared Codex server (#25)                         | The only mode (§5)                                           |
| Preserve session on effort change (#26)           | `thread/settings/update`                                     |
| Captionless images (#27)                          | §7.2                                                         |
| Response files without agent-side commands (#28)  | §9.6–9.7                                                     |

## 15. Work breakdown

Dependency order. _Verify_ items record results in `docs/protocol-notes.md`; a
contradicted assumption updates this document before dependent code.

1. Scaffold: TypeScript strict, ESM, Node 24, `tsx`, `tsc`, `node:test`, Biome,
   `protocol:generate`.
2. `codex/` client with fake-server tests. _Verify:_ notification scope; `thread/resume`
   on a loaded thread; whether subscriptions pin threads; `initialize` response
   contents; `serverRequest/resolved` semantics.
3. `store/` (including the `updates` journal and `sends`), `config/`.
4. `telegram/`: one-chat bot, update filter, journal-backed poller, queue with
   lanes, buckets and revisions, forum wrappers, file transfer with size checks.
   Includes one manual soak test against a real test group recording the
   measured 429 thresholds for sends and edits, so the fake's budget model is
   calibrated rather than assumed.
5. `sync/`: intents, desired state, both directions, `mapThread`, partial and
   complete reconcile, orphaning and tombstones, icons. _Verify:_ `thread/start`
   without a turn in `thread/list`; daemon auto-naming and `thread/name/set`
   interaction; whether archive, unarchive and rename advance `recencyAt`; what
   `thread/list` returns when `modelProviders` and `sourceKinds` are omitted (the
   client passes them explicitly either way); whether bots receive their own
   `forum_topic_*` service messages.
6. `turns/` input: inputs/input_updates, assembly, text, images, albums, files,
   skills per cwd, steer/queue, uncertain-input resolution. _Verify:_ `clientId`
   echo; whether the `userMessage` item is recorded before the `turn/start`,
   `turn/steer` and `thread/queue/add` responses (gates `turns.retry_uncertain`);
   `turn/steer` and `clientUserMessageId`; `thread/queue/list` contents until a
   submission starts; app skill frame shape.
7. `render/` and output: phase and fallback modes, `finalizeItem` with
   `finalized_at`, streaming with revisions, chunking, HTML validity, progress, turn
   end, recovery (§9.8). _Verify:_ phases emitted by the default models, `null` and
   `partial_answer` mixing within a turn, whether an answer can span several
   `partial_answer` items, `partial_answer` presentation in the app.
8. `files/`: classification with exemptions, deny list and roots, registry,
   snapshots, `/get`, native images with `output_media`. _Verify:_ Codex's
   generated-image directory. Manual command-tap check on iOS, Android, desktop.
9. Approvals and questions: adapters per method, question types, per-question
   answers, stale handling. _Verify:_ re-issue on resume.
10. `voice/`.
11. Receipts, typing, downtime drain, General cleanup, `/new` per user, `/status` and
    `/sync` reporting of failed sends and orphaned rows. _Verify:_
    `thread/settings/update` outside a running turn; app rendering of `text_elements`
    spans (informational).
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
   labelled "app"; archive in the app → topic deleted with a tombstone; unarchive → fresh topic. Open an
   old mapped thread in the app and run a 30 s turn between reconcile ticks →
   the answer appears in the topic after the next tick's resume. Run three app
   turns on a loaded thread while the client is down → on restart only the latest
   answer is posted plus "2 earlier turns ran elsewhere and are not shown". With
   `backfill = "all"` and 200 historical threads → topics are created, no
   historical turn is posted.
4. Close/reopen a topic in Telegram → no state or daemon change; delete it →
   bounded liveness probe or failed send archives the thread. Codex archive deletes
   its mapped topic, and unarchive recreates it with registry continuity.
5. Stop the client; create two threads with the CLI; archive a mapped thread
   whose last activity is older than every other thread; start the client → two
   topics created and the old mapped one deleted by the startup complete scan;
   nothing deleted. A thread recorded under a different model provider is
   discovered too.
6. A mapped thread is absent from a complete scan → `thread/read` succeeds → nothing,
   flag cleared. Absent again and `thread/read` not-found → `missing_ticks = 1`, still
   open; on the next tick not-found again → topic deleted, row orphaned with
   cause "thread absent", no `thread/archive` sent. A tick with an injected paging
   failure changes nothing. With 50 absent threads and `read_batch = 20`, all 50 are
   read within three ticks.
7. Crash injected after `createForumTopic` returns and before its `sends` result is
   persisted → on restart at most one extra empty topic exists, `attempts = 2`; the
   opener is processed exactly once (persisted input), the original is deleted
   from General. A second injected crash at the same point → `failed`, row listed by
   `/sync`, no third topic. Crash after the topic row and `inputs` row are inserted
   but before downloads finish → on restart assembly resumes from the journal,
   one topic, the `/new` override still applied.
8. Rename a topic in Telegram while the daemon is down → after reconnect
   `thread/name/set` is issued and the reconcile does not revert the name. A rename
   pending while Codex archives the same thread → archive applied, rename remains
   pending until a real unarchive, then applies. If both are pending on a
   non-archived thread, rename applies before archive; neither intent is lost.
9. Voice note → italic transcript, then the turn runs on that text.
10. Photo without caption → one `localImage` input, no text item.
11. PDF with caption → text ends with the attached-file line and a byte-accurate
    `text_elements` span.
12. With `allowed_roots = ["/abs/out"]`: `[report.pdf](/abs/out/report.pdf)` →
    `report.pdf /get_report_pdf`; tapping it → document named `report.pdf` with the
    caption showing `/abs/out/report.pdf`; file rewritten in place with the same size and a
    restored mtime → new message gets `/get_report_1_pdf`, old command → old bytes;
    the same bytes at another path → a separate slug; a file with a 12-character
    extension gets a slug within 32 characters.
13. With cwd = `$HOME`: Codex mentions `/home/u/.codex/auth.json`, `~/.ssh/id_ed25519` and
    `$HOME/.env` → code spans, no registration, no snapshot; a file the user sent
    (in the topic inbox under `~/.local/state/...`) mentioned back → delivered.
14. `![chart](/abs/out/chart.png)` → photo once; restart after the send → not sent
    again. An image under Codex's generated-image directory → photo.
15. Command approval → keyboard from the response type; approve → turn continues;
    second tap → "already answered". A two-question `requestUserInput` → response
    sent only after both answers; an `isSecret` question → the reply is deleted and
    the answer is not in the database.
16. Write while a turn runs → `turn/steer`; write just after it ended (steer rejected)
    → `turn/start`; `/stop` interrupts.
17. Kill the client mid-stream → on restart the final answer is present exactly
    once by editing the placeholder. Kill between `sendMessage` and persisting its
    result → at most one duplicate. Kill after `turn/completed` with the final answer
    still `pending` in `sends` → delivered on restart. Kill after `turn/completed` with
    the placeholder's final edit still queued → the edit is applied on restart.
    Kill after `completed_at` is persisted and before any `rendered_items` or `sends` row
    exists (fallback-mode answer) → `finalize_pending` drives finalization on restart.
    Restart while the daemon still reports the turn running → nothing finalized,
    streaming reattaches to the placeholder. A send failing twice → `failed`,
    visible in `/status`, nothing silently dropped.
18. Daemon restarts → reconnect, `in_flight` inputs resolved against
    `thread/turns/list` (and `thread/queue/list` for queued ones), no duplicate turn.
    With `retry_uncertain = false` (default) and no match → "resend if needed"
    notice, no retry. With `retry_uncertain = true` → configuration is rejected with the verified
    response-before-history reason; neither a start nor a steer is retried.
19. Five topics streaming with 30 commentary items each → final answers arrive
    within the fake's budget, no 429; commentary shows in progress messages only.
    A fallback-mode turn (null phases) → answer posted at `turn/completed`, not
    streamed; a phase-mode turn whose last message has `phase: null` → that message
    is finalized at `turn/completed`; an interrupted turn → no answer promoted.
20. Non-allowed user message, other-chat message, non-allowed callback, edited
    message → ignored.
21. `/new /srv/proj` by user A, then an opener by user B → B's thread uses the default
    cwd; A's next opener uses `/srv/proj` and clears the override; a topic A creates
    manually afterwards uses the default cwd.
22. Kill the client during a media group's 1 s collection → on restart both parts
    are processed as one input from the journal (their `date` is before process
    start, and they are not skipped because they were already journaled); a
    message that arrives during the downtime is skipped and counted.
23. Delete a topic in Telegram → next send orphans the row and archives the thread;
    the resulting `thread/archived` creates nothing; a crash between orphaning and the
    `thread/archive` response → the intent is re-issued against `former_thread_id` on
    restart. Unarchive in the app → a fresh topic is created with the "recreated"
    line, and an old `/get` command in it delivers the file; a file from the former
    topic's inbox mentioned by Codex → delivered. With
    `archive_on_topic_deleted = false` and no activity after the deletion → the next
    complete scan recreates nothing, including when
    `discovery_cutoff < recencyAt < orphaned_at`; a new turn on the thread → recreated.
24. A secret `requestUserInput` answered by reply → the journal row is redacted, the
    reply is deleted, the answer is not in any table. Restart the client, then
    reply to the now-stale secret question → journal row redacted, reply deleted,
    "expired" answer, nothing persisted; the same after the request row has been
    pruned. Also crash after sending a marked secret prompt but before persisting
    its message ID: a reply is redacted and deleted as expired using the bot ID
    and marker; a marker on another sender's message does not trigger redaction.
25. Narrow `include_sources` to `["appServer"]` after a CLI thread was mapped → its
    archive state is still reconciled and `thread/read` is not called for it every
    tick.
26. A 20 MB document in topic A and a text message in topic B at the same time →
    B's turn starts before A's download finishes; two messages in topic A → the
    second is sent as a steer only after the first's `turn/start` returned.

## 17. Open decisions

- D1 General openers are forwarded into the new topic and deleted from General.
- D2 cwd for Telegram-created topics: `codex.default_cwd` (default `$HOME`) with the
  per-user `/new <cwd>` override. No project picker.
- D3 Archive maps to Telegram topic deletion; unarchive creates a fresh topic.
- D4 External turns quoted with the source label only.
- D5 Voice through OpenCodex HTTP transcription; Codex-native paths deferred.
- D6 `/get_<slug>` command entities instead of `/get file-name.txt` (tappable commands
  cannot carry spaces, dots or hyphens); suffixing follows the requested
  `file-name-1.txt` shape. Confirmed by the user; the inline-button alternative is
  dropped.
- D7 Archived threads never seen by the group are not backfilled.
- D8 Automatic re-send of an uncertain input is disabled. `retry_uncertain=true`
  is rejected on 0.164.0 because successful start/steer responses precede history
  persistence. Re-enabling the option requires verifying a newer daemon records
  the input before responding; correlation alone does not provide idempotency.

## Live-trial corrections (2026-11-08)

Reconcile probes up to `min(sync.read_batch, sync.topic_probe_batch)` live topics
oldest-probed first using `editForumTopic` with the same name. `topic_probe_batch`
defaults to 5; zero disables proactive probes. Persist `topics.last_probed_at`.
Success / `TOPIC_NOT_MODIFIED` means alive; `TOPIC_ID_INVALID` or "message thread
not found" means deleted and triggers the usual archive intent. These calls use
the shared edit bucket (default 60/minute): a 60-second tick adds at most five
edits by default, reducing capacity available to streaming/topic mutations.

Create a "Working…" progress message at turn start for Telegram and mirrored
external turns; retryable errors replace its headline with "retrying: …" rather
than creating a message. Transient daemon "paginated_threads/list_turns is not
supported yet" errors are deferred for five minutes per thread/global scope,
logged once per episode and reset on reconnect; never resume an archived thread
or one with `desired_archived=true`. Doctor warns about allowed roots/default cwd
inside denied roots. Use `sync.include_cwd_prefixes` to scope a group.
