PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  thread_id INTEGER UNIQUE,
  title TEXT,
  closed INTEGER NOT NULL DEFAULT 0,
  verified_until INTEGER,
  trusted INTEGER NOT NULL DEFAULT 0,
  banned INTEGER NOT NULL DEFAULT 0,
  needs_verify_until INTEGER,
  verify_cooldown_until INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_users_thread_id
  ON users(thread_id);

CREATE INDEX IF NOT EXISTS idx_users_verify_cooldown_until
  ON users(verify_cooldown_until);

CREATE INDEX IF NOT EXISTS idx_users_needs_verify_until
  ON users(needs_verify_until);

CREATE TABLE IF NOT EXISTS verification_challenges (
  verify_id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  answer_index INTEGER NOT NULL,
  options_json TEXT NOT NULL,
  pending_ids_json TEXT NOT NULL DEFAULT '[]',
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  pending_overflow_warned INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_verification_challenges_user_id
  ON verification_challenges(user_id);

CREATE INDEX IF NOT EXISTS idx_verification_challenges_expires_at
  ON verification_challenges(expires_at);

CREATE TABLE IF NOT EXISTS message_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL CHECK (direction IN ('p2t', 't2p')),
  user_id INTEGER NOT NULL,
  private_message_id INTEGER NOT NULL,
  supergroup_id TEXT NOT NULL,
  thread_id INTEGER NOT NULL,
  topic_message_id INTEGER NOT NULL,
  is_text INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_private
  ON message_mappings(user_id, private_message_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_topic
  ON message_mappings(thread_id, topic_message_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_chat
  ON message_mappings(supergroup_id, topic_message_id);

CREATE INDEX IF NOT EXISTS idx_msg_expires_at
  ON message_mappings(expires_at);

CREATE TABLE IF NOT EXISTS reaction_states (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  update_order INTEGER NOT NULL,
  reaction_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_reaction_states_expires_at
  ON reaction_states(expires_at);

CREATE TABLE IF NOT EXISTS reaction_suppressions (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_reaction_suppressions_expires_at
  ON reaction_suppressions(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  scope TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  count INTEGER NOT NULL,
  window_expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (scope, user_id)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window_expires_at
  ON rate_limits(window_expires_at);

CREATE TABLE IF NOT EXISTS pending_forwards (
  user_id INTEGER NOT NULL,
  private_message_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, private_message_id)
);

CREATE INDEX IF NOT EXISTS idx_pending_forwards_expires_at
  ON pending_forwards(expires_at);

CREATE TABLE IF NOT EXISTS media_groups (
  key TEXT PRIMARY KEY,
  direction TEXT NOT NULL CHECK (direction IN ('p2t', 't2p')),
  target_chat TEXT NOT NULL,
  thread_id INTEGER,
  items_json TEXT NOT NULL,
  last_ts INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_media_groups_expires_at
  ON media_groups(expires_at);

CREATE TABLE IF NOT EXISTS runtime_locks (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

CREATE INDEX IF NOT EXISTS idx_runtime_locks_expires_at
  ON runtime_locks(expires_at);

