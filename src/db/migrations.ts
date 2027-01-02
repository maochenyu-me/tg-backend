import type { Db } from './database.js';

export const SCHEMA_VERSION = 2;

const MIGRATION_1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE channels (
  id TEXT PRIMARY KEY,
  telegram_chat_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  username TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  telegram_message_id TEXT NOT NULL,
  published_at TEXT NOT NULL,
  current_revision_number INTEGER NOT NULL,
  media_group_id TEXT,
  tombstoned_at TEXT,
  tombstone_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (channel_id, telegram_message_id)
);

CREATE INDEX messages_channel_published_idx
  ON messages (channel_id, published_at DESC, id DESC);
CREATE INDEX messages_published_idx
  ON messages (published_at DESC, id DESC);

CREATE TABLE message_revisions (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL,
  content_kind TEXT NOT NULL CHECK (content_kind IN ('text', 'caption', 'none')),
  text TEXT,
  entities_json TEXT NOT NULL,
  html TEXT,
  renderer_version INTEGER NOT NULL DEFAULT 1,
  author_signature TEXT,
  edited_at TEXT,
  media_group_id TEXT,
  source_update_id TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (message_id, revision_number)
);

CREATE TABLE message_media (
  id TEXT PRIMARY KEY,
  revision_id TEXT NOT NULL REFERENCES message_revisions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL,
  telegram_file_id TEXT,
  telegram_file_unique_id TEXT,
  mime_type TEXT,
  file_size TEXT,
  width INTEGER,
  height INTEGER,
  duration INTEGER,
  file_name TEXT,
  cache_status TEXT NOT NULL DEFAULT 'unavailable'
    CHECK (cache_status IN ('unavailable', 'pending', 'ready')),
  storage_key TEXT,
  content_type TEXT,
  sha256 TEXT,
  byte_length INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX message_media_revision_idx ON message_media (revision_id, position);
CREATE INDEX message_media_pending_idx ON message_media (cache_status)
  WHERE cache_status = 'pending';

CREATE VIRTUAL TABLE message_revisions_fts USING fts5(text, tokenize = 'trigram');

CREATE TABLE telegram_updates (
  update_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'blocked', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT,
  received_at TEXT NOT NULL
);

CREATE INDEX telegram_updates_status_idx ON telegram_updates (status, update_id);
`;

const MIGRATION_2 = `
ALTER TABLE channels ADD COLUMN linked_chat_id TEXT;

CREATE TABLE message_reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('emoji', 'custom_emoji', 'paid')),
  emoji TEXT,
  custom_emoji_id TEXT,
  total_count INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (message_id, position)
);

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  telegram_chat_id TEXT NOT NULL,
  telegram_message_id TEXT NOT NULL,
  reply_to_comment_id TEXT REFERENCES comments(id) ON DELETE SET NULL,
  author_user_id TEXT,
  author_name TEXT NOT NULL,
  author_username TEXT,
  text TEXT NOT NULL,
  entities_json TEXT NOT NULL DEFAULT '[]',
  published_at TEXT NOT NULL,
  edited_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (telegram_chat_id, telegram_message_id)
);

CREATE INDEX comments_message_published_idx ON comments (message_id, published_at ASC, id ASC);
`;

/** Index i holds the SQL that upgrades schema version i to i + 1. */
export const MIGRATIONS: readonly string[] = [MIGRATION_1, MIGRATION_2];

export interface MigrationResult {
  from: number;
  to: number;
}

export function migrate(db: Db): MigrationResult {
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${current} is newer than this build supports (${SCHEMA_VERSION})`,
    );
  }
  if (current === SCHEMA_VERSION) {
    return { from: current, to: current };
  }

  db.transaction(() => {
    for (let version = current; version < SCHEMA_VERSION; version += 1) {
      const sql = MIGRATIONS[version];
      if (sql === undefined) {
        throw new Error(`Missing migration from schema version ${version}`);
      }
      db.exec(sql);
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  })();

  return { from: current, to: SCHEMA_VERSION };
}
