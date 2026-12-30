// Versioned SQLite schema migrations for local user data (`PRAGMA user_version`).

import type { SqlDatabase } from "./types";

export const APP_SCHEMA_VERSION = 1;

export class SchemaVersionTooNewError extends Error {
  readonly currentVersion: number;
  readonly supportedVersion: number;

  constructor(currentVersion: number, supportedVersion = APP_SCHEMA_VERSION) {
    super(
      `Local database schema version ${currentVersion} is newer than supported version ${supportedVersion}.`,
    );
    this.name = "SchemaVersionTooNewError";
    this.currentVersion = currentVersion;
    this.supportedVersion = supportedVersion;
  }
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS producer_profiles (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  form_of_address TEXT,
  gender TEXT,
  timezone TEXT,
  birthday_month INTEGER,
  birthday_day INTEGER,
  city_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  title TEXT,
  ended INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_char_created
  ON conversations(character_id, created_at);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'character')),
  text TEXT,
  ja TEXT,
  zh TEXT,
  segments_json TEXT NOT NULL DEFAULT '[]',
  raw_content TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv_id
  ON messages(conversation_id, id);

CREATE TABLE IF NOT EXISTS conversation_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_conv_id
  ON conversation_events(conversation_id, created_at, id);

CREATE TABLE IF NOT EXISTS local_activity (
  day TEXT PRIMARY KEY,
  turns INTEGER NOT NULL DEFAULT 0,
  characters_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS local_usage_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT,
  character_id TEXT,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  purpose TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`;

export function migrateUserDatabase(db: SqlDatabase): void {
  const row = db.get<{ user_version: number }>("PRAGMA user_version");
  const currentVersion = Number(row?.user_version ?? 0);

  if (currentVersion > APP_SCHEMA_VERSION) {
    throw new SchemaVersionTooNewError(currentVersion, APP_SCHEMA_VERSION);
  }

  if (currentVersion < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1_SQL);
      db.exec(`PRAGMA user_version = ${APP_SCHEMA_VERSION};`);
    });
  }
}
