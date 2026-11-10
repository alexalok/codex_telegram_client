export const migrations = [
  String.raw`
CREATE TABLE topics (
  id INTEGER PRIMARY KEY,
  thread_id TEXT UNIQUE,
  former_thread_id TEXT,
  message_thread_id INTEGER UNIQUE,
  create_state TEXT NOT NULL,
  cwd TEXT NOT NULL,
  name_source TEXT NOT NULL,
  tg_name TEXT NOT NULL,
  tg_closed INTEGER DEFAULT 0,
  codex_name TEXT,
  codex_archived INTEGER DEFAULT 0,
  desired_name TEXT,
  desired_name_from TEXT,
  desired_name_applied_at INTEGER,
  desired_archived INTEGER,
  desired_archived_from TEXT,
  desired_archived_applied_at INTEGER,
  opener_input_id INTEGER,
  forwarded_message_ids TEXT,
  opener_deleted INTEGER DEFAULT 0,
  orphaned INTEGER DEFAULT 0,
  orphan_cause TEXT,
  orphaned_at INTEGER,
  missing_ticks INTEGER DEFAULT 0,
  existence_check_pending INTEGER DEFAULT 0,
  existence_check_flagged_at INTEGER,
  last_activity_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL);
CREATE INDEX former_thread ON topics(former_thread_id);
CREATE TABLE sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL);
CREATE TABLE user_prefs (
  user_id INTEGER PRIMARY KEY,
  pending_cwd TEXT);
CREATE TABLE updates (
  update_id INTEGER PRIMARY KEY,
  json TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  state TEXT NOT NULL);
CREATE TABLE inputs (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  operation TEXT DEFAULT 'start',
  payload TEXT,
  client_user_message_id TEXT UNIQUE NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER DEFAULT 0,
  turn_id TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER);
CREATE TABLE input_updates (
  update_id INTEGER PRIMARY KEY,
  input_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL);
CREATE TABLE sends (
  id INTEGER PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  topic_id INTEGER,
  payload TEXT,
  attempts INTEGER DEFAULT 0,
  state TEXT NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE(owner_kind, owner_id, seq));
CREATE TABLE turns (
  turn_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  started_by TEXT NOT NULL,
  mode TEXT,
  progress_message_id INTEGER,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  status TEXT,
  finalize_pending INTEGER DEFAULT 0);
CREATE TABLE rendered_items (
  item_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  send_ids TEXT DEFAULT '[]',
  message_ids TEXT DEFAULT '[]',
  last_text_hash TEXT DEFAULT '',
  revision INTEGER DEFAULT 0,
  finalized_at INTEGER);
CREATE TABLE output_media (
  id INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  send_id INTEGER,
  message_id INTEGER,
  state TEXT NOT NULL,
  UNIQUE(item_id, path));
CREATE TABLE files (
  file_id INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  slug TEXT NOT NULL,
  snapshot_path TEXT,
  first_message_id INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(thread_id, path, content_key),
  UNIQUE(thread_id, slug));
CREATE TABLE inbox_files (
  id INTEGER PRIMARY KEY,
  topic_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL);
CREATE TABLE server_requests (
  local_id INTEGER PRIMARY KEY,
  thread_id TEXT,
  turn_id TEXT,
  rpc_id TEXT NOT NULL,
  method TEXT NOT NULL,
  params TEXT NOT NULL,
  message_ids TEXT DEFAULT '[]',
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER);
CREATE TABLE secret_prompts (
  message_id INTEGER PRIMARY KEY,
  request_local_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL);
CREATE TABLE server_request_answers (
  request_local_id INTEGER NOT NULL,
  question_id TEXT NOT NULL,
  answer TEXT NOT NULL,
  PRIMARY KEY(request_local_id, question_id));
`,
  "ALTER TABLE topics ADD COLUMN user_name_reapplied INTEGER NOT NULL DEFAULT 0;",
  "CREATE INDEX input_updates_input ON input_updates(input_id); CREATE INDEX inputs_state ON inputs(state); CREATE INDEX sends_state ON sends(state);",
  "ALTER TABLE topics ADD COLUMN last_probed_at INTEGER NOT NULL DEFAULT 0;",
  `ALTER TABLE turns DROP COLUMN progress_message_id;
UPDATE sends SET state='failed', payload=NULL WHERE owner_kind='progress' AND state IN ('pending','in_flight');`,
];
