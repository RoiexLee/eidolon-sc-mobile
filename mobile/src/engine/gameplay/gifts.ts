// Local gifts, daily draws, backpack, giving, and reset cards engine ported from
// `backend/src/eidolon/gifts.py` and `backend/src/eidolon/gifts_api.py`.

import type {
  DrawResult,
  Drawn,
  GiftCharacter,
  GiftInfo,
  GiftState,
  Given,
  Owned,
  Resettable,
} from "@/lib/gifts";
import type { BundledCharacter, BundledGift } from "@mobile/engine/catalogTypes";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import {
  ensureGiftWalletInTx,
  getAllAchievementsInTx,
  recordAchievementProgressInTx,
} from "@mobile/engine/gameplay/achievements";
import {
  BELOW_TRUST,
  DRAW_ODDS,
  MAX_DRAWS,
  nextBeijingMidnight,
  readAffinityInTx,
  receiveGiftAffinityInTx,
  resetLowAffinitiesInTx,
} from "@mobile/engine/gameplay/affinity";
import { isCharacterInHerCycleDaysInTx } from "@mobile/engine/gameplay/cycles";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
} from "@mobile/engine/prompt/catalog";

export class NoDrawsError extends Error {
  constructor() {
    super("没有抽奖次数了");
    this.name = "NoDrawsError";
  }
}

export class NoneLeftError extends Error {
  constructor() {
    super("已经没有了");
    this.name = "NoneLeftError";
  }
}

export class NoResetCardsError extends Error {
  constructor() {
    super("没有重置卡了");
    this.name = "NoResetCardsError";
  }
}

export class NoOneToResetError extends Error {
  constructor() {
    super("现在没有低于信任的角色");
    this.name = "NoOneToResetError";
  }
}

export class NoSuchCharacterError extends Error {
  constructor() {
    super("角色不存在");
    this.name = "NoSuchCharacterError";
  }
}

export interface ResetResult {
  brought_back: string[];
  reset_cards: number;
}

interface InventoryRow extends Record<string, unknown> {
  gift_id: string;
  count: number;
}

function getBundledGifts(): BundledGift[] {
  return getPublicCatalog().gifts ?? [];
}

function defaultRandomInt(max: number): number {
  return Math.floor(Math.random() * max);
}

/** Public gift catalog (`GET /api/gifts/catalog`), omitting hidden `warm` and `image_uri`. */
export function getGiftCatalogInfo(): GiftInfo[] {
  return getBundledGifts().map((g) => ({
    id: g.id,
    name: g.name,
    category: g.category,
    rarity: g.rarity,
    retired: g.retired,
  }));
}

/**
 * Reads complete gift wallet, backpack, character affinities, and global achievements
 * (`GET /api/gifts`), crediting any pending Beijing-midnight daily draws first.
 */
export async function getGiftsState(
  store: LocalStore,
  characters?: readonly BundledCharacter[],
  now: Date = new Date(),
): Promise<GiftState> {
  const idols = characters ?? listBundledCharacters();
  const catalog = getBundledGifts();

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const wallet = ensureGiftWalletInTx(db, now);

      const invRows = db.all<InventoryRow>(
        `SELECT gift_id, count FROM gift_inventory WHERE count > 0`,
      );
      const held = new Map<string, number>();
      for (const row of invRows) {
        held.set(row.gift_id, Number(row.count));
      }

      const backpack: Owned[] = [];
      for (const gift of catalog) {
        const count = held.get(gift.id);
        if (count && count > 0) {
          backpack.push({ gift_id: gift.id, count });
        }
      }

      const giftCharacters: GiftCharacter[] = [];
      const resettable: Resettable[] = [];
      for (const char of idols) {
        const status = readAffinityInTx(db, char.id, now);
        giftCharacters.push({
          id: char.id,
          tier: status.tier,
          cooling: status.cooling,
          cooldown_until: status.cooldown_until,
        });
        if (BELOW_TRUST.has(status.tier)) {
          resettable.push({
            id: char.id,
            tier: status.tier,
            cooling: status.cooling,
          });
        }
      }

      return {
        open: true,
        draws: wallet.draws,
        max_draws: MAX_DRAWS,
        backpack,
        reset_cards: wallet.reset_cards,
        next_draw_at: nextBeijingMidnight(now).toISOString(),
        resettable,
        characters: giftCharacters,
        achievements: getAllAchievementsInTx(db),
        rewarded_at: wallet.rewarded_at,
      };
    }),
  );
}

