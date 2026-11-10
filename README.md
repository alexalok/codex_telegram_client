# codex_telegram_client

Set `sync.include_cwd_prefixes` to the project directories this group should see.
An empty list includes unrelated matching threads from the entire account; use
an explicit prefix for trials and private project groups.

`ctc` connects one Linux account's Codex app-server daemon to one Telegram
supergroup with Topics. A topic maps to a Codex thread: messages start or steer
turns, answers stream back, and thread names and archive state synchronize with
the app. The client uses the account's existing Codex models and authentication.

Implementation targets Codex CLI **0.164.0**. See the
[technical specification](docs/technical-task.md) and
[protocol evidence and outstanding checks](docs/protocol-notes.md).

## Install locally

Use Node.js **24 or later**, npm, and an authenticated Codex CLI under the same
Linux account as the daemon. Node's built-in SQLite is required. From this checkout:

```sh
node --version
codex --version
npm ci
npm run build
npm test
npm run lint
chmod +x dist/cli.js
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/dist/cli.js" "$HOME/.local/bin/ctc"
export PATH="$HOME/.local/bin:$PATH"
ctc --help
```

`npm install` also installs dependencies; `npm ci` uses the committed lockfile.
Keep the checkout, `node_modules`, and generated protocol version file in place:
the local executable points into it. If `ctc` already exists, inspect its target
before replacing it. For development, use `npm run dev -- --help`.

Start the account daemon if necessary:

```sh
codex app-server daemon start
```

The client uses WebSocket framing over
`$CODEX_HOME/app-server-control/app-server-control.sock`; `CODEX_HOME` defaults to
`~/.codex`. It does not launch a separate daemon per topic. Ensure `codex` is on
PATH so the client can restart the account daemon after a disconnect.

## Configure the bot and group

Create a dedicated bot with BotFather, add it to a supergroup with Topics enabled,
and make it an administrator with **Manage Topics** and **Delete Messages**.
Ensure it receives ordinary group messages. Supply the group's negative numeric
chat ID and the numeric IDs of the people allowed to use it. Anonymous admin
messages have no usable sender identity and are ignored. Use only one polling
client for this bot token; stop any webhook or other `getUpdates` consumer.

```sh
umask 077
mkdir -p "$HOME/.config/codex_telegram_client"
cp config.example.toml "$HOME/.config/codex_telegram_client/config.toml"
```

Edit the copied file. A minimal configuration, with voice disabled until an
endpoint is available, is:

```toml
[telegram]
token_env = "CTC_TELEGRAM_TOKEN"
chat_id = -1001234567890
allowed_user_ids = [12345678]

[codex]
default_cwd = "~/projects"

[voice]
enabled = false
```

Choose an existing working directory. Store the token in the named environment
variable, not in TOML. Create `~/.config/codex_telegram_client/environment` with:

```sh
CTC_TELEGRAM_TOKEN=replace_with_your_bot_token
PATH=/home/your-user/.local/bin:/usr/local/bin:/usr/bin:/bin
```

Replace the username and include the **absolute directories containing Node 24
and Codex**. systemd does not expand `$HOME` or `$PATH` inside EnvironmentFile
values and does not load shell startup files. For an nvm installation, include
its versioned `bin` directory explicitly. Keep this file and the configuration
private:

```sh
chmod 700 "$HOME/.config/codex_telegram_client"
chmod 600 "$HOME/.config/codex_telegram_client/config.toml" \
  "$HOME/.config/codex_telegram_client/environment"
set -a
. "$HOME/.config/codex_telegram_client/environment"
set +a
ctc doctor
ctc link
ctc
```

`doctor` checks the daemon, webhook state, group type, bot permissions, allowed
users' group membership, configured icons, and voice endpoint when enabled. A
configured webhook blocks polling: remove it manually using Telegram's
`deleteWebhook` method with `drop_pending_updates=false`, then rerun doctor.
Doctor never changes the webhook. `link` runs the same checks and records
the group in the local database; it sends no chat message. `ctc` (or `ctc run`)
starts polling. All three accept `--config /absolute/path/config.toml`; the
default is `~/.config/codex_telegram_client/config.toml`. Relative config paths
inside TOML resolve against its directory; `~` and `$HOME` are supported.
Unknown keys and invalid values are rejected. Use separate state directories
for different groups; an already linked state database rejects another chat ID.

Voice is enabled by default in the full example. To use it, configure an
OpenAI-compatible `POST /audio/transcriptions` endpoint. The default base URL is
`http://127.0.0.1:10101/v1`, model `gpt-4o-transcribe`; the optional bearer key
comes from `CTC_VOICE_API_KEY`. The client does not install that gateway. Doctor
uploads a one-second silent WAV, which may incur provider usage. Successful
voice transcripts appear as italic replies before being sent to Codex as text.
Codex audio inputs and realtime sessions are not used for transcription; see §8.3.

## Run as a user service

Stop the foreground client before starting the service. After editing the
EnvironmentFile above:

```sh
mkdir -p "$HOME/.config/systemd/user"
cp deploy/codex_telegram_client.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now codex_telegram_client.service
systemctl --user status codex_telegram_client.service
journalctl --user -u codex_telegram_client.service -f
```

The template runs `%h/.local/bin/ctc`, loads the EnvironmentFile, restarts on
failure, and uses `UMask=0077`. For a custom config, add `--config /absolute/path`
to `ExecStart` in a user-unit override. If the service must survive logout, enable
user lingering according to the host's administration policy. Use
`systemctl --user stop codex_telegram_client.service` before manual diagnostics
that might compete with a running client or before backing up state.

## Use it

- Write in General to create a new topic and thread. The opener is forwarded to
  the topic and removed from General. `/new /absolute/cwd` selects the directory
  for your next General opener; `/new` resets it to the default.
