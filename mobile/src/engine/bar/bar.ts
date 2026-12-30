// Local VA-283 bar engine faithfully ported from upstream
// `backend/src/eidolon/bar.py`, `bar_rules.py`, `bar_prompt.py`, `bar_reply.py`,
// `bar_lines.py`, and `drink_catalog.py`.
//
// Strictly matches frontend REST & SSE contracts (`BarState`, `Drink`, `ServedBody`, `VisitEvent`)
// while persisting active visits and completed visit history in SQLite `bar_visits` / `bar_history`
// and settling daily rewards into `character_affinity` and `gift_wallet`.

import type { BarState, Drink, DrinkFlavor, DrinkKind } from "@/lib/api";
import type { ServedBody } from "@/lib/barMixer";
import type { VisitEvent, VisitLine, VisitRewarded } from "@/lib/barVisit";
import type { Emotion } from "@/lib/standAnimations";
import type { Job } from "@/lib/schedule";
import type {
  BundledBarEmotion,
  BundledBarLine,
  BundledBarLines,
  BundledBarMood,
  BundledBarOrderPhrasing,
  BundledBarReactionTier,
  BundledBarTolerance,
  BundledBarTopic,
  BundledBarVisits,
  BundledCharacter,
  BundledDrink,
  BundledWorld,
} from "@mobile/engine/catalogTypes";
import {
  getBundledBarLines,
  getBundledBarVisits,
  getPublicCatalog,
  listBundledCharacters,
  listBundledDrinks,
} from "@mobile/engine/catalog";
import type { LocalStore } from "@mobile/engine/db/store";
import type { SqlDatabase } from "@mobile/engine/db/types";
import { buildAffinityPromptLines } from "@mobile/engine/enhancement/affinityJudge";
import { ensureGiftWalletInTx } from "@mobile/engine/gameplay/achievements";
import {
  adjustAffinityInTx,
  beijingDayOf,
  MAX_DRAWS,
  readAffinityInTx,
} from "@mobile/engine/gameplay/affinity";
import { streamLlmChat } from "@mobile/engine/llm/client";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmMessage,
} from "@mobile/engine/llm/types";
import { buildProducerPrompt, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import { herBirthdayLine, todayLines, tokyoDate } from "@mobile/engine/prompt/today";
import { buildWorldPrompt } from "@mobile/engine/prompt/world";
import { isJobDone, localNowInZone } from "@mobile/engine/schedule/schedule";

// ---------------------------------------------------------------------------
// Constants (matching backend/src/eidolon/bar.py, bar_rules.py, drink_catalog.py, affinity.py)
// ---------------------------------------------------------------------------

export const BAR_MAX_PARTS = 20;
export const BAR_ATTEMPTS = 2;
export const BAR_IDLE_MS = 30 * 60 * 1000;
export const BAR_NOVICE_VISITS = 3;
export const BAR_RECENT_VISITS = 3;
export const BAR_REGULAR_VISITS = 5;
export const BAR_LONG_AGO_MS = 14 * 24 * 60 * 60 * 1000;
export const BAR_MAX_FACTS = 3;

export const BAR_FAILED_MESSAGE = "出了点问题，这次光顾没能接着写下去，请稍后再来";

export const BAR_SERVED_AFFINITY_STEPS: Readonly<Record<BundledBarReactionTier, number>> = {
  best: 0.5,
  right: 0.4,
  wrong: 0.1,
};
export const BAR_RIGHT_WITH_NO_BEST_STEP = 0.5;

export type BarBucket = "favorite" | "liking" | "whim";
export type BarCondition = "flavor" | "kind" | "ice" | "big" | "no_alcohol";
export type BarWrongReason =
  | "disliked"
  | "alcohol"
  | "not_usual"
  | "flavor_only"
  | "kind_only"
  | "off";

const BUCKETS: ReadonlyArray<readonly [BarBucket, number]> = [
  ["favorite", 45],
  ["liking", 35],
  ["whim", 20],
];

const PHRASINGS: ReadonlyArray<readonly [BundledBarOrderPhrasing, number]> = [
  ["name", 40],
  ["name_big", 7],
  ["flavor", 12],
  ["kind", 12],
  ["conditions", 8],
  ["analogy", 8],
  ["my_favorite", 4],
  ["your_call", 4],
  ["usual", 5],
];

const NAMING_PHRASINGS: ReadonlySet<BundledBarOrderPhrasing> = new Set([
  "name",
  "name_big",
]);

const NO_ALCOHOL_PROBABILITY: Readonly<Record<BundledBarTolerance, number>> = {
  weak: 40,
  medium: 10,
  strong: 0,
};

export const BAR_DRUNK_AT: Readonly<Record<BundledBarTolerance, number>> = {
  weak: 8,
  medium: 14,
  strong: 20,
};

const CUPS_TABLE: ReadonlyArray<readonly [number, number]> = [
  [1, 20],
  [2, 60],
  [3, 20],
];

const EXTRAS: readonly BarCondition[] = ["ice", "big", "no_alcohol"];

const FLAVORS_ZH: Readonly<Record<DrinkFlavor, string>> = {
  sweet: "甜",
  bitter: "苦",
  sour: "酸",
  spicy: "辣",
  bubbly: "发泡",
};

const KINDS_ZH: Readonly<Record<DrinkKind, string>> = {
  girly: "女性化",
  manly: "男性化",
  classic: "经典",
  classy: "时尚",
  promo: "宣传",
};

const FLAVORS_JA: Readonly<Record<DrinkFlavor, string>> = {
  sweet: "甘いの",
  bitter: "苦いの",
  sour: "酸っぱいの",
  spicy: "辛いの",
  bubbly: "シュワシュワの",
};

const KINDS_JA: Readonly<Record<DrinkKind, string>> = {
  girly: "かわいい系の",
  manly: "男らしいの",
  classic: "定番の",
  classy: "おしゃれなの",
  promo: "キャンペーンの",
};

const EXTRAS_SAID: Readonly<Record<"ice" | "big" | "no_alcohol", readonly [string, string]>> = {
  ice: ["加冰", "氷入り"],
  big: ["大杯", "大きいサイズ"],
  no_alcohol: ["不要酒精", "アルコール抜き"],
};

const MEMO_HEADS: Partial<Record<BundledBarOrderPhrasing, string>> = {
  my_favorite: "她要她喜欢的",
  your_call: "她让我拿主意",
  usual: "她要上次那款",
};

const VALID_EMOTIONS: ReadonlySet<string> = new Set<Emotion>([
  "calm",
  "happy",
  "shy",
  "surprised",
  "sad",
  "angry",
  "thinking",
]);

const TOLERANCES_ZH: Readonly<Record<BundledBarTolerance, string>> = {
  weak: "不太能喝",
  medium: "一般",
  strong: "很能喝",
};

const MOODS_ZH: Readonly<Record<BundledBarMood, string>> = {
  happy: "开心",
  annoyed: "烦躁",
  tired: "疲惫",
  down: "低落",
  calm: "平静",
};

const TIERS_ZH: Readonly<Record<BundledBarReactionTier, string>> = {
  best: "上得最好",
  right: "上对了",
  wrong: "上错了",
};

const PHRASING_GUIDES: Readonly<Record<BundledBarOrderPhrasing, string>> = {
  name: "直接说出饮品的名字。",
  name_big: "直接说出饮品的名字，并说要大杯。",
  flavor: "只说想要什么口味的，不说是哪一款。",
  kind: "只说想要哪一类的，可以绕着说（比如想要「烈一点的」就是男性化），不说是哪一款。",
  conditions: "把下面这几个条件一起说出来，不说是哪一款。",
  analogy:
    '照这款饮品的描述，用你自己的话打个比方，让制作人猜是哪一款；不要照抄描述。比方整个写在标 order="true" 的那一两句里，不拆到铺垫里。',
  my_favorite: "让制作人上一杯你喜欢的，不说是哪一款，看制作人记不记得你的口味。",
  your_call: "让制作人帮你拿主意，不说想要什么。",
  usual: "说要「老样子」，也就是上次来时喝的那款，不说是哪一款。",
};

const WRONG_GUIDES: Readonly<Record<Exclude<BarWrongReason, "disliked" | "alcohol">, string>> = {
  not_usual: "错在哪：你要的是老样子，这杯不是上次那款。",
  flavor_only: "错在哪：口味对了，种类不对。",
  kind_only: "错在哪：种类对了，口味不对。",
  off: "错在哪：不是你要的，完全不对。",
};

const DRAFT_MARKER =
  "<!-- 人设草稿：由后台模型根据剧情生成，尚未校对。校对完成后删除这一行。 -->";

const PROMPT_IF = `\
# 这里是 VA-283
这是一个 IF 的故事：所有人都已经到了能喝酒的年纪；除此之外你还是你，仍是 283 事务所的偶像，制作人仍是你的制作人。制作人下班以后在一家叫「VA-283」的小酒吧当酒保，你今晚来店里光顾，就是来找制作人的。
- 不提你或别人的具体年龄，也不讨论「其实还没成年」之类的话；不解释制作人为什么在这里当酒保。
- 喝醉了也只是话多、犯困、情绪起伏、说说心里话，不往暧昧和色情的方向走。人设里不该说的话照旧不说。
- 你不知道你们在别处聊过什么；这里只有今晚店里的事，和你记得的以前来店里的事。`;

const PROMPT_WRITING = `\
# 一次光顾怎么写
你来写你和制作人的台词，制作人是酒保。每次只写最后一条消息要你写的那几段，写完就停，等制作人下一步。
- 进门：5 到 7 句。按你来过几次打招呼，用来意定下心情，来意可以先只露一半；今天是你自己或组合伙伴的生日的话，在这里提一句；别人的生日和节日不用特意提，制作人说起再接。
- 点单：先铺垫 1 到 2 句，然后照点单卡说出你要什么。说出点单的那一两句标上 order="true"，放在这次输出的最后；要什么只在这一两句里说：铺垫只说想来一杯、说说心情，不先说这一杯想要什么样的。点单卡上的条件一个不漏，没有的一个不加：卡上没写的，就不说加冰、大杯、什么口味或不要酒精（打比方照描述说，不算加条件）。
- 上酒后的反应：2 到 4 句，照给你的判定写；上得对不对由判定说了算，不要自己判断。上错了抱怨几句就照常往下聊，不要求重做。
- 闲聊：8 到 12 句，围着话题聊，来意也往深里说一点；最后一杯后的闲聊短一些，4 到 6 句。
- 告别：2 到 4 句，收住来意，心情比进门时有了变化，用一句话带出这次喝得怎么样，可以说下次再来。
- 句数是你和制作人合计的。制作人是在和你聊天：进门、反应和告别里都有他一两句；闲聊里你们一来一回，他接话、追问、说说自己的看法和今天的小事，占三到四成，不要连着好几句都是你在说。他不替你挑饮品、不提议你点什么，只说中文。
- 不写选项，不替制作人做决定，也不写制作人调酒、上酒：那由制作人自己来。
- 今天、今晚的小事和心情可以即兴；过去的经历，家人、组合伙伴和别的偶像的名字、关系和设定，只用人设和「角色资料」里有的，没有的就说得笼统些，不编具体的名字和事件。`;

const PROMPT_FORMAT = `\
# 输出格式
每句台词一组。你的台词用日语，后面附中文字幕，并标上说这句时的表情；制作人的台词只写中文：
<her emotion="happy"><ja>日语台词</ja><zh>中文字幕</zh></her>
<producer>制作人的台词</producer>
<her emotion="calm" order="true"><ja>点单的那句</ja><zh>它的中文字幕</zh></her>
- 表情只能是 calm、happy、shy、surprised、sad、angry、thinking 之一。
- 中文字幕照日语台词完整译出，不增不减；日语台词里不夹英文。
- 饮品的名字在日语台词里用日文名，在中文字幕里用英文原名，不要翻译。
- 制作人的台词只用中文写，前面都是日语也一样；不写日语，不套 <ja>、<zh>，不加引号。
- 除了这些标签和标签里的内容，不要输出任何其他文字，也不要写动作和旁白。`;

const PROMPT_CHINESE_REMINDER = "制作人的台词只写中文。";

// ---------------------------------------------------------------------------
// HTTP-mapped Errors (matching backend/src/eidolon/bar_api.py)
// ---------------------------------------------------------------------------

export class BarHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BarHttpError";
    this.status = status;
    this.code = code;
  }
}

