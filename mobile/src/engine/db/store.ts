// Local SQLite store implementing producer profile, conversations, messages, events, and usage metrics.

import type { AffinityChange } from "@/lib/affinity";
import type {
  City,
  Conversation,
  ConversationEvent,
  EventKind,
  Gender,
  LastMessage,
  LatestConversation,
  ListedConversation,
  Message,
  ProducerProfile,
  Recorded,
  Segment,
} from "@/lib/api";
import { recordAchievementProgressInTx } from "@mobile/engine/gameplay/achievements";
import { migrateUserDatabase } from "./migrations";
import type { SqlDatabase } from "./types";
import { SerialWriteQueue } from "./writeQueue";

interface ProfileRow extends Record<string, unknown> {
  form_of_address: string | null;
  gender: string | null;
  timezone: string | null;
  birthday_month: number | null;
  birthday_day: number | null;
  city_json: string | null;
}

interface ConversationRow extends Record<string, unknown> {
  id: string;
  character_id: string;
  title: string | null;
  ended: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  role: "user" | "character";
  text: string | null;
  ja: string | null;
  zh: string | null;
  segments_json: string;
  raw_content: string | null;
  affinity_json?: string | null;
  created_at: string;
}

interface EventRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  kind: string;
  payload_json: string;
  created_at: string;
}

interface ReachOutRow extends Record<string, unknown> {
  id: number;
  conversation_id: string;
  character_id: string;
  ja: string;
  zh: string;
  segments_json: string;
  raw_content: string | null;
  created_at: string;
}

interface MessageWithPhotoRow extends MessageRow {
  photo_id: string | null;
  photo_tag: string | null;
  photo_status: string | null;
  photo_reason: string | null;
}

export interface ImportedCallSessionInput {
  characterId: string;
  conversationId?: string | null;
  connectedAt: string;
  durationS: number;
}

export type PromptTimelineEntry =
  | {
      kind: "message";
      id: number;
      role: "user" | "assistant";
      content: string;
      createdAt: string;
      photo: {
        id: string;
        tag: string;
        status: string;
        reason: string | null;
      } | null;
    }
  | {
      kind: "event";
      id: number;
      eventKind: EventKind;
      createdAt: string;
      giftId?: string;
      giftName?: string;
      liked?: boolean;
      firstDay?: string;
      daysAgo?: number;
    }
  | {
      kind: "reach_out";
      id: number;
      ja: string;
      zh: string;
      segments: Segment[];
      rawContent: string;
      createdAt: string;
    };

interface ActivityRow extends Record<string, unknown> {
  turns: number;
  characters_json: string;
}

let idCounter = 0;

function generateConversationId(): string {
  idCounter = (idCounter + 1) & 0xffff;
  const timePart = Date.now().toString(16).padStart(11, "0");
  const counterPart = idCounter.toString(16).padStart(4, "0");
  let randPart = "";
  for (let i = 0; i < 16; i += 1) {
    randPart += Math.floor(Math.random() * 16).toString(16);
  }
  return `${timePart}${counterPart}${randPart}`;
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseSegments(raw: string | null | undefined): Segment[] {
  const parsed = safeJsonParse<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const segments: Segment[] = [];
  for (const item of parsed) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      segments.push({
        ja: typeof rec.ja === "string" ? rec.ja : "",
        zh: typeof rec.zh === "string" ? rec.zh : "",
      });
    }
  }
  return segments;
}

function parseCity(raw: string | null | undefined): City | null {
  const parsed = safeJsonParse<unknown>(raw, null);
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec.name !== "string" ||
    typeof rec.latitude !== "number" ||
    typeof rec.longitude !== "number"
  ) {
    return null;
  }
  return {
    name: rec.name,
    adm2: typeof rec.adm2 === "string" ? rec.adm2 : "",
    adm1: typeof rec.adm1 === "string" ? rec.adm1 : "",
    country: typeof rec.country === "string" ? rec.country : "",
    latitude: rec.latitude,
    longitude: rec.longitude,
  };
}

function parseAffinityChange(raw: unknown): AffinityChange | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.up !== "boolean" ||
    typeof rec.tier_changed !== "boolean" ||
    typeof rec.tier !== "string" ||
    typeof rec.cooldown !== "boolean" ||
    typeof rec.thawed !== "boolean"
  ) {
    return null;
  }
  return {
    up: rec.up,
    tier_changed: rec.tier_changed,
    tier: rec.tier as AffinityChange["tier"],
    cooldown: rec.cooldown,
    thawed: rec.thawed,
  };
}