function drawOne(
  catalog: readonly BundledGift[],
  randomInt: (max: number) => number,
): Drawn {
  const roll = randomInt(100);
  let cumulative = 0;
  let pickedKind: "reset_card" | "common" | "uncommon" | "rare" = "common";
  for (const [kind, weight] of DRAW_ODDS) {
    cumulative += weight;
    if (roll < cumulative) {
      pickedKind = kind;
      break;
    }
  }

  if (pickedKind === "reset_card") {
    return { kind: "reset_card" };
  }

  const pool = catalog.filter((g) => g.rarity === pickedKind && !g.retired);
  const fallbackPool = pool.length > 0 ? pool : catalog.filter((g) => !g.retired);
  const chosen = fallbackPool[randomInt(fallbackPool.length)];
  return { kind: "gift", gift_id: chosen.id };
}

/** Draws once or all available chances (`POST /api/gifts/draws`), updating `draws` achievement. */
export async function drawGifts(
  store: LocalStore,
  all: boolean,
  opts: { now?: Date; randomInt?: (max: number) => number } = {},
): Promise<DrawResult> {
  const now = opts.now ?? new Date();
  const randomInt = opts.randomInt ?? defaultRandomInt;
  const catalog = getBundledGifts();

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const wallet = ensureGiftWalletInTx(db, now);
      if (wallet.draws <= 0) {
        throw new NoDrawsError();
      }

      const times = all ? wallet.draws : 1;
      const drawn: Drawn[] = [];
      for (let i = 0; i < times; i += 1) {
        const item = drawOne(catalog, randomInt);
        drawn.push(item);
        if (item.kind === "reset_card") {
          db.run(`UPDATE gift_wallet SET reset_cards = reset_cards + 1 WHERE id = 1`);
        } else {
          db.run(
            `INSERT INTO gift_inventory (gift_id, count) VALUES (?, 1)
             ON CONFLICT(gift_id) DO UPDATE SET count = count + 1`,
            [item.gift_id],
          );
        }
      }

      const remainingBeforeReward = wallet.draws - drawn.length;
      db.run(`UPDATE gift_wallet SET draws = ? WHERE id = 1`, [remainingBeforeReward]);

      const rewarded = recordAchievementProgressInTx(db, {
        characterId: null,
        now,
        draws: drawn.length,
      });

      const finalWallet = db.get<{ draws: number }>(
        `SELECT draws FROM gift_wallet WHERE id = 1`,
      );
      return {
        drawn,
        draws: Number(finalWallet?.draws ?? remainingBeforeReward),
        rewarded,
      };
    }),
  );
}