export class BarClosedError extends BarHttpError {
  constructor() {
    super(409, "bar_closed", "酒吧暂时没有开放");
    this.name = "BarClosedError";
  }
}

export class VisitGoneError extends BarHttpError {
  constructor() {
    super(410, "visit_gone", "这次光顾已经结束了");
    this.name = "VisitGoneError";
  }
}

export class NotWaitingError extends BarHttpError {
  constructor() {
    super(409, "not_waiting", "她还没在等这一杯");
    this.name = "NotWaitingError";
  }
}

export class NotFailedError extends BarHttpError {
  constructor() {
    super(409, "not_failed", "现在没有要再试的");
    this.name = "NotFailedError";
  }
}

export class BrokenDrinkError extends BarHttpError {
  constructor(message = "调坏了，不能上") {
    super(422, "broken_drink", message);
    this.name = "BrokenDrinkError";
  }
}

class UnwrittenCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnwrittenCallError";
  }
}

// ---------------------------------------------------------------------------
// Public Domain Types
// ---------------------------------------------------------------------------

export interface ServedDrink {
  drink: BundledDrink;
  big: boolean;
  karmotrine: number;
  alcoholic: boolean;
}

export interface BarReason {
  id: string;
  note: string;
  mood: BundledBarMood | null;
  job: boolean;
}

export interface BarKnown {
  novice: boolean;
  usual: string[];
}

export interface BarOrder {
  target: BundledDrink;
  phrasing: BundledBarOrderPhrasing;
  said: BarCondition[];
  usual: string[];
}

export interface BarServing {
  order: BarOrder;
  served: ServedDrink;
  tier: BundledBarReactionTier;
  wrong: BarWrongReason | null;
}

export interface BarHad {
  target: string;
  phrasing: BundledBarOrderPhrasing;
  served: string;
  big: boolean;
  tier: BundledBarReactionTier;
}

export interface BarRemembered {
  visits: number;
  lastLeftAt: string | null;
  lastOrders: BarHad[];
  lastDrunk: boolean;
}

export interface ParsedBarLine {
  speaker: "her" | "producer";
  zh: string;
  ja: string;
  emotion: BundledBarEmotion;
  order: boolean;
}

export interface BarLlmOptions {
  llmConfig?: LlmEndpointConfig | null;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface StartBarVisitParams extends BarLlmOptions {
  store: LocalStore;
  now?: Date;
  deviceTimeZone?: string | null;
  randomInt?: (bound: number) => number;
  drinks?: readonly BundledDrink[];
  barLines?: BundledBarLines;
  barVisits?: BundledBarVisits;
  characters?: readonly BundledCharacter[];
  world?: BundledWorld;
}

export interface ServeBarDrinkParams extends BarLlmOptions {
  store: LocalStore;
  visitId: string;
  served: ServedBody;
  now?: Date;
  randomInt?: (bound: number) => number;
  drinks?: readonly BundledDrink[];
  barLines?: BundledBarLines;
  characters?: readonly BundledCharacter[];
}

export interface RetryBarTurnParams extends BarLlmOptions {
  store: LocalStore;
  visitId: string;
  now?: Date;
  randomInt?: (bound: number) => number;
  drinks?: readonly BundledDrink[];
  barLines?: BundledBarLines;
  characters?: readonly BundledCharacter[];
}

// ---------------------------------------------------------------------------
// Persisted state_json format in SQLite `bar_visits`
// ---------------------------------------------------------------------------

interface SerializedOrder {
  target_id: string;
  phrasing: BundledBarOrderPhrasing;
  said: BarCondition[];
  usual: string[];
}

interface SerializedServing {
  order: SerializedOrder;
  drink_id: string;
  big: boolean;
  karmotrine: number;
  tier: BundledBarReactionTier;
  wrong: BarWrongReason | null;
}

type VisitStep = "writing" | "waiting" | "failed" | "done";

interface PersistedVisitState {
  version: 1;
  status: VisitStep;
  entered_at: string;
  entered_on: string;
  touched_at: string;
  left_at: string | null;
  reason: BarReason;
  topic: { id: string; note: string };
  cups: number;
  known: BarKnown;
  shared_prompt: string;
  visit_prompt: string;
  orders: SerializedOrder[];
  servings: SerializedServing[];
  written: Array<[string, ParsedBarLine[]]>;
  drunk: boolean;
  asking: string;
  had_orders?: BarHad[];
}

interface BarVisitRow extends Record<string, unknown> {
  id: string;
  character_id: string;
  state_json: string;
  served_count: number;
  rewarded: number;
  created_at: string;
  updated_at: string;
}

interface BarHistoryRow extends Record<string, unknown> {
  id: number;
  character_id: string;
  date_key: string;
  created_at: string;
}

// Per-database in-memory registry of visit-scoped LLM keys (never persisted to SQLite).
const visitLlmByDb = new WeakMap<SqlDatabase, Map<string, LlmEndpointConfig>>();

function getVisitLlmMap(db: SqlDatabase): Map<string, LlmEndpointConfig> {
  let map = visitLlmByDb.get(db);
  if (!map) {
    map = new Map<string, LlmEndpointConfig>();
    visitLlmByDb.set(db, map);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Pure helpers: RNG, SHA-256 deterministic day selection, ID generation
// ---------------------------------------------------------------------------

function defaultRandomInt(bound: number): number {
  if (bound <= 1) return 0;
  return Math.floor(Math.random() * bound);
}

function generateVisitId(): string {
  const bytes = new Uint8Array(16);
  const cryptoApi = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } })
    .crypto;
  if (cryptoApi?.getRandomValues) {
    cryptoApi.getRandomValues(bytes);
  } else {
    const t = Date.now();
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = ((Math.random() * 256) ^ (t >>> ((i % 4) * 8))) & 0xff;
    }
  }
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += alphabet[bytes[i] & 63];
  }
  return `bar_${Date.now().toString(36)}_${out}`;
}

// Pure JS SHA-256 (first 8 bytes big-endian mod N), matching Python `hashlib.sha256` on Hermes & Node.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.codePointAt(i) ?? 0;
    if (cp > 0xffff) i += 1;
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(bytes);
}

function sha256First8Bytes(input: string): [number, number] {
  const msg = utf8Bytes(input);
  const bitLen = msg.length * 8;
  const paddedLen = Math.ceil((msg.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1];
}

function ofTheDayIndex(userId: string, todayYmd: string, count: number): number {
  if (count <= 1) return 0;
  const [hi, lo] = sha256First8Bytes(`${userId}/${todayYmd}`);
  const big = (BigInt(hi) << 32n) | BigInt(lo);
  return Number(big % BigInt(count));
}

function drawWeightedIndex(
  table: ReadonlyArray<readonly [unknown, number]>,
  randomInt: (bound: number) => number,
): number {
  const total = table.reduce((sum, [, weight]) => sum + weight, 0);
  const roll = randomInt(total);
  let upto = 0;
  for (let i = 0; i < table.length; i += 1) {
    upto += table[i][1];
    if (roll < upto) return i;
  }
  return table.length - 1;
}

// ---------------------------------------------------------------------------
// Drink Catalog & Matching (matching backend/src/eidolon/drink_catalog.py)
// ---------------------------------------------------------------------------

/** Formats a bundled drink for `GET /api/bar` (omitting `name_ja` and mixed recipe descriptions). */
export function toApiDrink(drink: BundledDrink): Drink {
  if (drink.method === "bottle") {
    return {
      id: drink.id,
      name: drink.name,
      short_name: drink.short_name,
      flavor: drink.flavor,
      kind: drink.kind,
      method: "bottle",
      description: drink.description,
      karmotrine: drink.karmotrine,
    };
  }
  return {
    id: drink.id,
    name: drink.name,
    short_name: drink.short_name,
    flavor: drink.flavor,
    kind: drink.kind,
    method: drink.method,
    adelhyde: drink.adelhyde,
    bronson_extract: drink.bronson_extract,
    powdered_delta: drink.powdered_delta,
    flanergide: drink.flanergide,
    karmotrine: drink.karmotrine,
    ice: drink.ice,
    aged: drink.aged,
    big: drink.big,
    page: drink.page ?? null,
  };
}

export function listApiDrinks(drinks: readonly BundledDrink[] = listBundledDrinks()): Drink[] {
  return drinks.map(toApiDrink);
}

function isNonNegativeWhole(n: unknown): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= 0;
}

/**
 * Matches what the bar counter holds (`ServedBody`) against the bundled drink catalog.
 * Returns `null` if broken (invalid input, total parts > 20, unknown bottle, or no recipe match).
 */
