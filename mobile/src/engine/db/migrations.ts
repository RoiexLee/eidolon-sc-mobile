// Versioned SQLite schema migrations for local user data (`PRAGMA user_version`).

import type { SqlDatabase } from "./types";

export const APP_SCHEMA_VERSION = 6;
export const CURRENT_SCHEMA_VERSION = APP_SCHEMA_VERSION;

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

const SCHEMA_V3_SQL = `
CREATE TABLE IF NOT EXISTS schedule_weeks (
  week_id TEXT PRIMARY KEY,
  published_at TEXT NOT NULL,
  jobs_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedule_placements (
  week_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  day INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  rewarded INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (week_id, job_id)
);
CREATE INDEX IF NOT EXISTS idx_schedule_placements_week
  ON schedule_placements (week_id, day, slot);

CREATE TABLE IF NOT EXISTS reach_outs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  ja TEXT NOT NULL,
  zh TEXT NOT NULL,
  segments_json TEXT NOT NULL,
  raw_content TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reach_outs_conv_time
  ON reach_outs (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reach_outs_char_time
  ON reach_outs (character_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reach_outs_seen
  ON reach_outs (conversation_id, seen);

CREATE TABLE IF NOT EXISTS reach_out_schedules (
  character_id TEXT PRIMARY KEY,
  contact_at TEXT NOT NULL,
  due_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_character_id TEXT NOT NULL,
  conversation_id TEXT,
  text TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  superseded_by INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memories_active
  ON memories (superseded_by, created_at);

CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id INTEGER PRIMARY KEY,
  model TEXT NOT NULL,
  embedding BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS affinity_hurts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  character_id TEXT NOT NULL,
  hurt REAL NOT NULL,
  out_of_line INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_affinity_hurts_conv
  ON affinity_hurts (conversation_id, id DESC);
`;

function migrateToV3(db: SqlDatabase): void {
  db.transaction(() => {
    db.exec(SCHEMA_V3_SQL);
    try {
      db.transaction(() => {
        db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(tokens, content='')");
      });
    } catch {
      // 环境无 FTS5 时静默忽略，检索层自动降级
    }
    db.exec("PRAGMA user_version = 3;");
  });
}

const SCHEMA_V4_SQL = `
CREATE INDEX IF NOT EXISTS idx_local_call_log_conv
  ON local_call_log (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id INTEGER,
  character_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  prompt TEXT,
  status TEXT NOT NULL,
  reason TEXT,
  image_blob BLOB,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photos_conv ON photos (conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_photos_msg ON photos (message_id);

CREATE TABLE IF NOT EXISTS letters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  occasions_json TEXT NOT NULL,
  day TEXT NOT NULL,
  written_at TEXT NOT NULL,
  salutation TEXT NOT NULL,
  paragraphs_json TEXT NOT NULL,
  read_at TEXT,
  popped_at TEXT,
  UNIQUE(character_id, day)
);
CREATE INDEX IF NOT EXISTS idx_letters_written ON letters (written_at DESC);

CREATE TABLE IF NOT EXISTS bar_visits (
  id TEXT PRIMARY KEY,
  character_id TEXT NOT NULL,
  state_json TEXT NOT NULL,
  served_count INTEGER NOT NULL DEFAULT 0,
  rewarded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bar_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  date_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bar_history_char ON bar_history (character_id, date_key);

CREATE TABLE IF NOT EXISTS moments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  ja TEXT NOT NULL,
  zh TEXT NOT NULL,
  segments_json TEXT NOT NULL,
  image_blob BLOB,
  image_mime TEXT,
  place_id TEXT,
  liked INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moments_created ON moments (created_at DESC);

CREATE TABLE IF NOT EXISTS moment_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  moment_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  text TEXT,
  ja TEXT,
  zh TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moment_comments_moment ON moment_comments (moment_id, created_at);

CREATE TABLE IF NOT EXISTS models_dev_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
`;