function getOrCreateActiveConversationIdInTx(
  db: SqlDatabase,
  characterId: string,
  nowIso: string,
  createId: () => string,
): string {
  const latest = db.get<{ id: string; ended: number }>(
    `SELECT id, ended FROM conversations
     WHERE character_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
    [characterId],
  );

  if (latest && !latest.ended) {
    const endedEvent = db.get<{ found: number }>(
      `SELECT 1 AS found FROM conversation_events
       WHERE conversation_id = ? AND kind = 'ended'
       LIMIT 1`,
      [latest.id],
    );
    if (!endedEvent) {
      return latest.id;
    }
  }

  const id = createId();
  db.run(
    `INSERT INTO conversations (id, character_id, title, ended, created_at, updated_at)
     VALUES (?, ?, NULL, 0, ?, ?)`,
    [id, characterId, nowIso, nowIso],
  );
  return id;
}

let giftConvSeq = 0;
function nextGiftConversationId(): string {
  giftConvSeq = (giftConvSeq + 1) & 0xffff;
  const timePart = Date.now().toString(16).padStart(11, "0");
  const seqPart = giftConvSeq.toString(16).padStart(4, "0");
  let randPart = "";
  for (let i = 0; i < 16; i += 1) {
    randPart += Math.floor(Math.random() * 16).toString(16);
  }
  return `${timePart}${seqPart}${randPart}`;
}

/**
 * Gives one unit of `giftId` to `characterId` (`POST /api/characters/:id/gifts`):
 * deducts inventory, logs `gift_history`, boosts affinity, records a `gift` conversation event
 * in her current (or newly opened) conversation, and advances `gifts` + `tier` achievements.
 */
export async function giveGift(
  store: LocalStore,
  characterId: string,
  giftId: string,
  opts: { deviceTimeZone?: string | null; now?: Date } = {},
): Promise<Given> {
  const character = getBundledCharacter(characterId);
  if (!character) {
    throw new NoSuchCharacterError();
  }
  const gift = getBundledGifts().find((g) => g.id === giftId);
  if (!gift) {
    throw new NoneLeftError();
  }

  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const dec = db.run(
        `UPDATE gift_inventory SET count = count - 1
         WHERE gift_id = ? AND count > 0`,
        [giftId],
      );
      if (dec.changes === 0) {
        throw new NoneLeftError();
      }

      const leftRow = db.get<{ count: number }>(
        `SELECT count FROM gift_inventory WHERE gift_id = ?`,
        [giftId],
      );
      const left = Number(leftRow?.count ?? 0);

      db.run(
        `INSERT INTO gift_history (character_id, gift_id, created_at)
         VALUES (?, ?, ?)`,
        [characterId, giftId, nowIso],
      );

      const liked = character.liked_gifts.includes(giftId);
      const warmed =
        gift.warm &&
        isCharacterInHerCycleDaysInTx(store, characterId, opts.deviceTimeZone, now);

      const { change, status } = receiveGiftAffinityInTx(
        db,
        characterId,
        gift.rarity,
        liked,
        warmed,
        now,
      );

      const conversationId = getOrCreateActiveConversationIdInTx(
        db,
        characterId,
        nowIso,
        nextGiftConversationId,
      );

      db.run(
        `INSERT INTO conversation_events (conversation_id, kind, payload_json, created_at)
         VALUES (?, 'gift', ?, ?)`,
        [
          conversationId,
          JSON.stringify({
            gift_id: gift.id,
            gift_name: gift.name,
            liked,
            affinity: change,
          }),
          nowIso,
        ],
      );
      db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, [
        nowIso,
        conversationId,
      ]);

      const rewarded = recordAchievementProgressInTx(db, {
        characterId,
        now,
        gifts: 1,
        tier: status.tier,
      });

      return {
        conversation_id: conversationId,
        change,
        affinity: {
          tier: status.tier,
          cooldown_until: status.cooldown_until,
          cooling: status.cooling,
        },
        left,
        rewarded,
      };
    }),
  );
}

/** Spends one reset card to restore every character below `trust` back to `trust` (`POST /api/gifts/resets`). */
export async function useResetCard(
  store: LocalStore,
  opts: { now?: Date } = {},
): Promise<ResetResult> {
  const now = opts.now ?? new Date();
  const idolIds = listBundledCharacters().map((c) => c.id);

  return store.enqueueWrite(() =>
    store.getDatabase().transaction(() => {
      const db = store.getDatabase();
      const wallet = ensureGiftWalletInTx(db, now);
      if (wallet.reset_cards <= 0) {
        throw new NoResetCardsError();
      }

      const broughtBack = resetLowAffinitiesInTx(db, idolIds, now);
      if (broughtBack.length === 0) {
        throw new NoOneToResetError();
      }

      const nextCards = wallet.reset_cards - 1;
      db.run(`UPDATE gift_wallet SET reset_cards = ? WHERE id = 1`, [nextCards]);

      return {
        brought_back: broughtBack,
        reset_cards: nextCards,
      };
    }),
  );
}