export function matchServedDrink(
  served: ServedBody,
  drinks: readonly BundledDrink[] = listBundledDrinks(),
): ServedDrink | null {
  if (!served || typeof served !== "object") return null;

  if (served.method === "bottle") {
    if (typeof served.bottle !== "string" || !served.bottle) return null;
    const found = drinks.find((d) => d.id === served.bottle && d.method === "bottle");
    if (!found || found.method !== "bottle") return null;
    return {
      drink: found,
      big: false,
      karmotrine: found.karmotrine,
      alcoholic: found.karmotrine > 0,
    };
  }

  if (served.method !== "mix" && served.method !== "blend") return null;
  if ("bottle" in served && (served as { bottle?: unknown }).bottle != null) return null;

  const { adelhyde, bronson_extract, powdered_delta, flanergide, karmotrine, ice, aged, method } =
    served;

  if (
    !isNonNegativeWhole(adelhyde) ||
    !isNonNegativeWhole(bronson_extract) ||
    !isNonNegativeWhole(powdered_delta) ||
    !isNonNegativeWhole(flanergide) ||
    !isNonNegativeWhole(karmotrine) ||
    typeof ice !== "boolean" ||
    typeof aged !== "boolean"
  ) {
    return null;
  }

  const totalParts = adelhyde + bronson_extract + powdered_delta + flanergide + karmotrine;
  if (totalParts > BAR_MAX_PARTS) return null;

  for (const drink of drinks) {
    if (drink.method === "bottle") continue;
    if (drink.method !== method || drink.ice !== ice || drink.aged !== aged) continue;
    const scales = drink.big ? [1] : [1, 2];
    for (const scale of scales) {
      if (
        drink.adelhyde * scale === adelhyde &&
        drink.bronson_extract * scale === bronson_extract &&
        drink.powdered_delta * scale === powdered_delta &&
        drink.flanergide * scale === flanergide &&
        (drink.karmotrine === "optional" || drink.karmotrine * scale === karmotrine)
      ) {
        return {
          drink,
          big: scale === 2,
          karmotrine,
          alcoholic: karmotrine > 0,
        };
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Order Drawing, Judging, Sobriety & Memo Rules (matching backend/src/eidolon/bar_rules.py)
// ---------------------------------------------------------------------------

function canDouble(drink: BundledDrink): boolean {
  return drink.method !== "bottle" && !drink.big;
}

function drinkExtras(drink: BundledDrink): BarCondition[] {
  const can: Record<"ice" | "big" | "no_alcohol", boolean> = {
    ice: drink.method !== "bottle" && drink.ice,
    big: canDouble(drink),
    no_alcohol:
      drink.method === "bottle"
        ? drink.karmotrine === 0
        : drink.karmotrine === "optional" || drink.karmotrine === 0,
  };
  return EXTRAS.filter((c) => can[c as "ice" | "big" | "no_alcohol"]);
}

function buildBuckets(
  character: BundledCharacter,
  drinks: readonly BundledDrink[],
): Record<BarBucket, BundledDrink[]> {
  const disliked = character.bar_disliked_flavor ?? null;
  const flavors = new Set(character.bar_flavors ?? []);
  const kind = character.bar_kind ?? null;
  const favorites = new Set(character.bar_favorites ?? []);

  const allowed = drinks.filter((d) => d.flavor !== disliked);
  return {
    favorite: allowed.filter((d) => favorites.has(d.id)),
    liking: allowed.filter(
      (d) => !favorites.has(d.id) && (flavors.has(d.flavor) || (kind !== null && d.kind === kind)),
    ),
    whim: allowed,
  };
}

function pickTarget(
  buckets: Record<BarBucket, BundledDrink[]>,
  randomInt: (bound: number) => number,
  ordered: readonly string[],
  avoiding: ReadonlySet<string>,
): { target: BundledDrink; bucket: BarBucket } {
  const orderedSet = new Set(ordered);
  const start = drawWeightedIndex(BUCKETS, randomInt);
  for (const avoid of [avoiding, new Set<string>()]) {
    for (let i = start; i < BUCKETS.length; i += 1) {
      const bucket = BUCKETS[i][0];
      const left = buckets[bucket].filter((d) => !orderedSet.has(d.id) && !avoid.has(d.id));
      if (left.length > 0) {
        return { target: left[randomInt(left.length)], bucket };
      }
    }
  }
  // Fallback if all buckets from `start` onwards were exhausted.
  for (let i = 0; i < start; i += 1) {
    const bucket = BUCKETS[i][0];
    const left = buckets[bucket].filter((d) => !orderedSet.has(d.id));
    if (left.length > 0) {
      return { target: left[randomInt(left.length)], bucket };
    }
  }
  throw new Error("没有可点选的饮品");
}

function drawConditions(
  target: BundledDrink,
  randomInt: (bound: number) => number,
): BarCondition[] {
  const flavorOrKind: BarCondition = randomInt(2) === 0 ? "flavor" : "kind";
  const left = [...drinkExtras(target)];
  const count = left.length > 1 ? 1 + randomInt(2) : 1;
  const picked = new Set<BarCondition>();
  for (let i = 0; i < count && left.length > 0; i += 1) {
    const idx = randomInt(left.length);
    picked.add(left.splice(idx, 1)[0]);
  }
  return [flavorOrKind, ...EXTRAS.filter((c) => picked.has(c))];
}

function wantsWithoutAlcohol(
  character: BundledCharacter,
  target: BundledDrink,
  randomInt: (bound: number) => number,
): boolean {
  const tolerance = character.bar_tolerance;
  const percent = tolerance ? (NO_ALCOHOL_PROBABILITY[tolerance] ?? 0) : 0;
  if (target.method === "bottle" || target.karmotrine !== "optional" || percent <= 0) {
    return false;
  }
  return randomInt(100) < percent;
}

export function drawBarCups(randomInt: (bound: number) => number = defaultRandomInt): number {
  return CUPS_TABLE[drawWeightedIndex(CUPS_TABLE, randomInt)][0];
}

export function drawBarOrder(
  character: BundledCharacter,
  drinks: readonly BundledDrink[],
  orderedIds: readonly string[],
  known: BarKnown,
  randomInt: (bound: number) => number = defaultRandomInt,
): BarOrder {
  const avoiding = orderedIds.length > 0 ? new Set<string>() : new Set(known.usual);
  const { target, bucket } = pickTarget(
    buildBuckets(character, drinks),
    randomInt,
    orderedIds,
    avoiding,
  );
  const orderedSet = new Set(orderedIds);
  const usualSet = new Set(known.usual);
  const disliked = character.bar_disliked_flavor ?? null;
  const usuals = drinks.filter(
    (d) => usualSet.has(d.id) && !orderedSet.has(d.id) && d.flavor !== disliked,
  );

  const can: Record<BundledBarOrderPhrasing, boolean> = {
    name: true,
    name_big: canDouble(target),
    flavor: true,
    kind: true,
    conditions: !known.novice && drinkExtras(target).length > 0,
    analogy: !known.novice && Boolean(target.description),
    my_favorite: bucket === "favorite" && known.usual.length > 0,
    your_call: true,
    usual: usuals.length > 0,
  };

  const eligible = PHRASINGS.filter(([p]) => can[p]);
  const phrasing = eligible[drawWeightedIndex(eligible, randomInt)][0];

  if (phrasing === "usual") {
    return {
      target: usuals[randomInt(usuals.length)],
      phrasing: "usual",
      said: [],
      usual: [...known.usual],
    };
  }

  let said: BarCondition[] = [];
  if (phrasing === "flavor") {
    said = ["flavor"];
  } else if (phrasing === "kind") {
    said = ["kind"];
  } else if (phrasing === "conditions") {
    said = drawConditions(target, randomInt);
  }

  if (!said.includes("no_alcohol") && wantsWithoutAlcohol(character, target, randomInt)) {
    said = [...said, "no_alcohol"];
  }

  return {
    target,
    phrasing,
    said,
    usual: [],
  };
}

function orderMentionedConditions(order: BarOrder): BarCondition[] {
  return order.phrasing === "name_big" ? ["big", ...order.said] : [...order.said];
}

function conditionWord(condition: BarCondition, drink: BundledDrink, ja: boolean): string {
  if (condition === "flavor") {
    return ja ? FLAVORS_JA[drink.flavor] : `${FLAVORS_ZH[drink.flavor]}的`;
  }
  if (condition === "kind") {
    return ja ? KINDS_JA[drink.kind] : `${KINDS_ZH[drink.kind]}的`;
  }
  const [zh, inJa] = EXTRAS_SAID[condition];
  return ja ? inJa : zh;
}

export function orderWords(order: BarOrder, ja = false): string[] {
  return orderMentionedConditions(order).map((c) => conditionWord(c, order.target, ja));
}

export function formatOrderMemo(order: BarOrder, subtitle: string): string {
  if (order.phrasing === "analogy") {
    return `她说：「${subtitle}」`;
  }
  if (
    order.phrasing === "flavor" ||
    order.phrasing === "kind" ||
    order.phrasing === "conditions"
  ) {
    return `她要${orderWords(order).join("，")}。`;
  }
  const head = MEMO_HEADS[order.phrasing] ?? `她要 ${order.target.name}`;
  return [head, ...orderWords(order)].join("，") + "。";
}

function meetsCondition(condition: BarCondition, target: BundledDrink, served: ServedDrink): boolean {
  const { drink } = served;
  switch (condition) {
    case "flavor":
      return drink.flavor === target.flavor;
    case "kind":
      return drink.kind === target.kind;
    case "ice":
      return drink.method !== "bottle" && drink.ice;
    case "big":
      return served.big || (drink.method !== "bottle" && drink.big);
    case "no_alcohol":
      return !served.alcoholic;
  }
}

function isAmongAcceptable(
  order: BarOrder,
  drink: BundledDrink,
  character: BundledCharacter,
): boolean {
  switch (order.phrasing) {
    case "name":
    case "name_big":
    case "analogy":
      return drink.id === order.target.id;
    case "usual":
      return order.usual.includes(drink.id);
    case "my_favorite":
      return (
        (character.bar_favorites ?? []).includes(drink.id) ||
        (character.bar_flavors ?? []).includes(drink.flavor) ||
        (character.bar_kind != null && drink.kind === character.bar_kind)
      );
    default:
      return true;
  }
}

function isBestServing(
  order: BarOrder,
  served: ServedDrink,
  character: BundledCharacter,
): boolean {
  switch (order.phrasing) {
    case "name":
    case "analogy":
    case "usual":
      return false;
    case "name_big":
      return served.big;
    default:
      return (character.bar_favorites ?? []).includes(served.drink.id);
  }
}

function classifyWrong(
  order: BarOrder,
  served: ServedDrink,
  character: BundledCharacter,
): BarWrongReason {
  const { target } = order;
  const { drink } = served;
  if (character.bar_disliked_flavor && drink.flavor === character.bar_disliked_flavor) {
    return "disliked";
  }
  if (order.said.includes("no_alcohol") && served.alcoholic) {
    return "alcohol";
  }
  if (order.phrasing === "usual") {
    return "not_usual";
  }
  if (drink.flavor === target.flavor && drink.kind !== target.kind) {
    return "flavor_only";
  }
  if (drink.kind === target.kind && drink.flavor !== target.flavor) {
    return "kind_only";
  }
  return "off";
}

export function judgeBarServing(
  order: BarOrder,
  served: ServedDrink,
  character: BundledCharacter,
): BarServing {
  const { drink } = served;
  const right =
    drink.flavor !== (character.bar_disliked_flavor ?? null) &&
    order.said.every((c) => meetsCondition(c, order.target, served)) &&
    isAmongAcceptable(order, drink, character);

  if (!right) {
    return {
      order,
      served,
      tier: "wrong",
      wrong: classifyWrong(order, served, character),
    };
  }
  return {
    order,
    served,
    tier: isBestServing(order, served, character) ? "best" : "right",
    wrong: null,
  };
}

function* iterServableGlasses(drinks: readonly BundledDrink[]): Generator<ServedDrink> {
  for (const drink of drinks) {
    if (drink.method === "bottle") {
      yield {
        drink,
        big: false,
        karmotrine: drink.karmotrine,
        alcoholic: drink.karmotrine > 0,
      };
      continue;
    }
    const bigChoices = canDouble(drink) ? [false, true] : [false];
    for (const big of bigChoices) {
      const baseKarmotrines = drink.karmotrine === "optional" ? [0, 1] : [drink.karmotrine];
      for (const baseK of baseKarmotrines) {
        const k = baseK * (big ? 2 : 1);
        yield { drink, big, karmotrine: k, alcoholic: k > 0 };
      }
    }
  }
}

export function hasBestForOrder(
  order: BarOrder,
  character: BundledCharacter,
  drinks: readonly BundledDrink[] = listBundledDrinks(),
): boolean {
  for (const served of iterServableGlasses(drinks)) {
    if (judgeBarServing(order, served, character).tier === "best") {
      return true;
    }
  }
  return false;
}

export function isCharacterDrunk(
  character: BundledCharacter,
  servings: readonly Pick<BarServing, "served">[],
): boolean {
  const tolerance = character.bar_tolerance;
  if (!tolerance) return false;
  const threshold = BAR_DRUNK_AT[tolerance];
  const totalKarmotrine = servings.reduce((sum, s) => sum + s.served.karmotrine, 0);
  return totalKarmotrine >= threshold;
}

// ---------------------------------------------------------------------------
// Name Folding, Name Checking & Fixed Fallback Lines (bar_lines.py + bar_rules.py)
// ---------------------------------------------------------------------------

export function foldedDrinkText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s・·]/g, "");
}

export function drinkNamesInText(
  text: string,
  drinks: readonly BundledDrink[] = listBundledDrinks(),
): string[] {
  const compared = foldedDrinkText(text);
  const found: string[] = [];
  for (const d of drinks) {
    if (compared.includes(foldedDrinkText(d.name)) || compared.includes(foldedDrinkText(d.name_ja))) {
      found.push(d.name);
    }
  }
  return found;
}

export function namesRightly(
  order: BarOrder,
  lines: readonly ParsedBarLine[],
  drinks: readonly BundledDrink[] = listBundledDrinks(),
): boolean {
  if (NAMING_PHRASINGS.has(order.phrasing)) {
    const wantEn = foldedDrinkText(order.target.name);
    const wantJa = foldedDrinkText(order.target.name_ja);
    return lines.some(
      (line) =>
        foldedDrinkText(line.zh).includes(wantEn) || foldedDrinkText(line.ja).includes(wantJa),
    );
  }
  return !lines.some(
    (line) =>
      drinkNamesInText(line.ja, drinks).length > 0 || drinkNamesInText(line.zh, drinks).length > 0,
  );
}

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-z_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : match,
  );
}

