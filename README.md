# codex_telegram_client

A Telegram client for Codex. One process serves one Codex installation (one Linux
account and its `codex app-server daemon`) and one Telegram supergroup with Topics:
every Codex thread is a topic, every topic is a thread, and typing in a topic is
the same as typing in the Codex app's input field.

Status: specification stage. See [docs/technical-task.md](docs/technical-task.md)
for the technical task and [docs/protocol-notes.md](docs/protocol-notes.md) for the
verified daemon protocol facts the design relies on.