function parseEventRow(row: EventRow): ConversationEvent {
  const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
  const event: ConversationEvent = {
    type: "event",
    id: Number(row.id),
    kind: row.kind as EventKind,
    created_at: row.created_at,
    affinity: parseAffinityChange(payload.affinity),
  };
  if (typeof payload.gift_id === "string") {
    event.gift_id = payload.gift_id;
  }
  if (typeof payload.gift_name === "string") {
    event.gift_name = payload.gift_name;
  }
  if (typeof payload.first_day === "string") {
    event.first_day = payload.first_day;
  }
  if (typeof payload.days_ago === "number") {
    event.days_ago = payload.days_ago;
  }
  return event;
}

function parseMessageRow(row: MessageRow): Message {
  const affinity = row.affinity_json
    ? parseAffinityChange(safeJsonParse<unknown>(row.affinity_json, null))
    : null;
  return {
    id: Number(row.id),
    role: row.role,
    text: row.text ?? null,
    ja: row.ja ?? null,
    zh: row.zh ?? null,
    segments: parseSegments(row.segments_json),
    created_at: row.created_at,
    affinity,
  };
}

function compareTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function formatSegmentsAsRaw(segments: readonly Segment[], ja: string | null, zh: string | null): string {
  if (segments.length > 0) {
    return segments.map((s) => `<ja>${s.ja}</ja><zh>${s.zh}</zh>`).join("");
  }
  return `<ja>${ja ?? ""}</ja><zh>${zh ?? ""}</zh>`;
}

export const MEMORY_CLEARINGS_PREF_KEY = "memory_clearings";

export class LocalStore {
  private readonly db: SqlDatabase;
  private readonly queue = new SerialWriteQueue();
  private closed = false;
  private memoryClearingsFloor = 0;

  constructor(db: SqlDatabase) {
    this.db = db;
    migrateUserDatabase(db);
    this.memoryClearingsFloor = this.readRawMemoryClearingsInTx();
  }