- Create and name a Telegram topic, then write its first message to create the
  corresponding Codex thread. Later messages steer an active turn by default;
  `[turns] busy_policy = "queue"` queues them instead.
- In a mapped topic, `/stop` interrupts, `/archive` archives, `/status` reports
  state, and `/model` or `/effort` offers settings choices. Explicit values are
  accepted, for example `/effort high`.
- `/sync` in General forces reconciliation and reports failed sends and orphaned
  mappings. `/status` also reports operational state. Native skill commands are
  discovered from Codex; ordinary unknown slash text remains model input.
- File references expose `/get_slug` commands; `/get slug` is also accepted.
  Registered files are immutable snapshots, so an old command retrieves the
  bytes originally advertised. Approval buttons and multi-question prompts can
  be answered in Telegram or the Codex app.

## Defaults and operational limits

The [example configuration](config.example.toml) lists every option. Defaults
include no progress messages, reactions and typing as the activity signal,
a 1.5-second minimum streaming edit interval, and separate per-minute budgets
of 18 sends, 60 edits, and 60 presence operations for the whole group.
The actual edit interval increases with concurrent editable messages. A Telegram 429 pauses
the shared queue for `retry_after`; these budgets are configurable assumptions,
not measured guarantees about Telegram's limits.

`codex.approvals_reviewer` is optional. Unset keeps the daemon's reviewer:
auto-review handles some requests itself and forwards delegated requests to
Telegram as cards. Set `approvals_reviewer = "user"` in `[codex]` to send every
approval to Telegram. This applies to all mapped threads the client resumes,
including app and CLI threads.

Only one client may poll a bot token. A `getUpdates` conflict (HTTP 409) logs
"Telegram polling conflict: <Telegram description>; stopping", shuts down cleanly
and exits with code 3. The systemd unit uses `RestartPreventExitStatus=3` to prevent
restart loops. Stop the other poller or clear the webhook described in the error
before restarting. Transport and server errors continue retrying with backoff.

Reconciliation runs every 60 seconds, with a complete scan every 10 ticks and 20
existence reads per tick. Default discovery includes `appServer`, `cli`, and
`vscode` sources across working directories. `backfill = "none"` avoids creating
topics for old history; `"all"` or a duration such as `"7d"` includes older
threads without replaying historical answers. External turns are mirrored by
default; after downtime, only the latest missed external turn is shown with a
count of skipped turns. Mapped idle threads stay subscribed by default
(`unsubscribe_idle_hours = 0`); long-term daemon pinning behavior is unverified.

Inbound files are limited to 20 MB by the Bot API download path; outbound uploads
to 50 MB. The transcription endpoint path has a 25,000,000-byte audio cap;
Telegram's 20 MB download limit still applies before transcription. The default snapshot cap is
52,428,800 bytes. Images use photos when possible and otherwise documents.
Allowed file roots are the thread working directory, `/tmp`, and configured
`files.allowed_roots`; credential/configuration deny rules take precedence.
Client-owned inbox/outbox files and Codex's generated-image directory have narrow
exceptions. Failed or oversized references remain visible as text.

State lives in `~/.local/state/codex_telegram_client`: `state.db` and its SQLite
WAL files, inbound attachments, and output snapshots. Protect and back up the
whole directory with the client stopped. The durable update journal, input IDs,
send intents, and pending finalizations support crash recovery. A crash after
Telegram accepts a send but before its result is saved can produce at most one
duplicate for that send intent; inspect reported failed sends after exhaustion.
Terminal update/input journal entries are pruned after seven days; file snapshots
remain available for old download commands.

At startup, stale Telegram message content is skipped and summarized rather than
sent to Codex unexpectedly; previously journaled unfinished work is recovered.
Telegram retains undelivered updates for only 24 hours, so longer outages can
lose messages and the downtime count is a lower bound. Resend relevant skipped
content. Service-message state changes are still reconciled. Treat this group
as access to the account's Codex session and files; only explicitly allowed users
may submit content. Marked secret answers are deleted and excluded from durable
answer storage; ordinary topic text is not a secret-entry channel.

## Verified compatibility and remaining checks

On Codex 0.164.0, `turn/start` and `turn/steer` can reply before their user message
is readable in history. Consequently `turns.retry_uncertain = true` is rejected:
an input with an uncertain outcome is reconciled, never blindly resubmitted.
The first daemon auto-name can overwrite a user's Telegram title; the client
reapplies that title once, then accepts subsequent daemon renames to avoid a
loop. Renaming an archived thread is deferred until it is unarchived because the
daemon rejects both resume and name changes while archived.

Real Telegram checks remain **pending live verification**: the multi-topic
rate-limit soak, bot-owned forum service-message echoes, and tapping generated
commands on iOS, Android, and desktop. Tests use a fake Bot API and fake daemon;
passing them does not establish these real-service properties. Mixed/trailing
undetermined answer phases use the specified fallback; their app presentation
has not been established by the live samples.

Run `npm run protocol:diff` when upgrading Codex. Review changes and repeat the
probes documented in [protocol-notes](docs/protocol-notes.md), then regenerate
with `npm run protocol:generate` and commit the bindings and VERSION together.
Runtime warns once if the installed CLI version differs from the generated
version. Development checks are `npm test`, `npm run build`, and `npm run lint`;
no live Telegram credentials are used by the test suite.

Archiving a Codex thread deletes its Telegram topic; unarchiving creates a fresh
topic while retaining its file registry. Closing/reopening a topic has no Codex
effect. Topic-deletion checks use at most `min(read_batch, topic_probe_batch)`
name edits per tick (`topic_probe_batch = 5` by default, `0` disables); these
consume the same edit budget as streaming.