function fillFixedOrderLine(line: BundledBarLine, order: BarOrder): ParsedBarLine {
  const { target } = order;
  const inJa: Record<string, string> = {
    name_ja: target.name_ja,
    flavor: conditionWord("flavor", target, true),
    kind: conditionWord("kind", target, true),
    conditions: orderWords(order, true).join("、"),
  };
  const inZh: Record<string, string> = {
    name: target.name,
    flavor: conditionWord("flavor", target, false),
    kind: conditionWord("kind", target, false),
    conditions: orderWords(order, false).join("、"),
  };
  return {
    speaker: "her",
    ja: fillTemplate(line.ja, inJa),
    zh: fillTemplate(line.zh, inZh),
    emotion: line.emotion,
    order: true,
  };
}

function buildFixedOrder(
  order: BarOrder,
  barLines: BundledBarLines,
  randomInt: (bound: number) => number,
): { order: BarOrder; lines: ParsedBarLine[] } {
  const group = barLines.orders[order.phrasing];
  let resolvedOrder = order;
  if (order.phrasing === "analogy") {
    resolvedOrder = {
      ...order,
      phrasing: "conditions",
      said: ["flavor", "kind", ...order.said.filter((c) => c === "no_alcohol")],
    };
  }
  const picked = group[randomInt(group.length)];
  const lines: ParsedBarLine[] = [fillFixedOrderLine(picked, resolvedOrder)];
  if (resolvedOrder.said.includes("no_alcohol") && resolvedOrder.phrasing !== "conditions") {
    const added = barLines.no_alcohol[randomInt(barLines.no_alcohol.length)];
    lines.push({
      speaker: "her",
      ja: added.ja,
      zh: added.zh,
      emotion: added.emotion,
      order: true,
    });
  }
  return { order: resolvedOrder, lines };
}

function buildFixedFarewell(
  serving: BarServing,
  drunk: boolean,
  barLines: BundledBarLines,
  randomInt: (bound: number) => number,
): ParsedBarLine[] {
  const reactions = barLines.reactions[serving.tier];
  const farewells = barLines.farewells[drunk ? "drunk" : "sober"];
  const reaction = reactions[randomInt(reactions.length)];
  const farewell = farewells[randomInt(farewells.length)];
  return [reaction, farewell].map((line) => ({
    speaker: "her" as const,
    ja: line.ja,
    zh: line.zh,
    emotion: line.emotion,
    order: false,
  }));
}

// ---------------------------------------------------------------------------
// Streaming Line Parser (matching backend/src/eidolon/bar_reply.py)
// ---------------------------------------------------------------------------

const OPENING_RE = /<(her|producer)\b([^>]*)>/;
const ATTRIBUTE_RE = /(\w+)\s*=\s*"([^"]*)"/g;
const TAG_STARTS = ["<her", "<producer"] as const;
const KANA_RE = /[ぁ-ゖァ-ヺ]/;
const QUOTED_RE = /「[^」]*」/g;
const CHINESE_RE = /[了吗呢吧么这们你没说个还对时过让给为样什怎很晚]/;

function stripTags(text: string): string {
  return text.replace(/<[^>]*>?/g, "").trim();
}

function trimUnclosedCloseTag(text: string, closeTag: string): string {
  const end = text.indexOf(closeTag);
  if (end >= 0) return text.slice(0, end);
  for (let size = Math.min(text.length, closeTag.length - 1); size > 0; size -= 1) {
    if (closeTag.startsWith(text.slice(-size))) {
      return text.slice(0, -size);
    }
  }
  return text;
}

function extractTagInner(text: string, tag: string): string {
  const open = `<${tag}>`;
  const start = text.indexOf(open);
  if (start < 0) return "";
  return stripTags(trimUnclosedCloseTag(text.slice(start + open.length), `</${tag}>`));
}

function looksJapanese(text: string): boolean {
  const unquoted = text.replace(QUOTED_RE, "");
  return KANA_RE.test(unquoted) && !CHINESE_RE.test(unquoted);
}

function parseLineContent(
  speaker: "her" | "producer",
  attributes: string,
  inside: string,
): ParsedBarLine | null {
  if (speaker === "producer") {
    const zh = inside.includes("<zh>") ? extractTagInner(inside, "zh") : stripTags(inside);
    if (!zh || looksJapanese(zh)) return null;
    return { speaker: "producer", zh, ja: "", emotion: "calm", order: false };
  }

  const ja = extractTagInner(inside, "ja");
  if (!ja) return null;
  const zh = extractTagInner(inside, "zh") || ja;

  const named: Record<string, string> = {};
  ATTRIBUTE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTRIBUTE_RE.exec(attributes)) !== null) {
    named[match[1]] = match[2];
  }

  const rawEmotion = named.emotion ?? "calm";
  const emotion: BundledBarEmotion = VALID_EMOTIONS.has(rawEmotion)
    ? (rawEmotion as BundledBarEmotion)
    : "calm";
  return {
    speaker: "her",
    ja,
    zh,
    emotion,
    order: named.order === "true",
  };
}

function startOfPossibleTag(text: string): number {
  const opens = text.lastIndexOf("<");
  if (opens >= 0 && !text.slice(opens).includes(">")) {
    const tail = text.slice(opens);
    if (TAG_STARTS.some((s) => s.startsWith(tail) || tail.startsWith(s))) {
      return opens;
    }
  }
  return text.length;
}

export class BarStreamParser {
  private buffer = "";

  feed(chunk: string): ParsedBarLine[] {
    this.buffer += chunk;
    const lines: ParsedBarLine[] = [];
    while (true) {
      const taken = this.takeOne();
      if (taken === null) break;
      if (taken !== false) {
        lines.push(taken);
      }
    }
    return lines;
  }

  finish(): ParsedBarLine[] {
    const left = this.buffer;
    this.buffer = "";
    const match = OPENING_RE.exec(left);
    if (!match) return [];
    const speaker = match[1] as "her" | "producer";
    const inside = trimUnclosedCloseTag(left.slice(match.index + match[0].length), `</${speaker}>`);
    const line = parseLineContent(speaker, match[2], inside);
    return line ? [line] : [];
  }

  private takeOne(): ParsedBarLine | null | false {
    const match = OPENING_RE.exec(this.buffer);
    if (!match) {
      this.buffer = this.buffer.slice(startOfPossibleTag(this.buffer));
      return null;
    }
    const speaker = match[1] as "her" | "producer";
    const closeTag = `</${speaker}>`;
    const bodyStart = match.index + match[0].length;
    const end = this.buffer.indexOf(closeTag, bodyStart);
    if (end < 0) {
      this.buffer = this.buffer.slice(match.index);
      return null;
    }
    const inside = this.buffer.slice(bodyStart, end);
    const line = parseLineContent(speaker, match[2], inside);
    this.buffer = this.buffer.slice(end + closeTag.length);
    return line ?? false;
  }
}

export function toVisitLineEvent(line: ParsedBarLine): VisitEvent {
  if (line.speaker === "producer") {
    return { type: "line", speaker: "producer", zh: line.zh };
  }
  const event: VisitLine = {
    speaker: "her",
    emotion: line.emotion,
    ja: line.ja,
    zh: line.zh,
    ...(line.order ? { order: true as const } : {}),
  };
  return { type: "line", ...event };
}

function formatWrittenLine(line: ParsedBarLine): string {
  if (line.speaker === "producer") {
    return `<producer>${line.zh}</producer>`;
  }
  const orderAttr = line.order ? ' order="true"' : "";
  return `<her emotion="${line.emotion}"${orderAttr}><ja>${line.ja}</ja><zh>${line.zh}</zh></her>`;
}

// ---------------------------------------------------------------------------
// Prompt Construction (matching backend/src/eidolon/bar_prompt.py)
// ---------------------------------------------------------------------------

function cleanSheet(sheet: string): string {
  const trimmed = sheet.trim();
  if (trimmed.startsWith(DRAFT_MARKER)) {
    return trimmed.slice(DRAFT_MARKER.length).trim();
  }
  return trimmed;
}

function buildSharedBarPrompt(
  character: BundledCharacter,
  world: BundledWorld | null,
  now: Date,
): string {
  const parts: string[] = [];
  const sheet = cleanSheet(character.sheet);
  if (sheet) parts.push(sheet);
  const bday = herBirthdayLine(character);
  if (bday) parts.push(bday);
  if (world) {
    const worldPrompt = buildWorldPrompt(world, character.name, tokyoDate(now));
    if (worldPrompt) parts.push(worldPrompt);
  }
  parts.push(PROMPT_IF, PROMPT_WRITING, PROMPT_FORMAT);
  return parts.join("\n\n");
}

function describeDrinkBriefly(drink: BundledDrink): string {
  return `口味${FLAVORS_ZH[drink.flavor]}，种类${KINDS_ZH[drink.kind]}`;
}