  private readRawMemoryClearingsInTx(): number {
    const row = this.db.get<{ value: string }>(
      `SELECT value FROM local_preferences WHERE key = ?`,
      [MEMORY_CLEARINGS_PREF_KEY],
    );
    if (!row) return 0;
    const parsed = Number.parseInt(row.value, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  /** Returns the in-memory monotonic floor for `memory_clearings` on this store instance. */
  getMemoryClearingsFloor(): number {
    return this.memoryClearingsFloor;
  }

  /** Returns the effective monotonic `memory_clearings` version across SQLite and this instance. */
  getMemoryClearingsVersion(): number {
    this.assertOpen();
    return Math.max(this.readRawMemoryClearingsInTx(), this.memoryClearingsFloor);
  }

  /**
   * Increments `memory_clearings` in the active SQLite write transaction without regressing below
   * `this.memoryClearingsFloor`, returning the new version so callers can sync the floor on commit.
   */
  bumpMemoryClearingsInTx(): number {
    const prevDbVal = this.readRawMemoryClearingsInTx();
    const nextClearings = Math.max(prevDbVal, this.memoryClearingsFloor) + 1;
    this.db.run(
      `INSERT INTO local_preferences (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [MEMORY_CLEARINGS_PREF_KEY, String(nextClearings)],
    );
    return nextClearings;
  }

  /** Advances the in-memory floor after a committed clearing transaction. */
  syncMemoryClearingsFloor(version: number): void {
    if (Number.isFinite(version) && version > this.memoryClearingsFloor) {
      this.memoryClearingsFloor = Math.trunc(version);
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("LocalStore has been closed");
    }
  }

  /** Exposes the underlying synchronous SQLite handle for sibling engine modules (`gameplay/*`). */
  getDatabase(): SqlDatabase {
    this.assertOpen();
    return this.db;
  }

  /** Serializes a write task through this store's FIFO write queue. */
  enqueueWrite<T>(fn: () => T | Promise<T>): Promise<T> {
    this.assertOpen();
    return this.queue.enqueue(() => {
      this.assertOpen();
      return fn();
    });
  }

  /** Serializes a synchronous SQLite write transaction through this store's FIFO write queue. */
  runWriteTransaction<T>(fn: (db: SqlDatabase) => T): Promise<T> {
    return this.enqueueWrite(() => this.db.transaction(() => fn(this.db)));
  }

  getLocalPref(key: string): string | null {
    this.assertOpen();
    const row = this.db.get<{ value: string }>(
      `SELECT value FROM local_preferences WHERE key = ?`,
      [key],
    );
    return row ? row.value : null;
  }

  async setLocalPref(key: string, value: string): Promise<void> {
    await this.enqueueWrite(() => {
      this.db.run(
        `INSERT INTO local_preferences (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [key, value],
      );
    });
  }

  getMessageForReadAloud(
    conversationId: string,
    messageId: number,
  ): { characterId: string; rawContent: string } | null {
    this.assertOpen();
    const row = this.db.get<{
      character_id: string;
      raw_content: string | null;
      segments_json: string;
      ja: string | null;
      zh: string | null;
    }>(
      `SELECT c.character_id, m.raw_content, m.segments_json, m.ja, m.zh
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND m.conversation_id = ? AND m.role = 'character'`,
      [messageId, conversationId],
    );
    if (!row) return null;
    const rawContent =
      row.raw_content && row.raw_content.length > 0
        ? row.raw_content
        : formatSegmentsAsRaw(parseSegments(row.segments_json), row.ja, row.zh);
    return {
      characterId: row.character_id,
      rawContent,
    };
  }

  async recordCallSession(
    characterId: string,
    seconds: number,
    createdAt?: string,
    conversationId?: string | null,
  ): Promise<void> {
    const duration = Math.max(0, Math.round(seconds));
    const ts = createdAt ?? new Date().toISOString();
    const nowDate = Number.isNaN(Date.parse(ts)) ? new Date() : new Date(ts);
    await this.enqueueWrite(() =>
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO local_call_log (character_id, conversation_id, seconds, created_at)
           VALUES (?, ?, ?, ?)`,
          [characterId, conversationId ?? null, duration, ts],
        );
        if (duration > 0) {
          recordAchievementProgressInTx(this.db, {
            characterId,
            now: nowDate,
            callTime: duration,
          });
        }
      }),
    );
  }

  listCallsForConversation(
    conversationId: string,
  ): Array<{ connected_at: string; duration_s: number }> {
    this.assertOpen();
    const rows = this.db.all<{ created_at: string; seconds: number }>(
      `SELECT created_at, seconds
       FROM local_call_log
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conversationId],
    );
    return rows.map((row) => ({
      connected_at: row.created_at,
      duration_s: Number(row.seconds),
    }));
  }

  async insertImportedCallSession(input: ImportedCallSessionInput): Promise<void> {
    const duration = Number.isFinite(input.durationS)
      ? Math.max(0, Math.round(input.durationS))
      : 0;
    await this.enqueueWrite(() => {
      this.db.run(
        `INSERT INTO local_call_log (character_id, conversation_id, seconds, created_at)
         VALUES (?, ?, ?, ?)`,
        [input.characterId, input.conversationId ?? null, duration, input.connectedAt],
      );
    });
  }

  hasUnwellEventForFirstDay(conversationId: string, firstDay: string): boolean {
    this.assertOpen();
    const rows = this.db.all<{ payload_json: string }>(
      `SELECT payload_json
       FROM conversation_events
       WHERE conversation_id = ? AND kind = 'unwell'`,
      [conversationId],
    );
    for (const row of rows) {
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
      if (payload.first_day === firstDay) {
        return true;
      }
    }
    return false;
  }

  getLastContactAt(characterId: string, before?: string | Date): string | null {
    this.assertOpen();
    const beforeIso =
      before instanceof Date ? before.toISOString() : typeof before === "string" ? before : null;

    let latest: string | null = null;
    const consider = (candidate: string | null | undefined): void => {
      if (!candidate) return;
      if (beforeIso !== null && compareTimestamps(candidate, beforeIso) >= 0) return;
      if (latest === null || compareTimestamps(candidate, latest) > 0) {
        latest = candidate;
      }
    };

    const msgRows = this.db.all<{ created_at: string }>(
      `SELECT m.created_at
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.character_id = ?`,
      [characterId],
    );
    for (const row of msgRows) {
      consider(row.created_at);
    }

    const callRows = this.db.all<{ created_at: string; seconds: number }>(
      `SELECT created_at, seconds
       FROM local_call_log
       WHERE character_id = ?`,
      [characterId],
    );
    for (const row of callRows) {
      const startMs = Date.parse(row.created_at);
      const durationSec = Math.max(0, Number(row.seconds) || 0);
      if (!Number.isNaN(startMs) && durationSec > 0) {
        consider(new Date(startMs + durationSec * 1000).toISOString());
      } else {
        consider(row.created_at);
      }
    }

    return latest;
  }

  async appendConversationEvent(
    conversationId: string,
    kind: EventKind,
    payload: Record<string, unknown>,
    createdAt?: string,
  ): Promise<ConversationEvent> {
    const ts = createdAt ?? new Date().toISOString();
    const payloadJson = JSON.stringify(payload ?? {});
    return this.enqueueWrite(() =>
      this.db.transaction(() => {
        const res = this.db.run(
          `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
           VALUES (?, ?, ?, ?)`,
          [conversationId, kind, payloadJson, ts],
        );
        this.db.run(
          `UPDATE conversations SET updated_at = ? WHERE id = ?`,
          [ts, conversationId],
        );
        return parseEventRow({
          id: res.lastInsertRowid,
          conversation_id: conversationId,
          kind,
          payload_json: payloadJson,
          created_at: ts,
        });
      }),
    );
  }

  /** Atomically wipes all local user business tables and restores default preferences. */
  async resetAllUserData(): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.enqueueWrite(() => {
      const nextClearings = this.db.transaction(() => {
        const prevDbVal = this.readRawMemoryClearingsInTx();
        const next = Math.max(prevDbVal, this.memoryClearingsFloor) + 1;

        this.db.run("DELETE FROM photos");
        this.db.run("DELETE FROM messages");
        this.db.run("DELETE FROM conversation_events");
        this.db.run("DELETE FROM conversations");
        this.db.run("DELETE FROM local_activity");
        this.db.run("DELETE FROM local_usage_ledger");
        this.db.run("DELETE FROM producer_profiles");
        this.db.run("DELETE FROM character_affinity");
        this.db.run("DELETE FROM gift_inventory");
        this.db.run("DELETE FROM gift_history");
        this.db.run("DELETE FROM gift_wallet");
        this.db.run("DELETE FROM achievement_progress");
        this.db.run("DELETE FROM achievement_stages");
        this.db.run("DELETE FROM cycle_records");
        this.db.run("DELETE FROM local_call_log");
        this.db.run("DELETE FROM schedule_placements");
        this.db.run("DELETE FROM schedule_weeks");
        this.db.run("DELETE FROM reach_outs");
        this.db.run("DELETE FROM reach_out_schedules");
        this.db.run("DELETE FROM memory_vectors");
        this.db.run("DELETE FROM memories");
        this.db.run("DELETE FROM affinity_hurts");
        this.db.run("DELETE FROM letters");
        this.db.run("DELETE FROM bar_visits");
        this.db.run("DELETE FROM bar_history");
        this.db.run("DELETE FROM moment_comments");
        this.db.run("DELETE FROM moments");
        const ftsTable = this.db.get<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories_fts'",
        );
        if (ftsTable) {
          try {
            this.db.transaction(() => {
              this.db.run("INSERT INTO memories_fts(memories_fts) VALUES('delete-all')");
            });
          } catch {
            // Safely ignore if FTS5 is unavailable or table is inaccessible.
          }
        }
        this.db.run("DELETE FROM local_preferences");
        this.db.run(
          "INSERT INTO local_preferences (key, value) VALUES ('cycles_enabled', '1')",
        );
        this.db.run(
          "INSERT INTO local_preferences (key, value) VALUES ('first_seen_at', ?)",
          [nowIso],
        );
        this.db.run(
          "INSERT INTO local_preferences (key, value) VALUES (?, ?)",
          [MEMORY_CLEARINGS_PREF_KEY, String(next)],
        );
        return next;
      });
      this.memoryClearingsFloor = nextClearings;
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.queue.flush();
    this.db.close();
  }

  getProfile(): ProducerProfile {
    this.assertOpen();
    const row = this.db.get<ProfileRow>(
      `SELECT form_of_address, gender, timezone, birthday_month, birthday_day, city_json
       FROM producer_profiles
       WHERE id = 1`,
    );
    if (!row) {
      return {
        form_of_address: null,
        gender: null,
        timezone: null,
        birthday: null,
        city: null,
      };
    }

    const gender: Gender | null =
      row.gender === "male" || row.gender === "female" ? row.gender : null;
    const birthday =
      row.birthday_month != null && row.birthday_day != null
        ? { month: Number(row.birthday_month), day: Number(row.birthday_day) }
        : null;

    return {
      form_of_address: row.form_of_address ?? null,
      gender,
      timezone: row.timezone ?? null,
      birthday,
      city: parseCity(row.city_json),
    };
  }

  async saveProfile(profile: ProducerProfile): Promise<ProducerProfile> {
    const formOfAddress = profile.form_of_address?.trim() || null;
    const gender: Gender | null =
      profile.gender === "male" || profile.gender === "female" ? profile.gender : null;
    const timezone = profile.timezone?.trim() || null;
    const birthdayMonth = profile.birthday ? profile.birthday.month : null;
    const birthdayDay = profile.birthday ? profile.birthday.day : null;
    const cityJson = profile.city ? JSON.stringify(profile.city) : null;
    const updatedAt = new Date().toISOString();

    await this.enqueueWrite(() => {
      this.db.run(
        `INSERT INTO producer_profiles (
           id, form_of_address, gender, timezone, birthday_month, birthday_day, city_json, updated_at
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           form_of_address = excluded.form_of_address,
           gender = excluded.gender,
           timezone = excluded.timezone,
           birthday_month = excluded.birthday_month,
           birthday_day = excluded.birthday_day,
           city_json = excluded.city_json,
           updated_at = excluded.updated_at`,
        [formOfAddress, gender, timezone, birthdayMonth, birthdayDay, cityJson, updatedAt],
      );
    });

    return this.getProfile();
  }

  listConversations(characterId: string): ListedConversation[] {
    this.assertOpen();
    const rows = this.db.all<ConversationRow>(
      `SELECT id, character_id, title, ended, created_at, updated_at
       FROM conversations
       WHERE character_id = ?
       ORDER BY created_at DESC, rowid DESC`,
      [characterId],
    );

    return rows.map((row) => ({
      id: row.id,
      character_id: row.character_id,
      created_at: row.created_at,
      title: row.title ?? null,
      last_message: this.getLastMessage(row.id),
      ended: Boolean(row.ended) || this.hasEndedEvent(row.id),
    }));
  }

  listLatestConversations(): LatestConversation[] {
    this.assertOpen();
    const rows = this.db.all<ConversationRow>(
      `SELECT id, character_id, title, ended, created_at, updated_at
       FROM conversations
       ORDER BY created_at DESC, rowid DESC`,
    );

    const newestByChar = new Map<string, ConversationRow>();
    for (const row of rows) {
      if (!newestByChar.has(row.character_id)) {
        newestByChar.set(row.character_id, row);
      }
    }

    const items = Array.from(newestByChar.values()).map((row) => {
      const lastMessage = this.getLastMessage(row.id);
      const activityAt = lastMessage?.created_at ?? row.updated_at ?? row.created_at;
      const latest: LatestConversation = {
        character_id: row.character_id,
        conversation_id: row.id,
        created_at: row.created_at,
        last_message: lastMessage,
        unseen_reach_out: false,
        unread_letter: false,
      };
      return { latest, activityAt };
    });

    items.sort((a, b) => {
      const cmp = compareTimestamps(b.activityAt, a.activityAt);
      if (cmp !== 0) return cmp;
      return compareTimestamps(b.latest.created_at, a.latest.created_at);
    });

    return items.map((entry) => entry.latest);
  }

  getConversation(
    conversationId: string,
  ): (Conversation & { title: string | null; ended: boolean }) | null {
    this.assertOpen();
    const row = this.db.get<ConversationRow>(
      `SELECT id, character_id, title, ended, created_at, updated_at
       FROM conversations
       WHERE id = ?`,
      [conversationId],
    );
    if (!row) return null;
    return {
      id: row.id,
      character_id: row.character_id,
      created_at: row.created_at,
      title: row.title ?? null,
      ended: Boolean(row.ended) || this.hasEndedEvent(row.id),
    };
  }

  async createConversation(characterId: string): Promise<Conversation> {
    const id = generateConversationId();
    const now = new Date().toISOString();

    await this.enqueueWrite(() => {
      this.db.run(
        `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
         VALUES (?, ?, NULL, 0, ?, ?)`,
        [id, characterId, now, now],
      );
    });

    return {
      id,
      character_id: characterId,
      created_at: now,
    };
  }

  async deleteConversation(
    conversationId: string,
  ): Promise<"deleted" | "not_found" | "is_current"> {
    return this.enqueueWrite(() =>
      this.db.transaction(() => {
        const target = this.db.get<{ id: string; character_id: string }>(
          `SELECT id, character_id FROM conversations WHERE id = ?`,
          [conversationId],
        );
        if (!target) {
          return "not_found";
        }

        const latest = this.db.get<{ id: string }>(
          `SELECT id FROM conversations
           WHERE character_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT 1`,
          [target.character_id],
        );
        if (latest && latest.id === conversationId) {
          return "is_current";
        }

        this.db.run(
          `UPDATE memories SET conversation_id = NULL WHERE conversation_id = ?`,
          [conversationId],
        );
        this.db.run(`DELETE FROM photos WHERE conversation_id = ?`, [conversationId]);
        this.db.run(`DELETE FROM local_call_log WHERE conversation_id = ?`, [conversationId]);
        this.db.run(`DELETE FROM reach_outs WHERE conversation_id = ?`, [conversationId]);
        this.db.run(`DELETE FROM affinity_hurts WHERE conversation_id = ?`, [conversationId]);
        this.db.run(`DELETE FROM conversations WHERE id = ?`, [conversationId]);
        return "deleted";
      }),
    );
  }

  async updateConversationTitle(conversationId: string, title: string): Promise<void> {
    const now = new Date().toISOString();
    await this.enqueueWrite(() => {
      this.db.run(
        `UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?`,
        [title, now, conversationId],
      );
    });
  }

  listMessages(conversationId: string): Recorded[] {
    this.assertOpen();
    const messageRows = this.db.all<MessageRow>(
      `SELECT id, conversation_id, role, text, ja, zh, segments_json, raw_content, affinity_json, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conversationId],
    );
    const eventRows = this.db.all<EventRow>(
      `SELECT id, conversation_id, kind, payload_json, created_at
       FROM conversation_events
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conversationId],
    );

    const combined: Recorded[] = [
      ...messageRows.map(parseMessageRow),
      ...eventRows.map(parseEventRow),
    ];

    combined.sort((a, b) => {
      const cmp = compareTimestamps(a.created_at, b.created_at);
      if (cmp !== 0) return cmp;
      return a.id - b.id;
    });

    return combined;
  }

  listRawHistory(
    conversationId: string,
    limit = 60,
  ): Array<{ role: "user" | "assistant"; content: string }> {
    this.assertOpen();
    if (limit <= 0) {
      return [];
    }

    const rows = this.db.all<MessageRow>(
      `SELECT id, conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY id DESC
       LIMIT ?`,
      [conversationId, limit],
    );

    rows.reverse();

    return rows.map((row) => {
      if (row.role === "user") {
        return {
          role: "user" as const,
          content: row.text ?? "",
        };
      }
      const raw = row.raw_content && row.raw_content.length > 0
        ? row.raw_content
        : formatSegmentsAsRaw(parseSegments(row.segments_json), row.ja, row.zh);
      return {
        role: "assistant" as const,
        content: raw,
      };
    });
  }

  /**
   * Returns a chronological timeline combining `messages`, `conversation_events`, and `reach_outs`
   * for LLM prompt construction (matching `backend/src/eidolon/store.py:read_record`).
   */
  listConversationTimelineForPrompt(
    conversationId: string,
    limit?: number,
  ): PromptTimelineEntry[] {
    this.assertOpen();
    if (limit !== undefined && limit <= 0) {
      return [];
    }

    const messageRows = this.db.all<MessageWithPhotoRow>(
      `SELECT m.id, m.conversation_id, m.role, m.text, m.ja, m.zh,
              m.segments_json, m.raw_content, m.created_at,
              p.id AS photo_id, p.tag AS photo_tag, p.status AS photo_status, p.reason AS photo_reason
       FROM messages m
       LEFT JOIN photos p ON p.message_id = m.id
       WHERE m.conversation_id = ?
       ORDER BY m.id ASC`,
      [conversationId],
    );

    const eventRows = this.db.all<EventRow>(
      `SELECT id, conversation_id, kind, payload_json, created_at
       FROM conversation_events
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conversationId],
    );

    const reachOutRows = this.db.all<ReachOutRow>(
      `SELECT id, conversation_id, character_id, ja, zh, segments_json, raw_content, created_at
       FROM reach_outs
       WHERE conversation_id = ?
       ORDER BY created_at ASC, id ASC`,
      [conversationId],
    );

    const between: Array<Extract<PromptTimelineEntry, { kind: "event" | "reach_out" }>> = [];
    for (const row of eventRows) {
      const payload = safeJsonParse<Record<string, unknown>>(row.payload_json, {});
      between.push({
        kind: "event",
        id: Number(row.id),
        eventKind: row.kind as EventKind,
        createdAt: row.created_at,
        ...(typeof payload.gift_id === "string" ? { giftId: payload.gift_id } : {}),
        ...(typeof payload.gift_name === "string" ? { giftName: payload.gift_name } : {}),
        ...(typeof payload.liked === "boolean" ? { liked: payload.liked } : {}),
        ...(typeof payload.first_day === "string" ? { firstDay: payload.first_day } : {}),
        ...(typeof payload.days_ago === "number" ? { daysAgo: payload.days_ago } : {}),
      });
    }
    for (const row of reachOutRows) {
      const segments = parseSegments(row.segments_json);
      const rawContent =
        row.raw_content && row.raw_content.length > 0
          ? row.raw_content
          : formatSegmentsAsRaw(segments, row.ja, row.zh);
      between.push({
        kind: "reach_out",
        id: Number(row.id),
        ja: row.ja,
        zh: row.zh,
        segments,
        rawContent,
        createdAt: row.created_at,
      });
    }

    between.sort((a, b) => {
      const cmp = compareTimestamps(a.createdAt, b.createdAt);
      if (cmp !== 0) return cmp;
      const rankA = a.kind === "event" ? 0 : 1;
      const rankB = b.kind === "event" ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return a.id - b.id;
    });

    const timeline: PromptTimelineEntry[] = [];
    let pendingIdx = 0;

    for (const row of messageRows) {
      if (row.role === "user") {
        while (
          pendingIdx < between.length &&
          compareTimestamps(between[pendingIdx].createdAt, row.created_at) < 0
        ) {
          timeline.push(between[pendingIdx]);
          pendingIdx += 1;
        }
        timeline.push({
          kind: "message",
          id: Number(row.id),
          role: "user",
          content: row.text ?? "",
          createdAt: row.created_at,
          photo: null,
        });
      } else {
        const raw =
          row.raw_content && row.raw_content.length > 0
            ? row.raw_content
            : formatSegmentsAsRaw(parseSegments(row.segments_json), row.ja, row.zh);
        timeline.push({
          kind: "message",
          id: Number(row.id),
          role: "assistant",
          content: raw,
          createdAt: row.created_at,
          photo: row.photo_id
            ? {
                id: row.photo_id,
                tag: row.photo_tag ?? "",
                status: row.photo_status ?? "pending",
                reason: row.photo_reason ?? null,
              }
            : null,
        });
      }
    }

    while (pendingIdx < between.length) {
      timeline.push(between[pendingIdx]);
      pendingIdx += 1;
    }

    if (limit !== undefined && timeline.length > limit) {
      return timeline.slice(-limit);
    }
    return timeline;
  }

  countUserMessages(conversationId: string): number {
    this.assertOpen();
    const row = this.db.get<{ count: number }>(
      `SELECT COUNT(*) AS count
       FROM messages
       WHERE conversation_id = ? AND role = 'user'`,
      [conversationId],
    );
    return Number(row?.count ?? 0);
  }

  async appendUserMessage(
    conversationId: string,
    text: string,
    createdAt?: string,
  ): Promise<Message> {
    const ts = createdAt ?? new Date().toISOString();
    return this.enqueueWrite(() =>
      this.db.transaction(() => {
        const res = this.db.run(
          `INSERT INTO messages (
             conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
           ) VALUES (?, 'user', ?, NULL, NULL, '[]', NULL, ?)`,
          [conversationId, text, ts],
        );
        this.db.run(
          `UPDATE conversations SET updated_at = ? WHERE id = ?`,
          [ts, conversationId],
        );
        return {
          id: res.lastInsertRowid,
          role: "user" as const,
          text,
          ja: null,
          zh: null,
          segments: [],
          created_at: ts,
          affinity: null,
        };
      }),
    );
  }

  async appendCharacterMessage(
    conversationId: string,
    input: {
      ja: string;
      zh: string;
      segments: Segment[];
      rawContent: string;
      createdAt?: string;
    },
  ): Promise<Message> {
    const ts = input.createdAt ?? new Date().toISOString();
    const segmentsJson = JSON.stringify(input.segments);

    return this.enqueueWrite(() =>
      this.db.transaction(() => {
        const res = this.db.run(
          `INSERT INTO messages (
             conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
           ) VALUES (?, 'character', NULL, ?, ?, ?, ?, ?)`,
          [conversationId, input.ja, input.zh, segmentsJson, input.rawContent, ts],
        );
        this.db.run(
          `UPDATE conversations SET updated_at = ? WHERE id = ?`,
          [ts, conversationId],
        );
        return {
          id: res.lastInsertRowid,
          role: "character" as const,
          text: null,
          ja: input.ja,
          zh: input.zh,
          segments: input.segments,
          created_at: ts,
          affinity: null,
        };
      }),
    );
  }

  /**
   * Atomically persists both sides of a completed turn (user utterance + character reply)
   * inside a single SQLite transaction so failed or aborted turns never leave orphan user messages.
   */
  async appendTurnMessages(
    conversationId: string,
    input: {
      userText: string;
      userCreatedAt?: string;
      reply: {
        ja: string;
        zh: string;
        segments: Segment[];
        rawContent: string;
        createdAt?: string;
      };
    },
  ): Promise<{ userMessage: Message; replyMessage: Message }> {
    const userTs = input.userCreatedAt ?? new Date().toISOString();
    const rawReplyTs = input.reply.createdAt ?? new Date().toISOString();
    const replyTs = compareTimestamps(rawReplyTs, userTs) < 0 ? userTs : rawReplyTs;
    const segmentsJson = JSON.stringify(input.reply.segments);

    return this.enqueueWrite(() =>
      this.db.transaction(() => {
        const userRes = this.db.run(
          `INSERT INTO messages (
             conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
           ) VALUES (?, 'user', ?, NULL, NULL, '[]', NULL, ?)`,
          [conversationId, input.userText, userTs],
        );
        const replyRes = this.db.run(
          `INSERT INTO messages (
             conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
           ) VALUES (?, 'character', NULL, ?, ?, ?, ?, ?)`,
          [
            conversationId,
            input.reply.ja,
            input.reply.zh,
            segmentsJson,
            input.reply.rawContent,
            replyTs,
          ],
        );
        this.db.run(
          `UPDATE conversations SET updated_at = ? WHERE id = ?`,
          [replyTs, conversationId],
        );
        return {
          userMessage: {
            id: userRes.lastInsertRowid,
            role: "user" as const,
            text: input.userText,
            ja: null,
            zh: null,
            segments: [],
            created_at: userTs,
            affinity: null,
          },
          replyMessage: {
            id: replyRes.lastInsertRowid,
            role: "character" as const,
            text: null,
            ja: input.reply.ja,
            zh: input.reply.zh,
            segments: input.reply.segments,
            created_at: replyTs,
            affinity: null,
          },
        };
      }),
    );
  }

  async recordTurnMetrics(input: {
    day: string;
    characterId: string;
    conversationId: string;
    providerId: string;
    model: string;
    purpose: string;
    inputTokens?: number;
    outputTokens?: number;
    cachedInputTokens?: number;
  }): Promise<void> {
    const now = new Date().toISOString();
    const inputTokens = Math.max(0, Math.trunc(input.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.trunc(input.outputTokens ?? 0));
    const cachedInputTokens = Math.max(0, Math.trunc(input.cachedInputTokens ?? 0));
    // Background auxiliary calls (e.g. title generation) log tokens without inflating turn counts.
    const countsAsTurn = input.purpose === "chat" || input.purpose === "turn";

    await this.enqueueWrite(() =>
      this.db.transaction(() => {
        this.db.run(
          `INSERT INTO local_usage_ledger (
             conversation_id, character_id, provider_id, model, purpose,
             input_tokens, output_tokens, cached_input_tokens, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            input.conversationId,
            input.characterId,
            input.providerId,
            input.model,
            input.purpose,
            inputTokens,
            outputTokens,
            cachedInputTokens,
            now,
          ],
        );

        if (countsAsTurn) {
          const existing = this.db.get<ActivityRow>(
            `SELECT turns, characters_json FROM local_activity WHERE day = ?`,
            [input.day],
          );
          if (!existing) {
            this.db.run(
              `INSERT INTO local_activity (day, turns, characters_json) VALUES (?, 1, ?)`,
              [input.day, JSON.stringify([input.characterId])],
            );
          } else {
            const chars = safeJsonParse<unknown>(existing.characters_json, []);
            const nextChars = Array.isArray(chars)
              ? chars.filter((c): c is string => typeof c === "string")
              : [];
            if (!nextChars.includes(input.characterId)) {
              nextChars.push(input.characterId);
            }
            this.db.run(
              `UPDATE local_activity SET turns = turns + 1, characters_json = ? WHERE day = ?`,
              [JSON.stringify(nextChars), input.day],
            );
          }
        }
      }),
    );
  }

  getUsageSummary(): {
    totalTurns: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  } {
    this.assertOpen();
    const turnsRow = this.db.get<{ total_turns: number }>(
      `SELECT COALESCE(SUM(turns), 0) AS total_turns FROM local_activity`,
    );
    const ledgerRow = this.db.get<{
      total_input_tokens: number;
      total_output_tokens: number;
    }>(
      `SELECT
         COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
         COALESCE(SUM(output_tokens), 0) AS total_output_tokens
       FROM local_usage_ledger`,
    );

    return {
      totalTurns: Number(turnsRow?.total_turns ?? 0),
      totalInputTokens: Number(ledgerRow?.total_input_tokens ?? 0),
      totalOutputTokens: Number(ledgerRow?.total_output_tokens ?? 0),
    };
  }

  private hasEndedEvent(conversationId: string): boolean {
    const row = this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM conversation_events
       WHERE conversation_id = ? AND kind = 'ended'
       LIMIT 1`,
      [conversationId],
    );
    return row !== null;
  }

  private getLastMessage(conversationId: string): LastMessage {
    const lastMsg = this.db.get<MessageRow>(
      `SELECT id, conversation_id, role, text, ja, zh, segments_json, raw_content, created_at
       FROM messages
       WHERE conversation_id = ?
       ORDER BY id DESC
       LIMIT 1`,
      [conversationId],
    );
    const lastEvent = this.db.get<EventRow>(
      `SELECT id, conversation_id, kind, payload_json, created_at
       FROM conversation_events
       WHERE conversation_id = ? AND kind != 'ended'
       ORDER BY created_at DESC, id DESC
       LIMIT 1`,
      [conversationId],
    );

    if (!lastMsg && !lastEvent) {
      return null;
    }

    if (lastEvent && (!lastMsg || compareTimestamps(lastEvent.created_at, lastMsg.created_at) >= 0)) {
      const ev = parseEventRow(lastEvent);
      return {
        type: "event",
        kind: ev.kind,
        created_at: ev.created_at,
        ...(ev.gift_name !== undefined ? { gift_name: ev.gift_name } : {}),
        ...(ev.first_day !== undefined ? { first_day: ev.first_day } : {}),
        ...(ev.days_ago !== undefined ? { days_ago: ev.days_ago } : {}),
      };
    }

    if (!lastMsg) {
      return null;
    }

    return {
      role: lastMsg.role,
      text: lastMsg.text ?? null,
      ja: lastMsg.ja ?? null,
      zh: lastMsg.zh ?? null,
      created_at: lastMsg.created_at,
    };
  }
}
