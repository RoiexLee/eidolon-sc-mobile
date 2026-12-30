// Versioned SQLite schema migrations for local user data (`PRAGMA user_version`).

import type { SqlDatabase } from "./types";

export const APP_SCHEMA_VERSION = 2;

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

const SCHEMA_V2_SQL = `
CREATE TABLE IF NOT EXISTS local_preferences (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS character_affinity (
  character_id TEXT PRIMARY KEY,
  score REAL NOT NULL DEFAULT 0,
  cooldown_until TEXT,
  gained_today REAL NOT NULL DEFAULT 0,
  gained_on TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gift_wallet (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  draws INTEGER NOT NULL DEFAULT 3,
  reset_cards INTEGER NOT NULL DEFAULT 0,
  last_daily_day TEXT,
  rewarded_at TEXT
);

CREATE TABLE IF NOT EXISTS gift_inventory (
  gift_id TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS gift_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  gift_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gift_history_char_created
  ON gift_history(character_id, created_at);

CREATE TABLE IF NOT EXISTS achievement_progress (
  achievement TEXT NOT NULL,
  character_id TEXT NOT NULL,
  count REAL NOT NULL DEFAULT 0,
  last_day TEXT,
  PRIMARY KEY (achievement, character_id)
);

CREATE TABLE IF NOT EXISTS achievement_stages (
  achievement TEXT NOT NULL,
  character_id TEXT NOT NULL,
  stage INTEGER NOT NULL,
  unlocked_at TEXT NOT NULL,
  PRIMARY KEY (achievement, character_id, stage)
);

CREATE TABLE IF NOT EXISTS cycle_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  first_day TEXT NOT NULL,
  days INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cycle_records_char_day
  ON cycle_records(character_id, first_day);

CREATE TABLE IF NOT EXISTS local_call_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  seconds INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_local_call_log_char_created
  ON local_call_log(character_id, created_at);
`;

function ensureMessageAffinityColumn(db: SqlDatabase): void {
  const cols = db.all<{ name: string }>("PRAGMA table_info(messages)");
  if (!cols.some((c) => c.name === "affinity_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN affinity_json TEXT;");
  }
}

export function migrateUserDatabase(db: SqlDatabase): void {
  const row = db.get<{ user_version: number }>("PRAGMA user_version");
  let currentVersion = Number(row?.user_version ?? 0);

  if (currentVersion > APP_SCHEMA_VERSION) {
    throw new SchemaVersionTooNewError(currentVersion, APP_SCHEMA_VERSION);
  }

  if (currentVersion < 1) {
    db.transaction(() => {
      db.exec(SCHEMA_V1_SQL);
      db.exec("PRAGMA user_version = 1;");
    });
    currentVersion = 1;
  }

  if (currentVersion < 2) {
    const nowIso = new Date().toISOString();
    db.transaction(() => {
      db.exec(SCHEMA_V2_SQL);
      ensureMessageAffinityColumn(db);
      db.run(
        "INSERT OR IGNORE INTO local_preferences (key, value) VALUES ('cycles_enabled', '1')",
      );
      db.run(
        "INSERT OR IGNORE INTO local_preferences (key, value) VALUES ('first_seen_at', ?)",
        [nowIso],
      );
      db.exec("PRAGMA user_version = 2;");
    });
  }
}