function formatGlass(served: ServedDrink): string {
  const alcohol = served.alcoholic ? "含酒精" : "不含酒精";
  const big = served.big ? "，大杯" : "";
  return `${served.drink.name}（${describeDrinkBriefly(served.drink)}${big}，${alcohol}）`;
}

function formatWrongGuide(wrong: BarWrongReason, served: ServedDrink): string {
  if (wrong === "disliked") {
    return `错在哪：这是你讨厌的${FLAVORS_ZH[served.drink.flavor]}口味。要写成明显的不喜欢，但不赶人、不翻脸。`;
  }
  if (wrong === "alcohol") {
    return "错在哪：你说了不要酒精，这杯却有酒。要写成明显的不喜欢，但不赶人、不翻脸。";
  }
  return WRONG_GUIDES[wrong];
}

function formatServedBlock(serving: BarServing, enjoy: string): string {
  const lines = [
    `制作人给你上了一杯 ${formatGlass(serving.served)}，说：「${enjoy}」`,
    `判定：${TIERS_ZH[serving.tier]}。`,
  ];
  if (serving.wrong !== null) {
    lines.push(formatWrongGuide(serving.wrong, serving.served));
  } else if (serving.served.drink.id !== serving.order.target.id) {
    lines.push("这杯不是点单卡上那款，但也合你的意：不要说这杯和你想的不一样。");
  }
  return lines.join("\n");
}

function formatOrderCard(order: BarOrder): string {
  const { target } = order;
  const card = [
    "点单卡：",
    `- 说法：${PHRASING_GUIDES[order.phrasing]}`,
    `- 饮品：${target.name}（日文名 ${target.name_ja}），${describeDrinkBriefly(target)}。`,
  ];
  if (order.phrasing === "analogy") {
    card.push(`- 描述：${target.description}`);
  }
  if (NAMING_PHRASINGS.has(order.phrasing)) {
    card.push(
      `- 名字：要说出来，日语台词里说「${target.name_ja}」，中文字幕里写「${target.name}」。`,
    );
  } else {
    card.push("- 名字：不能说出来。日语台词和中文字幕里都不要出现任何饮品的名字。");
  }
  card.push(`- 要提的条件：${orderWords(order).join("、") || "没有"}。`);
  return card.join("\n");
}

function buildOpeningAsk(order: BarOrder): string {
  return [`这次写：进门，然后点第一杯。${PROMPT_CHINESE_REMINDER}`, formatOrderCard(order)].join(
    "\n\n",
  );
}

function buildServingAsk(serving: BarServing, enjoy: string, order: BarOrder): string {
  return [
    formatServedBlock(serving, enjoy),
    `这次写：这杯的反应、闲聊，然后点下一杯。${PROMPT_CHINESE_REMINDER}`,
    formatOrderCard(order),
  ].join("\n\n");
}

function buildFarewellAsk(
  serving: BarServing,
  enjoy: string,
  servings: readonly BarServing[],
  drunk: boolean,
): string {
  const each = servings.map((s, idx) => `第 ${idx + 1} 杯${TIERS_ZH[s.tier]}`).join("；");
  const parts = [
    formatServedBlock(serving, enjoy),
    `这次写：这杯的反应、一小段闲聊，然后告别。不再点单。${PROMPT_CHINESE_REMINDER}`,
  ];
  if (drunk) {
    parts.push(
      "这杯的反应照常写；写完反应，从这一段起你醉了：闲聊和告别都是醉着的样子，话多、犯困、情绪起伏，会说说心里话。",
    );
  }
  parts.push(`这次的每一杯：${each}。你今晚${drunk ? "喝醉了" : "没有喝醉"}。`);
  return parts.join("\n\n");
}

function buildRewriteAsk(ask: string, order: BarOrder, before: readonly ParsedBarLine[]): string {
  const { target } = order;
  const naming = NAMING_PHRASINGS.has(order.phrasing)
    ? `一定要说出名字：日语台词里说「${target.name_ja}」，中文字幕里写「${target.name}」。`
    : "不要提任何饮品的名字，日语台词和中文字幕里都不行。";
  const parts = [ask];
  if (before.length > 0) {
    parts.push(`这次前面已经写好了这些，不用再写：\n${before.map(formatWrittenLine).join("\n")}`);
  }
  parts.push(
    '你接着写的点单那一两句不合要求。这次只重写点单的那一两句，标上 order="true"，别的都不写。' +
      naming,
  );
  return parts.join("\n\n");
}

function diffBeijingDays(fromDate: Date, toDate: Date): number {
  const [fy, fm, fd] = beijingDayOf(fromDate).split("-").map(Number);
  const [ty, tm, td] = beijingDayOf(toDate).split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

function formatRememberedSection(
  remembered: BarRemembered,
  now: Date,
  drinksById: ReadonlyMap<string, BundledDrink>,
): string {
  const lines = ["# 你在 VA-283 的记录"];
  if (remembered.visits === 0 || !remembered.lastLeftAt) {
    lines.push("这是你第一次来 VA-283。");
    return lines.join("\n");
  }
  if (remembered.visits >= BAR_REGULAR_VISITS) {
    lines.push(`你是这里的常客，已经来过 ${remembered.visits} 次了。`);
  } else {
    lines.push(`你来过 ${remembered.visits} 次了。`);
  }
  const lastDate = new Date(remembered.lastLeftAt);
  if (!Number.isNaN(lastDate.getTime())) {
    const days = Math.max(0, diffBeijingDays(lastDate, now));
    lines.push(
      days < 2
        ? `上次来是${days === 0 ? "今天早些时候" : "昨天"}。`
        : `上次来是 ${days} 天前。`,
    );
    if (now.getTime() - lastDate.getTime() > BAR_LONG_AGO_MS) {
      lines.push("很久没来了，进门时可以提一句好久不见。");
    }
  }
  if (remembered.lastOrders.length > 0) {
    const each = remembered.lastOrders
      .map((h, i) => {
        const wantedName = drinksById.get(h.target)?.name ?? h.target;
        const servedName = drinksById.get(h.served)?.name ?? h.served;
        const bigTag = h.big ? "（大杯）" : "";
        return `第 ${i + 1} 杯要的是 ${wantedName}，制作人上的是 ${servedName}${bigTag}，${TIERS_ZH[h.tier]}`;
      })
      .join("；");
    lines.push(`上次点的：${each}。`);
  }
  lines.push(
    remembered.lastDrunk
      ? "上次喝醉了，可以提一句，但不会因此只点不含酒精的。"
      : "上次没有喝醉。",
  );
  lines.push("聊过什么你不记得了。");
  return lines.join("\n");
}

function formatTastesSection(
  character: BundledCharacter,
  drinksById: ReadonlyMap<string, BundledDrink>,
): string {
  const flavors = (character.bar_flavors ?? []).map((f) => FLAVORS_ZH[f]).join("、");
  const lines = ["# 你在酒吧的口味", `喜欢的口味：${flavors}。`];
  if (character.bar_kind) {
    lines.push(`喜欢的种类：${KINDS_ZH[character.bar_kind]}。`);
  }
  const favorites = (character.bar_favorites ?? [])
    .map((id) => drinksById.get(id)?.name ?? id)
    .join("、");
  if (favorites) {
    lines.push(`爱喝的：${favorites}。`);
  }
  if (character.bar_disliked_flavor) {
    lines.push(`讨厌的口味：${FLAVORS_ZH[character.bar_disliked_flavor]}。`);
  }
  if (character.bar_tolerance) {
    lines.push(`酒量：${TOLERANCES_ZH[character.bar_tolerance]}。`);
  }
  lines.push(
    `这些可以在闲聊里偶尔自然地带出一点，让制作人慢慢摸清；不要一口气说出来，闲聊里也不要用「${KINDS_ZH.girly}」「${KINDS_ZH.promo}」这类菜单上的分类词说自己的口味。`,
  );
  return lines.join("\n");
}

function selectTopicFacts(character: BundledCharacter, topicNote: string): string[] {
  if (!character.facts || character.facts.length === 0) return [];
  const tokens = Array.from(
    new Set(
      topicNote
        .replace(/[，。！？、：；「」『』（）()\s]+/g, " ")
        .split(" ")
        .flatMap((part) => {
          const out: string[] = [];
          if (part.length >= 2) out.push(part);
          for (let i = 0; i <= part.length - 2; i += 1) {
            out.push(part.slice(i, i + 2));
          }
          return out;
        })
        .filter((t) => t.length >= 2),
    ),
  );
  if (tokens.length === 0) return [];

  const scored = character.facts
    .map((fact) => {
      const hay = `${fact.heading}\n${fact.body}`;
      let hits = 0;
      for (const token of tokens) {
        if (hay.includes(token)) hits += 1;
      }
      return { text: `${fact.heading}\n${fact.body}`.trim(), hits };
    })
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, BAR_MAX_FACTS);

  return scored.map((s) => s.text);
}

