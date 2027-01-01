// Local usage & relationship statistics aggregator matching `backend/src/eidolon/stats.py`
// and `frontend/src/lib/stats.ts`'s `Stats` contract.

import type { CharacterInRange, InRange, Stats, StatsRange } from "@/lib/stats";
import type { LocalStore } from "@mobile/engine/db/store";
import { getAchievementsTally } from "@mobile/engine/gameplay/achievements";
import { getAffinityTierGroups } from "@mobile/engine/gameplay/affinity";
import { listBundledCharacters } from "@mobile/engine/prompt/catalog";
import { effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { getZonedDateTimeParts } from "@mobile/engine/prompt/today";

const HEATMAP_WEEKS = 52;
const MS_PER_DAY = 86_400_000;

const RANGE_DAYS: Readonly<Record<StatsRange, number | null>> = {
  "30d": 30,
  "1y": 365,
  all: null,
};

interface TurnRow extends Record<string, unknown> {
  character_id: string;
  created_at: string;
}

interface GiftEventRow extends Record<string, unknown> {
  character_id: string;
  payload_json: string;
  created_at: string;
}

function parseGiftLiked(
  payloadJson: string,
  likedGifts: ReadonlySet<string> | undefined,
): boolean {
  try {
    const parsed = JSON.parse(payloadJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.liked === "boolean") {
        return rec.liked;
      }
      const giftId =
        typeof rec.gift_id === "string"
          ? rec.gift_id
          : typeof rec.gift === "string"
            ? rec.gift
            : null;
      if (giftId && likedGifts) {
        return likedGifts.has(giftId);
      }
    }
  } catch {
    // Malformed payload_json defaults to not liked.
  }
  return false;
}

interface CallRow extends Record<string, unknown> {
  character_id: string;
  seconds: number;
  created_at: string;
}

interface FirstRow extends Record<string, unknown> {
  character_id: string;
  first_at: string;
}

interface ZonedContact {
  characterId: string;
  kind: "turn" | "gift";
  liked: boolean;
  day: string;
  hour: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toZonedDayAndHour(iso: string, timeZone: string): { day: string; hour: number } | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const parts = getZonedDateTimeParts(new Date(ms), timeZone);
  return {
    day: `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`,
    hour: parts.hour,
  };
}

function addIsoDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

function diffIsoDays(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split("-").map(Number);
  const [ty, tm, td] = toIso.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / MS_PER_DAY);
}

function weekdayMondayZero(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  const sun0 = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return (sun0 + 6) % 7;
}

function computeVisits(daysSet: ReadonlySet<string>, today: string): {
  current: number;
  longest: number;
} {
  const sorted = Array.from(daysSet)
    .filter((d) => d <= today)
    .sort();

  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const day of sorted) {
    run = prev !== null && diffIsoDays(prev, day) === 1 ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = day;
  }

  let current = 0;
  let cursor = daysSet.has(today) ? today : addIsoDays(today, -1);
  while (daysSet.has(cursor)) {
    current += 1;
    cursor = addIsoDays(cursor, -1);
  }

  return { current, longest };
}

function countByHour(hours: readonly number[]): number[] {
  const buckets = new Array<number>(24).fill(0);
  for (const h of hours) {
    if (h >= 0 && h < 24) {
      buckets[h] += 1;
    }
  }
  return buckets;
}