function ensureCallLogConversationIdColumn(db: SqlDatabase): void {
  const cols = db.all<{ name: string }>("PRAGMA table_info(local_call_log)");
  if (!cols.some((c) => c.name === "conversation_id")) {
    db.exec("ALTER TABLE local_call_log ADD COLUMN conversation_id TEXT;");
  }
}

function migrateToV4(db: SqlDatabase): void {
  db.transaction(() => {
    ensureCallLogConversationIdColumn(db);
    db.exec(SCHEMA_V4_SQL);
    db.exec("PRAGMA user_version = 4;");
  });
}

const SCHEMA_V5_REBUILD_LETTERS_SQL = `
DROP TABLE IF EXISTS letters_v5;

CREATE TABLE letters_v5 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  character_id TEXT NOT NULL,
  occasions_json TEXT NOT NULL,
  day TEXT NOT NULL,
  written_at TEXT NOT NULL,
  salutation TEXT NOT NULL,
  paragraphs_json TEXT NOT NULL,
  read_at TEXT,
  popped_at TEXT
);

INSERT INTO letters_v5 (
  id,
  character_id,
  occasions_json,
  day,
  written_at,
  salutation,
  paragraphs_json,
  read_at,
  popped_at
)
SELECT
  id,
  character_id,
  occasions_json,
  day,
  written_at,
  salutation,
  paragraphs_json,
  read_at,
  popped_at
FROM letters;

DROP TABLE letters;

ALTER TABLE letters_v5 RENAME TO letters;

CREATE INDEX IF NOT EXISTS idx_letters_char_day ON letters (character_id, day);
CREATE INDEX IF NOT EXISTS idx_letters_written ON letters (written_at DESC);
`;

function migrateToV5(db: SqlDatabase): void {
  db.transaction(() => {
    db.exec(SCHEMA_V5_REBUILD_LETTERS_SQL);
    db.exec("PRAGMA user_version = 5;");
  });
}

// Legacy deletes missed tables outside the FK cascade. Keep unlinked calls and memories.
function migrateToV6(db: SqlDatabase): void {
  db.transaction(() => {
    const tables = new Set(db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).map(row => row.name));
    if (tables.has("conversations")) {
      const orphan = "conversation_id IS NOT NULL AND conversation_id NOT IN (SELECT id FROM conversations)";
      for (const table of ["photos", "local_call_log", "reach_outs", "affinity_hurts"]) {
        if (tables.has(table)) db.exec(`DELETE FROM ${table} WHERE ${orphan}`);
      }
      if (tables.has("memories")) db.exec(`UPDATE memories SET conversation_id = NULL WHERE ${orphan}`);
    }
    if (tables.has("producer_profiles")) {
      const profile = db.get<{ city_json: string | null }>("SELECT city_json FROM producer_profiles WHERE id = 1");
      if (profile?.city_json) {
        let city;
        try {
          city = JSON.parse(profile.city_json);
        } catch {
          city = null;
        }
        if (city && Number.isFinite(city.latitude) && Number.isFinite(city.longitude)) {
          // Legacy rows do not distinguish GPS from city search.
          city.latitude = Math.round(city.latitude * 10) / 10;
          city.longitude = Math.round(city.longitude * 10) / 10;
          db.run("UPDATE producer_profiles SET city_json = ? WHERE id = 1", [JSON.stringify(city)]);
        }
      }
    }
    db.exec("PRAGMA user_version = 6;");
  });
}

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
    currentVersion = 2;
  }

  if (currentVersion < 3) {
    migrateToV3(db);
    currentVersion = 3;
  }

  if (currentVersion < 4) {
    migrateToV4(db);
    currentVersion = 4;
  }

  if (currentVersion < 5) {
    migrateToV5(db);
    currentVersion = 5;
  }

  if (currentVersion < 6) migrateToV6(db);
}