function buildVisitPromptSection(opts: {
  aboutProducer: string;
  reason: BarReason;
  topic: Pick<BundledBarTopic, "id" | "note">;
  cups: number;
  nowLines: readonly string[];
  remembered: BarRemembered;
  now: Date;
  character: BundledCharacter;
  drinksById: ReadonlyMap<string, BundledDrink>;
  facts: readonly string[];
}): string {
  const {
    aboutProducer,
    reason,
    topic,
    cups,
    nowLines,
    remembered,
    now,
    character,
    drinksById,
    facts,
  } = opts;

  const why = reason.job
    ? `你今天完成了制作人排给你的工作「${reason.id}」（${reason.note}），收工以后来了店里。心情按你做这项工作的样子来定。`
    : `你今晚来的缘由：${reason.note}进门时的心情：${MOODS_ZH[reason.mood ?? "calm"]}。`;

  const visitBlock = [
    "# 这次光顾",
    why,
    `闲聊的话题：${topic.note}`,
    `你今晚打算喝 ${cups} 杯，喝完就告别。`,
    ...nowLines,
  ].join("\n");

  const parts = [
    aboutProducer,
    visitBlock,
    formatRememberedSection(remembered, now, drinksById),
    formatTastesSection(character, drinksById),
  ];

  if (facts.length > 0) {
    parts.push(
      [
        "# 角色资料",
        "下面几条和这次的话题可能有关，聊到时照这些说，用不上的可以不提。",
        ...facts.flatMap((f) => ["", f]),
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

function buildBarMessages(
  sharedPrompt: string,
  visitPrompt: string,
  written: ReadonlyArray<readonly [string, readonly ParsedBarLine[]]>,
  ask: string,
): LlmMessage[] {
  const messages: LlmMessage[] = [
    { role: "system", content: sharedPrompt, cache: true },
    { role: "system", content: visitPrompt },
  ];
  for (let i = 0; i < written.length; i += 1) {
    const [asked, lines] = written[i];
    messages.push({ role: "user", content: asked });
    messages.push({
      role: "assistant",
      content: lines.map(formatWrittenLine).join("\n"),
      ...(i === written.length - 1 ? { cache: true } : {}),
    });
  }
  messages.push({ role: "user", content: ask });
  return messages;
}

// ---------------------------------------------------------------------------
// SQLite Queries & Serialization Helpers
// ---------------------------------------------------------------------------

function safeParseVisitState(raw: string): PersistedVisitState | null {
  try {
    const parsed = JSON.parse(raw) as PersistedVisitState;
    if (!parsed || typeof parsed !== "object" || typeof parsed.status !== "string") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function serializeOrder(order: BarOrder): SerializedOrder {
  return {
    target_id: order.target.id,
    phrasing: order.phrasing,
    said: [...order.said],
    usual: [...order.usual],
  };
}

function deserializeOrder(
  raw: SerializedOrder,
  drinksById: ReadonlyMap<string, BundledDrink>,
): BarOrder {
  const target = drinksById.get(raw.target_id);
  if (!target) {
    throw new VisitGoneError();
  }
  return {
    target,
    phrasing: raw.phrasing,
    said: [...raw.said],
    usual: [...raw.usual],
  };
}

function serializeServing(serving: BarServing): SerializedServing {
  return {
    order: serializeOrder(serving.order),
    drink_id: serving.served.drink.id,
    big: serving.served.big,
    karmotrine: serving.served.karmotrine,
    tier: serving.tier,
    wrong: serving.wrong,
  };
}

function deserializeServing(
  raw: SerializedServing,
  drinksById: ReadonlyMap<string, BundledDrink>,
): BarServing {
  const drink = drinksById.get(raw.drink_id);
  if (!drink) {
    throw new VisitGoneError();
  }
  return {
    order: deserializeOrder(raw.order, drinksById),
    served: {
      drink,
      big: raw.big,
      karmotrine: raw.karmotrine,
      alcoholic: raw.karmotrine > 0,
    },
    tier: raw.tier,
    wrong: raw.wrong,
  };
}

function hadWantedDrinkId(had: BarHad): string {
  return had.tier !== "wrong" ? had.served : had.target;
}

function hasCompletedVisitOnDay(db: SqlDatabase, dayYmd: string): boolean {
  const historyRow = db.get<{ found: number }>(
    `SELECT 1 AS found FROM bar_history WHERE date_key = ? LIMIT 1`,
    [dayYmd],
  );
  if (historyRow) return true;

  const visitRows = db.all<{ state_json: string }>(`SELECT state_json FROM bar_visits`);
  for (const row of visitRows) {
    const parsed = safeParseVisitState(row.state_json);
    if (parsed && parsed.status === "done" && parsed.entered_on === dayYmd) {
      return true;
    }
  }
  return false;
}

function readTotalCompletedVisits(db: SqlDatabase): number {
  const histCount = Number(
    db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM bar_history`)?.cnt ?? 0,
  );
  let doneVisits = 0;
  const visitRows = db.all<{ state_json: string }>(`SELECT state_json FROM bar_visits`);
  for (const row of visitRows) {
    const parsed = safeParseVisitState(row.state_json);
    if (parsed?.status === "done") doneVisits += 1;
  }
  return Math.max(histCount, doneVisits);
}

function readRecentHistoryCharacterIds(db: SqlDatabase, limit: number): string[] {
  const rows = db.all<BarHistoryRow>(
    `SELECT id, character_id, date_key, created_at
     FROM bar_history
     ORDER BY id DESC
     LIMIT ?`,
    [limit],
  );
  return rows.map((r) => r.character_id);
}

function readCharacterVisitHistory(
  db: SqlDatabase,
  characterId: string,
): {
  remembered: BarRemembered;
  recentReasons: Set<string>;
  recentTopics: Set<string>;
} {
  const rows = db.all<BarVisitRow>(
    `SELECT id, character_id, state_json, served_count, rewarded, created_at, updated_at
     FROM bar_visits
     WHERE character_id = ?
     ORDER BY updated_at DESC, rowid DESC`,
    [characterId],
  );
  const doneStates: PersistedVisitState[] = [];
  for (const row of rows) {
    const parsed = safeParseVisitState(row.state_json);
    if (parsed && parsed.status === "done") {
      doneStates.push(parsed);
    }
  }

  const histCount = Number(
    db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM bar_history WHERE character_id = ?`,
      [characterId],
    )?.cnt ?? 0,
  );
  const totalCount = Math.max(doneStates.length, histCount);
  const recent = doneStates.slice(0, BAR_RECENT_VISITS);

  const recentReasons = new Set(recent.map((s) => s.reason.id));
  const recentTopics = new Set(recent.map((s) => s.topic.id));

  let remembered: BarRemembered = {
    visits: totalCount,
    lastLeftAt: null,
    lastOrders: [],
    lastDrunk: false,
  };

  if (recent.length > 0) {
    const latest = recent[0];
    const lastOrders: BarHad[] =
      latest.had_orders ??
      latest.servings.map((s) => ({
        target: s.order.target_id,
        phrasing: s.order.phrasing,
        served: s.drink_id,
        big: s.big,
        tier: s.tier,
      }));
    remembered = {
      visits: totalCount,
      lastLeftAt: latest.left_at ?? latest.touched_at,
      lastOrders,
      lastDrunk: latest.drunk,
    };
  }

  return { remembered, recentReasons, recentTopics };
}

function readCharacterJobDoneToday(
  store: LocalStore,
  characterId: string,
  deviceTimeZone: string | null | undefined,
  now: Date,
): Job | null {
  const db = store.getDatabase();
  const tz = effectiveTimeZone(store.getProfile(), deviceTimeZone);
  const local = localNowInZone(tz, now);
  const weekRow = db.get<{ jobs_json: string }>(
    `SELECT jobs_json FROM schedule_weeks WHERE week_id = ?`,
    [local.week],
  );
  if (!weekRow) return null;

  let jobs: Job[];
  try {
    const parsed = JSON.parse(weekRow.jobs_json) as unknown;
    jobs = Array.isArray(parsed) ? (parsed as Job[]) : [];
  } catch {
    return null;
  }

  const jobsById = new Map(jobs.map((j) => [j.id, j]));
  const placements = db.all<{ job_id: string; day: number; slot: number }>(
    `SELECT job_id, day, slot
     FROM schedule_placements
     WHERE week_id = ? AND day = ?
     ORDER BY slot DESC`,
    [local.week, local.day],
  );

  for (const p of placements) {
    const job = jobsById.get(p.job_id);
    if (!job || job.character_id !== characterId) continue;
    if (isJobDone(local, local.week, Number(p.day), Number(p.slot), job.length)) {
      return job;
    }
  }
  return null;
}

function isVisitIdle(state: PersistedVisitState, now: Date): boolean {
  const touchedMs = Date.parse(state.touched_at);
  if (Number.isNaN(touchedMs)) return false;
  return now.getTime() - touchedMs >= BAR_IDLE_MS;
}

function loadActiveVisitSync(
  store: LocalStore,
  visitId: string,
  now: Date,
): { row: BarVisitRow; state: PersistedVisitState } {
  const db = store.getDatabase();
  const row = db.get<BarVisitRow>(
    `SELECT id, character_id, state_json, served_count, rewarded, created_at, updated_at
     FROM bar_visits
     WHERE id = ?`,
    [visitId],
  );
  if (!row) {
    throw new VisitGoneError();
  }
  const state = safeParseVisitState(row.state_json);
  if (!state || state.status === "done") {
    throw new VisitGoneError();
  }
  if (isVisitIdle(state, now)) {
    getVisitLlmMap(db).delete(visitId);
    void store
      .enqueueWrite(() => {
        if (!store.isClosed) {
          store.getDatabase().run(`DELETE FROM bar_visits WHERE id = ?`, [visitId]);
        }
      })
      .catch(() => {});
    throw new VisitGoneError();
  }
  return { row, state };
}

async function saveVisitState(
  store: LocalStore,
  visitId: string,
  characterId: string,
  state: PersistedVisitState,
  servedCount: number,
  rewardedFlag: number,
  nowIso: string,
): Promise<void> {
  await store.enqueueWrite(() => {
    const db = store.getDatabase();
    db.run(
      `INSERT INTO bar_visits (id, character_id, state_json, served_count, rewarded, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state_json = excluded.state_json,
         served_count = excluded.served_count,
         rewarded = excluded.rewarded,
         updated_at = excluded.updated_at`,
      [visitId, characterId, JSON.stringify(state), servedCount, rewardedFlag, state.entered_at, nowIso],
    );
  });
}

async function deleteActiveVisitsExcept(
  store: LocalStore,
  keepVisitId?: string,
): Promise<void> {
  await store.enqueueWrite(() => {
    const db = store.getDatabase();
    const rows = db.all<{ id: string; state_json: string }>(
      `SELECT id, state_json FROM bar_visits`,
    );
    const llmMap = getVisitLlmMap(db);
    for (const row of rows) {
      if (keepVisitId && row.id === keepVisitId) continue;
      const parsed = safeParseVisitState(row.state_json);
      if (!parsed || parsed.status !== "done") {
        db.run(`DELETE FROM bar_visits WHERE id = ?`, [row.id]);
        llmMap.delete(row.id);
      }
    }
  });
}

async function finalizeVisitDone(
  store: LocalStore,
  visitId: string,
  character: BundledCharacter,
  state: PersistedVisitState,
  servings: readonly BarServing[],
  drinks: readonly BundledDrink[],
  now: Date,
): Promise<VisitRewarded> {
  const nowIso = now.toISOString();
  const hadOrders: BarHad[] = servings.map((s) => ({
    target: s.order.target.id,
    phrasing: s.order.phrasing,
    served: s.served.drink.id,
    big: s.served.big,
    tier: s.tier,
  }));

  const doneState: PersistedVisitState = {
    ...state,
    status: "done",
    left_at: nowIso,
    touched_at: nowIso,
    shared_prompt: "",
    visit_prompt: "",
    written: [],
    asking: "",
    had_orders: hadOrders,
  };

  return store.runWriteTransaction((db) => {
    let rewarded: VisitRewarded = null;
    if (!hasCompletedVisitOnDay(db, state.entered_on)) {
      const wallet = ensureGiftWalletInTx(db, now);
      let drawsAwarded = 0;
      if (wallet.draws < MAX_DRAWS) {
        db.run(
          `UPDATE gift_wallet
           SET draws = draws + 1,
               rewarded_at = ?
           WHERE id = 1`,
          [nowIso],
        );
        drawsAwarded = 1;
      }

      const steps = servings.map((s) =>
        s.tier === "right" && !hasBestForOrder(s.order, character, drinks)
          ? BAR_RIGHT_WITH_NO_BEST_STEP
          : BAR_SERVED_AFFINITY_STEPS[s.tier],
      );
      const avgStep =
        steps.length > 0 ? steps.reduce((sum, x) => sum + x, 0) / steps.length : 0;

      const beforeAffinity = readAffinityInTx(db, character.id, now);
      if (avgStep > 0) {
        adjustAffinityInTx(db, character.id, avgStep, {
          now,
          respectDailyTurnCap: false,
        });
      }
      const afterAffinity = readAffinityInTx(db, character.id, now);
      const affinityUp = afterAffinity.score > beforeAffinity.score;

      rewarded = {
        draws: drawsAwarded,
        affinity_up: affinityUp,
      };
    }

    db.run(
      `INSERT INTO bar_history (character_id, date_key, created_at)
       VALUES (?, ?, ?)`,
      [character.id, state.entered_on, nowIso],
    );

    db.run(
      `UPDATE bar_visits
       SET state_json = ?,
           served_count = ?,
           rewarded = ?,
           updated_at = ?
       WHERE id = ?`,
      [JSON.stringify(doneState), servings.length, rewarded !== null ? 1 : 0, nowIso, visitId],
    );

    getVisitLlmMap(db).delete(visitId);
    return rewarded;
  });
}

// ---------------------------------------------------------------------------
// Streaming Call Orchestration (matching backend/src/eidolon/bar.py:_call / _attempt / _named)
// ---------------------------------------------------------------------------

function holdingLines(
  line: ParsedBarLine,
  held: ParsedBarLine[],
  ordering: boolean,
): ParsedBarLine[] {
  if (!ordering) return [line];
  if (held.some((h) => h.order)) {
    held.push(line);
    return [];
  }
  if (line.speaker === "her") {
    const sent = [...held];
    held.length = 0;
    held.push(line);
    return sent;
  }
  if (held.length > 0) {
    held.push(line);
    return [];
  }
  return [line];
}

function isActiveVisitStillPresent(store: LocalStore, visitId: string): boolean {
  if (store.isClosed) return false;
  const row = store
    .getDatabase()
    .get<{ state_json: string }>(`SELECT state_json FROM bar_visits WHERE id = ?`, [visitId]);
  if (!row) return false;
  const parsed = safeParseVisitState(row.state_json);
  return parsed !== null && parsed.status !== "done";
}

async function rewriteOrderLines(opts: {
  llmConfig: LlmEndpointConfig;
  sharedPrompt: string;
  visitPrompt: string;
  written: ReadonlyArray<readonly [string, readonly ParsedBarLine[]]>;
  ask: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ParsedBarLine[]> {
  const parser = new BarStreamParser();
  const lines: ParsedBarLine[] = [];
  const stream = streamLlmChat(opts.llmConfig, {
    messages: buildBarMessages(opts.sharedPrompt, opts.visitPrompt, opts.written, opts.ask),
    fetchImpl: opts.fetchImpl,
    signal: opts.signal,
  });
  try {
    for await (const ev of stream) {
      if (ev.type === "text") {
        lines.push(...parser.feed(ev.text));
      }
    }
    lines.push(...parser.finish());
  } catch {
    return [];
  } finally {
    await stream.return?.(undefined).catch(() => {});
  }
  const hers = lines.filter((l) => l.speaker === "her");
  const marked = hers.filter((l) => l.order);
  if (marked.length > 0) return marked;
  const last = hers.slice(-1);
  return last.map((h) => ({ ...h, order: true }));
}

async function* runSingleAttempt(opts: {
  store: LocalStore;
  visitId: string;
  llmConfig: LlmEndpointConfig;
  state: PersistedVisitState;
  currentOrder: BarOrder | null;
  setCurrentOrder: (order: BarOrder) => void;
  ask: string;
  ordering: boolean;
  said: ParsedBarLine[];
  drinks: readonly BundledDrink[];
  barLines: BundledBarLines;
  randomInt: (bound: number) => number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): AsyncGenerator<ParsedBarLine> {
  const {
    store,
    visitId,
    llmConfig,
    state,
    ask,
    ordering,
    said,
    drinks,
    barLines,
    randomInt,
    fetchImpl,
    signal,
  } = opts;

  const held: ParsedBarLine[] = [];
  const parser = new BarStreamParser();
  const stream = streamLlmChat(llmConfig, {
    messages: buildBarMessages(state.shared_prompt, state.visit_prompt, state.written, ask),
    fetchImpl,
    signal,
  });

  try {
    for await (const ev of stream) {
      if (ev.type !== "text") continue;
      if (!isActiveVisitStillPresent(store, visitId)) return;
      for (const line of parser.feed(ev.text)) {
        for (const shown of holdingLines(line, held, ordering)) {
          said.push(shown);
          yield shown;
        }
      }
    }
    for (const line of parser.finish()) {
      for (const shown of holdingLines(line, held, ordering)) {
        said.push(shown);
        yield shown;
      }
    }
  } finally {
    await stream.return?.(undefined).catch(() => {});
  }

  if (!isActiveVisitStillPresent(store, visitId)) return;

  if (ordering) {
    if (held.length === 0) {
      throw new UnwrittenCallError("she did not order");
    }
    if (!held.some((line) => line.order)) {
      held[0] = { ...held[0], order: true };
    }

    const currentOrder = opts.currentOrder!;
    const orderLines = held.filter((l) => l.order);
    const restLines = held.filter((l) => !l.order);

    let finalHeld: ParsedBarLine[];
    if (namesRightly(currentOrder, orderLines, drinks)) {
      finalHeld = held;
    } else {
      const rewritten = await rewriteOrderLines({
        llmConfig,
        sharedPrompt: state.shared_prompt,
        visitPrompt: state.visit_prompt,
        written: state.written,
        ask: buildRewriteAsk(ask, currentOrder, said),
        fetchImpl,
        signal,
      });
      if (rewritten.length > 0 && namesRightly(currentOrder, rewritten, drinks)) {
        finalHeld = [...rewritten, ...restLines];
      } else {
        const fixed = buildFixedOrder(currentOrder, barLines, randomInt);
        opts.setCurrentOrder(fixed.order);
        finalHeld = [...fixed.lines, ...restLines];
      }
    }

    if (!isActiveVisitStillPresent(store, visitId)) return;
    for (const line of finalHeld) {
      said.push(line);
      yield line;
    }
  }

  if (said.length === 0) {
    throw new UnwrittenCallError("nothing was written");
  }
}

async function* runBarCall(opts: {
  store: LocalStore;
  visitId: string;
  character: BundledCharacter;
  llmConfig: LlmEndpointConfig;
  state: PersistedVisitState;
  orders: BarOrder[];
  servings: BarServing[];
  ask: string;
  firstEvent: VisitEvent | null;
  drinks: readonly BundledDrink[];
  barLines: BundledBarLines;
  now: Date;
  randomInt: (bound: number) => number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): AsyncGenerator<VisitEvent> {
  const {
    store,
    visitId,
    character,
    llmConfig,
    state,
    orders,
    servings,
    ask,
    firstEvent,
    drinks,
    barLines,
    now,
    randomInt,
    fetchImpl,
    signal,
  } = opts;

  if (firstEvent !== null) {
    yield firstEvent;
  }

  const ordering = orders.length > servings.length;
  let said: ParsedBarLine[] = [];
  let failureMessage = BAR_FAILED_MESSAGE;
  let succeeded = false;
  let completedOrStopped = false;

  try {
    for (let attempt = 0; attempt < BAR_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        yield { type: "retrying" };
      }
      said = [];
      try {
        for await (const line of runSingleAttempt({
          store,
          visitId,
          llmConfig,
          state,
          currentOrder: ordering ? orders[orders.length - 1] : null,
          setCurrentOrder: (nextOrder) => {
            orders[orders.length - 1] = nextOrder;
            state.orders[state.orders.length - 1] = serializeOrder(nextOrder);
          },
          ask,
          ordering,
          said,
          drinks,
          barLines,
          randomInt,
          fetchImpl,
          signal,
        })) {
          yield toVisitLineEvent(line);
        }
        succeeded = true;
        break;
      } catch (err) {
        if (signal?.aborted) {
          return;
        }
        if (err instanceof LlmClientError) {
          failureMessage = err.message;
        } else {
          failureMessage = BAR_FAILED_MESSAGE;
        }
        if (!isActiveVisitStillPresent(store, visitId)) {
          return;
        }
      }
    }

    if (!isActiveVisitStillPresent(store, visitId)) {
      return;
    }

    if (!succeeded) {
      if (ordering) {
        const failedAt = now.toISOString();
        state.status = "failed";
        state.touched_at = failedAt;
        state.asking = ask;
        await saveVisitState(store, visitId, character.id, state, servings.length, 0, failedAt);
        completedOrStopped = true;
        yield { type: "failed", message: failureMessage };
        return;
      }
      if (said.length > 0) {
        yield { type: "retrying" };
      }
      said = buildFixedFarewell(servings[servings.length - 1], state.drunk, barLines, randomInt);
      for (const line of said) {
        yield toVisitLineEvent(line);
      }
    }

    if (!isActiveVisitStillPresent(store, visitId)) {
      return;
    }

    state.written.push([ask, said]);

    if (ordering) {
      const doneAt = now.toISOString();
      state.status = "waiting";
      state.touched_at = doneAt;
      state.orders = orders.map(serializeOrder);
      await saveVisitState(store, visitId, character.id, state, servings.length, 0, doneAt);
      completedOrStopped = true;

      const orderSubtitle = said
        .filter((l) => l.order)
        .map((l) => l.zh)
        .join("");
      yield { type: "memo", text: formatOrderMemo(orders[orders.length - 1], orderSubtitle) };
      yield { type: "waiting" };
      return;
    }

    completedOrStopped = true;
    let rewarded: VisitRewarded;
    try {
      rewarded = await finalizeVisitDone(store, visitId, character, state, servings, drinks, now);
    } catch {
      yield { type: "failed", message: BAR_FAILED_MESSAGE };
      return;
    }
    yield { type: "done", rewarded };
  } finally {
    // If stream was abandoned mid-call (page gone / aborted), clean up the in-flight visit.
    if (!completedOrStopped && !store.isClosed && isActiveVisitStillPresent(store, visitId)) {
      const db = store.getDatabase();
      const row = db.get<{ state_json: string }>(
        `SELECT state_json FROM bar_visits WHERE id = ?`,
        [visitId],
      );
      const parsed = row ? safeParseVisitState(row.state_json) : null;
      if (parsed && parsed.status === "writing") {
        getVisitLlmMap(db).delete(visitId);
        void store
          .enqueueWrite(() => {
            if (!store.isClosed) {
              store.getDatabase().run(`DELETE FROM bar_visits WHERE id = ?`, [visitId]);
            }
          })
          .catch(() => {});
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Core Public Bar API
// ---------------------------------------------------------------------------

/**
 * `GET /api/bar`: returns `{ enabled: true, drinks, reward_today }` (or `{ enabled: false }`
 * when bundled bar assets are unavailable).
 */
export function getBarStatus(
  store: LocalStore,
  now: Date = new Date(),
  drinks: readonly BundledDrink[] = listBundledDrinks(),
): BarState {
  const barLines = getBundledBarLines();
  const barVisits = getBundledBarVisits();
  if (drinks.length === 0 || !barLines || !barVisits) {
    return { enabled: false };
  }
  const today = beijingDayOf(now);
  const doneToday = hasCompletedVisitOnDay(store.getDatabase(), today);
  return {
    enabled: true,
    drinks: listApiDrinks(drinks),
    reward_today: !doneToday,
  };
}

function pickFreshEntry<T extends { id: string; not_for: string[] }>(
  entries: readonly T[],
  characterId: string,
  recentIds: ReadonlySet<string>,
  randomInt: (bound: number) => number,
): T {
  const allowed = entries.filter((e) => !e.not_for.includes(characterId));
  const pool = allowed.length > 0 ? allowed : entries;
  const fresh = pool.filter((e) => !recentIds.has(e.id));
  const finalPool = fresh.length > 0 ? fresh : pool;
  return finalPool[randomInt(finalPool.length)];
}

function pickGuestCharacter(
  characters: readonly BundledCharacter[],
  recentCharacterIds: readonly string[],
  doneToday: boolean,
  todayYmd: string,
  randomInt: (bound: number) => number,
): BundledCharacter {
  const recentSet = new Set(recentCharacterIds);
  const filtered = characters.filter((c) => !recentSet.has(c.id));
  const pool = filtered.length > 0 ? filtered : characters;
  if (doneToday) {
    return pool[randomInt(pool.length)];
  }
  return pool[ofTheDayIndex("local", todayYmd, pool.length)];
}

function requireLlmConfig(config: LlmEndpointConfig | null | undefined): LlmEndpointConfig {
  if (!config || !config.apiKey.trim() || !config.baseUrl.trim() || !config.model.trim()) {
    throw new LlmClientError("请先在设置中配置大语言模型后再进入酒吧", 422, "own_key");
  }
  return config;
}

/**
 * `POST /api/bar/visits`: picks a guest (avoiding recently visited characters from `bar_history`),
 * draws reason/topic/cups/first order, persists the visit to `bar_visits`, and streams SSE events
 * (`visit` -> `line`* -> `memo` -> `waiting` or `failed`).
 */
export function startBarVisit(params: StartBarVisitParams): AsyncGenerator<VisitEvent> {
  const now = params.now ?? new Date();
  const randomInt = params.randomInt ?? defaultRandomInt;
  const drinks = params.drinks ?? listBundledDrinks();
  const barLines = params.barLines ?? getBundledBarLines();
  const barVisits = params.barVisits ?? getBundledBarVisits();
  const characters = params.characters ?? listBundledCharacters();
  const world = params.world ?? getPublicCatalog().world ?? null;

  if (drinks.length === 0 || !barLines || !barVisits || characters.length === 0) {
    throw new BarClosedError();
  }

  const llmConfig = requireLlmConfig(params.llmConfig);
  const db = params.store.getDatabase();
  const today = beijingDayOf(now);
  const doneToday = hasCompletedVisitOnDay(db, today);
  const visitsDone = readTotalCompletedVisits(db);
  const recentCharIds = readRecentHistoryCharacterIds(db, BAR_RECENT_VISITS);

  const character = pickGuestCharacter(characters, recentCharIds, doneToday, today, randomInt);
  const { remembered, recentReasons, recentTopics } = readCharacterVisitHistory(db, character.id);

  const jobDoneToday = readCharacterJobDoneToday(params.store, character.id, params.deviceTimeZone, now);
  let reason: BarReason;
  if (jobDoneToday && randomInt(2) === 0) {
    reason = {
      id: jobDoneToday.name,
      note: jobDoneToday.note,
      mood: null,
      job: true,
    };
  } else {
    const pickedReason = pickFreshEntry(barVisits.reasons, character.id, recentReasons, randomInt);
    reason = {
      id: pickedReason.id,
      note: pickedReason.note,
      mood: pickedReason.mood,
      job: false,
    };
  }

  const pickedTopic = pickFreshEntry(barVisits.topics, character.id, recentTopics, randomInt);
  const cups = drawBarCups(randomInt);
  const known: BarKnown = {
    novice: visitsDone < BAR_NOVICE_VISITS,
    usual: Array.from(new Set(remembered.lastOrders.map(hadWantedDrinkId))),
  };
  const firstOrder = drawBarOrder(character, drinks, [], known, randomInt);

  const drinksById = new Map(drinks.map((d) => [d.id, d]));
  const affinity = readAffinityInTx(db, character.id, now);
  const nowLines: string[] = [
    ...buildAffinityPromptLines(affinity.tier, null),
    ...todayLines(now, character, characters, world),
  ];
  const aboutProducer = buildProducerPrompt(params.store.getProfile());
  const facts = selectTopicFacts(character, pickedTopic.note);

  const sharedPrompt = buildSharedBarPrompt(character, world, now);
  const visitPrompt = buildVisitPromptSection({
    aboutProducer,
    reason,
    topic: pickedTopic,
    cups,
    nowLines,
    remembered,
    now,
    character,
    drinksById,
    facts,
  });

  const visitId = generateVisitId();
  const ask = buildOpeningAsk(firstOrder);
  const enteredIso = now.toISOString();

  const initialState: PersistedVisitState = {
    version: 1,
    status: "writing",
    entered_at: enteredIso,
    entered_on: today,
    touched_at: enteredIso,
    left_at: null,
    reason,
    topic: { id: pickedTopic.id, note: pickedTopic.note },
    cups,
    known,
    shared_prompt: sharedPrompt,
    visit_prompt: visitPrompt,
    orders: [serializeOrder(firstOrder)],
    servings: [],
    written: [],
    drunk: false,
    asking: ask,
  };

  getVisitLlmMap(db).set(visitId, llmConfig);

  return (async function* (): AsyncGenerator<VisitEvent> {
    await deleteActiveVisitsExcept(params.store, visitId);
    await saveVisitState(params.store, visitId, character.id, initialState, 0, 0, enteredIso);

    yield* runBarCall({
      store: params.store,
      visitId,
      character,
      llmConfig,
      state: initialState,
      orders: [firstOrder],
      servings: [],
      ask,
      firstEvent: { type: "visit", visit_id: visitId, character_id: character.id },
      drinks,
      barLines,
      now,
      randomInt,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });
  })();
}

/**
 * `POST /api/bar/visits/{visit_id}/serves`: validates the visit and recipe synchronously
 * (throwing `VisitGoneError`, `NotWaitingError`, or `BrokenDrinkError` before opening SSE),
 * then streams the producer's line, her reaction, and either the next order (`memo` + `waiting`)
 * or farewell + settlement (`done`).
 */
export function serveBarDrink(params: ServeBarDrinkParams): AsyncGenerator<VisitEvent> {
  const now = params.now ?? new Date();
  const randomInt = params.randomInt ?? defaultRandomInt;
  const drinks = params.drinks ?? listBundledDrinks();
  const barLines = params.barLines ?? getBundledBarLines();
  const characters = params.characters ?? listBundledCharacters();

  if (drinks.length === 0 || !barLines) {
    throw new BarClosedError();
  }

  const { row, state } = loadActiveVisitSync(params.store, params.visitId, now);
  if (state.status !== "waiting") {
    throw new NotWaitingError();
  }

  const glass = matchServedDrink(params.served, drinks);
  if (!glass) {
    throw new BrokenDrinkError();
  }

  const character = characters.find((c) => c.id === row.character_id);
  if (!character) {
    throw new VisitGoneError();
  }

  const db = params.store.getDatabase();
  const llmConfig = requireLlmConfig(getVisitLlmMap(db).get(params.visitId) ?? params.llmConfig);
  getVisitLlmMap(db).set(params.visitId, llmConfig);

  const drinksById = new Map(drinks.map((d) => [d.id, d]));
  const orders = state.orders.map((o) => deserializeOrder(o, drinksById));
  const servings = state.servings.map((s) => deserializeServing(s, drinksById));
  if (orders.length === 0) {
    throw new VisitGoneError();
  }

  const currentOrder = orders[orders.length - 1];
  const serving = judgeBarServing(currentOrder, glass, character);
  servings.push(serving);

  const drunk = isCharacterDrunk(character, servings);
  const enjoy = barLines.enjoy[randomInt(barLines.enjoy.length)];

  let ask: string;
  if (servings.length < state.cups && !drunk) {
    const orderedIds = orders.map((o) => o.target.id);
    const nextOrder = drawBarOrder(character, drinks, orderedIds, state.known, randomInt);
    orders.push(nextOrder);
    ask = buildServingAsk(serving, enjoy, nextOrder);
  } else {
    ask = buildFarewellAsk(serving, enjoy, servings, drunk);
  }

  const nowIso = now.toISOString();
  state.status = "writing";
  state.touched_at = nowIso;
  state.drunk = drunk;
  state.orders = orders.map(serializeOrder);
  state.servings = servings.map(serializeServing);
  state.asking = ask;

  return (async function* (): AsyncGenerator<VisitEvent> {
    await saveVisitState(
      params.store,
      params.visitId,
      character.id,
      state,
      servings.length,
      0,
      nowIso,
    );

    yield* runBarCall({
      store: params.store,
      visitId: params.visitId,
      character,
      llmConfig,
      state,
      orders,
      servings,
      ask,
      firstEvent: { type: "line", speaker: "producer", zh: enjoy },
      drinks,
      barLines,
      now,
      randomInt,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });
  })();
}

/**
 * `POST /api/bar/visits/{visit_id}/retry`: retries a previously failed bar LLM call from the
 * persisted `bar_visits.state_json` without losing the drawn order or served progress.
 */
export function retryBarTurn(params: RetryBarTurnParams): AsyncGenerator<VisitEvent> {
  const now = params.now ?? new Date();
  const randomInt = params.randomInt ?? defaultRandomInt;
  const drinks = params.drinks ?? listBundledDrinks();
  const barLines = params.barLines ?? getBundledBarLines();
  const characters = params.characters ?? listBundledCharacters();

  if (drinks.length === 0 || !barLines) {
    throw new BarClosedError();
  }

  const { row, state } = loadActiveVisitSync(params.store, params.visitId, now);
  if (state.status !== "failed") {
    throw new NotFailedError();
  }

  const character = characters.find((c) => c.id === row.character_id);
  if (!character) {
    throw new VisitGoneError();
  }

  const db = params.store.getDatabase();
  const llmConfig = requireLlmConfig(getVisitLlmMap(db).get(params.visitId) ?? params.llmConfig);
  getVisitLlmMap(db).set(params.visitId, llmConfig);

  const drinksById = new Map(drinks.map((d) => [d.id, d]));
  const orders = state.orders.map((o) => deserializeOrder(o, drinksById));
  const servings = state.servings.map((s) => deserializeServing(s, drinksById));

  const nowIso = now.toISOString();
  state.status = "writing";
  state.touched_at = nowIso;

  return (async function* (): AsyncGenerator<VisitEvent> {
    await saveVisitState(
      params.store,
      params.visitId,
      character.id,
      state,
      servings.length,
      0,
      nowIso,
    );

    yield* runBarCall({
      store: params.store,
      visitId: params.visitId,
      character,
      llmConfig,
      state,
      orders,
      servings,
      ask: state.asking,
      firstEvent: null,
      drinks,
      barLines,
      now,
      randomInt,
      fetchImpl: params.fetchImpl,
      signal: params.signal,
    });
  })();
}

/**
 * `DELETE /api/bar/visits/{visit_id}`: leaves and deletes an active bar visit session (HTTP 204).
 * Throws `VisitGoneError` (HTTP 410) if no active visit with `visitId` exists.
 */
export async function leaveBarVisit(
  store: LocalStore,
  visitId: string,
  now: Date = new Date(),
): Promise<void> {
  loadActiveVisitSync(store, visitId, now);
  const db = store.getDatabase();
  getVisitLlmMap(db).delete(visitId);
  await store.enqueueWrite(() => {
    store.getDatabase().run(`DELETE FROM bar_visits WHERE id = ?`, [visitId]);
  });
}