/** Aggregates local user statistics over `range` (`"30d" | "1y" | "all"`). */
export function computeLocalStats(
  store: LocalStore,
  span: StatsRange = "all",
  deviceTimeZone?: string | null,
  now: Date = new Date(),
): Stats {
  const db = store.getDatabase();
  const timeZone = effectiveTimeZone(store.getProfile(), deviceTimeZone);
  const nowParts = getZonedDateTimeParts(now, timeZone);
  const today = `${nowParts.year}-${pad2(nowParts.month)}-${pad2(nowParts.day)}`;

  const idols = listBundledCharacters();
  const idolIds = idols.map((c) => c.id);
  const likedByCharacter = new Map<string, ReadonlySet<string>>();
  for (const c of idols) {
    likedByCharacter.set(c.id, new Set(c.liked_gifts));
  }

  const turnRows = db.all<TurnRow>(
    `SELECT c.character_id, m.created_at
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.role = 'user'`,
  );

  const giftRows = db.all<GiftEventRow>(
    `SELECT c.character_id, e.payload_json, e.created_at
     FROM conversation_events e
     JOIN conversations c ON c.id = e.conversation_id
     WHERE e.kind = 'gift'`,
  );

  const callRows = db.all<CallRow>(
    `SELECT l.character_id, l.seconds, l.created_at
     FROM local_call_log l
     WHERE l.conversation_id IS NULL
        OR EXISTS (SELECT 1 FROM conversations c WHERE c.id = l.conversation_id)`,
  );

  const firstRows = db.all<FirstRow>(
    `SELECT character_id, MIN(at) AS first_at FROM (
       SELECT c.character_id, m.created_at AS at
         FROM conversations c JOIN messages m ON m.conversation_id = c.id
       UNION ALL
       SELECT c.character_id, e.created_at AS at
         FROM conversations c JOIN conversation_events e ON e.conversation_id = c.id
       UNION ALL
       SELECT l.character_id, l.created_at AS at
         FROM local_call_log l
         WHERE l.conversation_id IS NULL
            OR EXISTS (SELECT 1 FROM conversations c WHERE c.id = l.conversation_id)
     ) GROUP BY character_id`,
  );

  const firstDayByCharacter = new Map<string, string>();
  for (const row of firstRows) {
    const zoned = toZonedDayAndHour(row.first_at, timeZone);
    if (zoned) {
      firstDayByCharacter.set(row.character_id, zoned.day);
    }
  }

  const contacts: ZonedContact[] = [];
  for (const row of turnRows) {
    const zoned = toZonedDayAndHour(row.created_at, timeZone);
    if (zoned) {
      contacts.push({
        characterId: row.character_id,
        kind: "turn",
        liked: false,
        day: zoned.day,
        hour: zoned.hour,
      });
    }
  }
  for (const row of giftRows) {
    const zoned = toZonedDayAndHour(row.created_at, timeZone);
    if (zoned) {
      const liked = parseGiftLiked(row.payload_json, likedByCharacter.get(row.character_id));
      contacts.push({
        characterId: row.character_id,
        kind: "gift",
        liked,
        day: zoned.day,
        hour: zoned.hour,
      });
    }
  }

  const perDay = new Map<string, number>();
  for (const contact of contacts) {
    perDay.set(contact.day, (perDay.get(contact.day) ?? 0) + 1);
  }

  const start = addIsoDays(today, -(weekdayMondayZero(today) + 7 * HEATMAP_WEEKS));
  const totalHeatmapDays = diffIsoDays(start, today) + 1;
  const counts: number[] = Array.from({ length: totalHeatmapDays }, (_, i) => {
    const day = addIsoDays(start, i);
    return perDay.get(day) ?? 0;
  });

  const firstSeenIso = store.getLocalPref("first_seen_at");
  const firstSeenDay =
    (firstSeenIso ? toZonedDayAndHour(firstSeenIso, timeZone)?.day : null) ?? today;
  let earliestDay = firstSeenDay;
  for (const charFirstDay of firstDayByCharacter.values()) {
    if (charFirstDay < earliestDay) {
      earliestDay = charFirstDay;
    }
  }
  const daysKnown = Math.max(1, diffIsoDays(earliestDay, today) + 1);

  const rangeDays = RANGE_DAYS[span];
  const since = rangeDays === null ? null : addIsoDays(today, -(rangeDays - 1));

  const withinContacts = contacts.filter((c) => since === null || c.day >= since);
  const withinCalls = callRows.filter((c) => {
    if (since === null) return true;
    const zoned = toZonedDayAndHour(c.created_at, timeZone);
    return zoned !== null && zoned.day >= since;
  });

  const turnsByChar = new Map<string, number>();
  let totalTurns = 0;
  const giftsGivenByChar = new Map<string, number>();
  let totalGiftsGiven = 0;
  let totalGiftsLiked = 0;

  for (const c of withinContacts) {
    if (c.kind === "turn") {
      totalTurns += 1;
      turnsByChar.set(c.characterId, (turnsByChar.get(c.characterId) ?? 0) + 1);
    } else {
      totalGiftsGiven += 1;
      if (c.liked) totalGiftsLiked += 1;
      giftsGivenByChar.set(c.characterId, (giftsGivenByChar.get(c.characterId) ?? 0) + 1);
    }
  }

  const callSecondsByChar = new Map<string, number>();
  let totalCallSeconds = 0;
  for (const call of withinCalls) {
    const secs = Number(call.seconds ?? 0);
    totalCallSeconds += secs;
    callSecondsByChar.set(
      call.character_id,
      (callSecondsByChar.get(call.character_id) ?? 0) + secs,
    );
  }

  const charactersInRange: CharacterInRange[] = [];
  for (const idolId of idolIds) {
    const firstDay = firstDayByCharacter.get(idolId);
    if (!firstDay) continue;
    charactersInRange.push({
      character_id: idolId,
      turns: turnsByChar.get(idolId) ?? 0,
      days_known: Math.max(1, diffIsoDays(firstDay, today) + 1),
      call_seconds: callSecondsByChar.get(idolId) ?? 0,
    });
  }

  let mostGiven = 0;
  for (const n of giftsGivenByChar.values()) {
    if (n > mostGiven) mostGiven = n;
  }
  let mostGifted: { character_id: string; given: number } | null = null;
  if (mostGiven > 0) {
    for (const idolId of idolIds) {
      if ((giftsGivenByChar.get(idolId) ?? 0) === mostGiven) {
        mostGifted = { character_id: idolId, given: mostGiven };
        break;
      }
    }
  }

  const range: InRange = {
    span,
    turns: totalTurns,
    by_hour: countByHour(withinContacts.map((c) => c.hour)),
    characters: charactersInRange,
    calls: {
      count: withinCalls.length,
      seconds: totalCallSeconds,
    },
    gifts: {
      given: totalGiftsGiven,
      liked: totalGiftsLiked,
      most: mostGifted,
    },
  };

  return {
    days_known: daysKnown,
    visits: computeVisits(new Set(perDay.keys()), today),
    all_hours: countByHour(contacts.map((c) => c.hour)),
    heatmap: {
      from: start,
      counts,
    },
    affinity: getAffinityTierGroups(store, idolIds, now),
    achievements: getAchievementsTally(store),
    range,
  };
}
