// In-process API router emulating the Eidolon-SC REST & SSE contract in standalone local mode.
//
// Returns `LocalTransportResponse` objects compatible with `frontend/src/lib/api.ts`'s `json<T>`,
// `expectNoContent`, and `apiTransport.native.ts`'s `LOCAL_SSE_STREAM` fast path without touching
// network sockets or relying on browser-only `ReadableStream` constructors in Hermes.

import type {
  Account,
  Birthday,
  City,
  Gender,
  LastMessage,
  ProducerProfile,
  Recorded,
  SignInOptions,
  TurnEvent,
} from "@/lib/api";
import type { ServedBody } from "@/lib/barMixer";
import type { VisitEvent } from "@/lib/barVisit";
import type { Holiday } from "@/lib/calendar";
import {
  DEFAULT_FISH_AUDIO_MODEL,
  DEFAULT_IMAGE_BASE_URL,
  FISH_AUDIO_MODELS,
  IMAGE_FORMATS,
  localOwnKeys,
  type FishAudioModel,
  type LocalImage,
  type LocalOwnKeys,
} from "@/lib/localOwnKeys";
import { REASONING_EFFORTS } from "@/lib/reasoningEffort";
import type { Placement } from "@/lib/schedule";
import type { StatusService } from "@/lib/serviceStatus";
import { STATS_RANGES, type StatsRange } from "@/lib/stats";
import {
  BarHttpError,
  getBarStatus,
  leaveBarVisit,
  retryBarTurn,
  serveBarDrink,
  startBarVisit,
} from "@mobile/engine/bar/bar";
import { stripDeliveryCues, voicedText } from "@mobile/engine/conversation/deliveryCues";
import {
  LocalConversationEngine,
  MAX_INPUT_LENGTH,
} from "@mobile/engine/conversation/engine";
import { ReplyStreamParser } from "@mobile/engine/conversation/replyFormat";
import {
  busyPackageError,
  DataPackageHttpError,
  exportLocalDataPackage,
  importLocalDataPackage,
  MAX_PACKAGE_BYTES,
  parseIncludeParam,
  tooLargePackageError,
} from "@mobile/engine/dataPackage/dataPackage";
import type { LocalStore } from "@mobile/engine/db/store";
import {
  DEFAULT_GEMINI_EMBEDDING_MODEL,
  DEFAULT_SILICONFLOW_EMBEDDING_BASE_URL,
  DEFAULT_SILICONFLOW_EMBEDDING_MODEL,
  EmbeddingError,
  embeddingModelKey,
  hasUsableEmbeddingConfig,
  testEmbeddingConnection,
} from "@mobile/engine/enhancement/embedding";
import {
  CloudflareJudgeRefusedError,
  DEFAULT_BAILIAN_JUDGE_MODEL,
  DEFAULT_BAILIAN_JUDGE_REGION,
  DEFAULT_CLOUDFLARE_JUDGE_MODEL,
  DEFAULT_GEMINI_JUDGE_MODEL,
  DEFAULT_JEV_BASE_URL,
  DEFAULT_JEV_MODEL,
  JudgeError,
  JudgeRefusedError,
  testJudgeConnection,
} from "@mobile/engine/enhancement/judge";
import {
  clearAllMemories,
  deleteMemory,
  listMemories,
  reembedAllMemories,
} from "@mobile/engine/enhancement/memory";
import {
  DEFAULT_RERANK_MODEL,
  DEFAULT_SILICONFLOW_RERANK_BASE_URL,
  hasUsableRerankConfig,
  RerankError,
  resolveRerankApiKey,
  testRerankConnection,
} from "@mobile/engine/enhancement/rerank";
import {
  EMBEDDING_PROVIDERS,
  JUDGE_BAILIAN_REGIONS,
  JUDGE_OPENAI_PROTOCOLS,
  JUDGE_PROVIDERS,
  RERANK_PROVIDERS,
  type LocalEmbeddingConfig,
  type LocalEnhancementKeys,
  type LocalJudgeConfig,
  type LocalRerankConfig,
} from "@mobile/engine/enhancement/types";
import {
  getHerAchievements,
  recordAchievementProgressInTx,
} from "@mobile/engine/gameplay/achievements";
import {
  applyTurnAffinityInTx,
  getAffinityStatus,
} from "@mobile/engine/gameplay/affinity";
import {
  addCycleRecord,
  CycleNotFoundError,
  CycleRefusedError,
  CyclesOffError,
  deleteCycleRecord,
  getCyclesView,
  isCyclesEnabled,
  setCyclesEnabled,
  updateCycleRecord,
} from "@mobile/engine/gameplay/cycles";
import {
  drawGifts,
  getGiftCatalogInfo,
  getGiftsState,
  giveGift,
  NoDrawsError,
  NoneLeftError,
  NoOneToResetError,
  NoResetCardsError,
  NoSuchCharacterError,
  useResetCard,
} from "@mobile/engine/gameplay/gifts";
import { computeLocalStats } from "@mobile/engine/gameplay/stats";
import {
  deleteLetter,
  getLetterDetail,
  getUnreadLetterCharacterIds,
  listLetters,
  markLetterPopped,
  markLetterRead,
  maybeTriggerLocalLetter,
  synthesizeLetterVoiceBlock,
} from "@mobile/engine/letters/letters";
import { listLlmModels, testLlmConnection } from "@mobile/engine/llm/client";
import {
  describeDynamicEffortHint,
  listDynamicLlmProviders,
  listDynamicProviderModels,
} from "@mobile/engine/llm/modelsDev";
import {
  findProviderPresetByBaseUrl,
  normalizeLlmBaseUrl,
} from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmProtocol,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
import {
  createEmptyLocalPacksStatus,
  LOCAL_PACK_FILES_PREFIX,
  LocalPackError,
  MAX_LOCAL_PACK_CHUNK_BYTES,
  type LocalPackKind,
  type LocalPackProvider,
} from "@mobile/engine/localPacks/packTypes";
import {
  addMomentComment,
  deleteMomentComment,
  getMomentImage,
  getUnseenMomentsCount,
  isMomentsEnabled,
  listMoments,
  maybeTriggerLocalMoment,
  MomentsHttpError,
  setMomentLiked,
  setMomentsEnabled,
} from "@mobile/engine/moments/moments";
import {
  checkOwnImageKey,
  generateImageBytes,
  ImageGenerationError,
} from "@mobile/engine/photos/imageGeneration";
import {
  buildMomentImagePrompt,
} from "@mobile/engine/photos/photoPrompt";
import {
  getPhotoImage,
  getPhotoStatus,
  listPhotosByMessageIds,
} from "@mobile/engine/photos/photos";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
  toApiCharacter,
} from "@mobile/engine/prompt/catalog";
import { japanHolidayName } from "@mobile/engine/prompt/holidays";
import { DEFAULT_TIMEZONE, effectiveTimeZone } from "@mobile/engine/prompt/producer";
import {
  nearestCityOpenMeteo,
  searchCitiesOpenMeteo,
} from "@mobile/engine/prompt/weather";
import {
  getLatestReachOutForConversation,
  getReachOutById,
  hasUnseenReachOut,
  isReachOutsEnabled,
  listReachOutsForConversation,
  markConversationReachOutsSeen,
  maybeTriggerLocalReachOut,
  setReachOutsEnabled,
  toApiReachOut,
} from "@mobile/engine/reachOuts/reachOuts";
import {
  LOCAL_SSE_STREAM,
  type LocalSsePayload,
  type LocalTransportResponse,
} from "@mobile/engine/router/sseSymbol";
import {
  getOpenSchedule,
  getPastScheduleWeeks,
  saveWeekPlacements,
  ScheduleHttpError,
} from "@mobile/engine/schedule/schedule";
import {
  createServiceStatusTracker,
  type ServiceStatusTracker,
} from "@mobile/engine/serviceStatus";
import { checkFishAudioKey, synthesizeFishTts } from "@mobile/engine/voice/fishTts";
import { checkBailianSttKey, checkSonioxSttKey } from "@mobile/engine/voice/sttClient";
import { validateServerOrigin } from "@mobile/runtime/serverOrigin";

const UNSUPPORTED_MESSAGE =
  "当前纯本地模式暂未开启此功能，可在设置中切换自托管服务器。";

const MAX_FORM_OF_ADDRESS_LENGTH = 40;
const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const VALID_EFFORTS: ReadonlySet<string> = new Set(REASONING_EFFORTS);
const EXTRA_BODY_REFUSED = [
  "model",
  "stream",
  "stream_options",
  "messages",
  "input",
  "instructions",
  "system",
  "tools",
  "tool_choice",
] as const;
const VALID_STATS_RANGES: ReadonlySet<string> = new Set(STATS_RANGES);
const VALID_FISH_MODELS: ReadonlySet<string> = new Set(FISH_AUDIO_MODELS);
const HOLIDAY_YEAR_RE = /^[0-9]{1,4}$/;
const MAX_HOLIDAY_CACHE = 16;
const holidayYearCache = new Map<number, Holiday[]>();

const ACCOUNT_DELETE_DRAIN_TIMEOUT_MS = 3_000;

export type AssetUrlMapper = (bundleUrl: string | null) => string | null;

const IDENTITY_ASSET_MAPPER: AssetUrlMapper = (bundleUrl) => bundleUrl;

export type LocalNotificationChangeReason =
  | "reach_outs_toggle"
  | "moments_toggle"
  | "cycles_toggle"
  | "reach_out_seen"
  | "letter_read"
  | "letter_deleted"
  | "account_delete";

export interface LocalNotificationChangeEvent {
  allowPrompt?: boolean;
  reason?: LocalNotificationChangeReason;
  characterId?: string;
  kind?: "reach_out" | "letter";
}

export interface LocalRouterOptions {
  store: LocalStore;
  engine: LocalConversationEngine;
  getSettings: () => LocalLlmSettings | null;
  statusTracker?: ServiceStatusTracker;
  getEnhancementKeys?: () => LocalEnhancementKeys | null;
  setEnhancementKeys?: (keys: LocalEnhancementKeys) => Promise<void> | void;
  /** Optional provider for local own keys (tts/stt/image) when `localStorage` is unavailable (Node/dev/tests). */
  getOwnKeys?: () => LocalOwnKeys | null;
  getAssetSourceUrl?: () => string | null;
  setAssetSourceUrl?: (url: string | null) => Promise<void> | void;
  /** Optional local offline packs store (Spine stands, bar/letter audio, story corpus). */
  localPackProvider?: LocalPackProvider;
  /** Optional callback triggered when notification-related switches, read states, or account deletion occur. */
  onNotificationPrefsChanged?: (opts?: LocalNotificationChangeEvent) => void;
  /** Optional callback triggered whenever local OS notification schedules/tray should be resynced. */
  onLocalNotificationsChanged?: (opts?: LocalNotificationChangeEvent) => void;
  /** Optional hook invoked right before `POST /api/account/delete` wipes SQLite to abort container-managed background work. */
  onBeforeAccountDelete?: () => Promise<void> | void;
  registerAbort?: (controller: AbortController) => () => void;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
  now?: () => Date;
  assetUrlMapper?: AssetUrlMapper;
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function encodeUtf8(str: string): ArrayBuffer {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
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
  return new Uint8Array(bytes).buffer;
}

function statusTextFor(status: number): string {
  switch (status) {
    case 200:
      return "OK";
    case 201:
      return "Created";
    case 204:
      return "No Content";
    case 400:
      return "Bad Request";
    case 404:
      return "Not Found";
    case 405:
      return "Method Not Allowed";
    case 409:
      return "Conflict";
    case 410:
      return "Gone";
    case 413:
      return "Payload Too Large";
    case 422:
      return "Unprocessable Entity";
    case 429:
      return "Too Many Requests";
    case 502:
      return "Bad Gateway";
    case 503:
      return "Service Unavailable";
    case 504:
      return "Gateway Timeout";
    default:
      return "";
  }
}

function jsonResponse(status: number, body: unknown): LocalTransportResponse {
  const serialized = JSON.stringify(body);
  const headers = new Headers({ "content-type": "application/json; charset=utf-8" });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusTextFor(status),
    headers,
    async json() {
      return JSON.parse(serialized);
    },
    async text() {
      return serialized;
    },
    async arrayBuffer() {
      return encodeUtf8(serialized);
    },
  };
}

function packFileResponse(
  bytes: Uint8Array,
  contentType: string,
): LocalTransportResponse {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "public, max-age=3600",
  });
  const isText =
    contentType.toLowerCase().includes("application/json") ||
    contentType.toLowerCase().startsWith("text/");
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers,
    async json() {
      if (!isText) throw new Error("Cannot parse binary pack file as JSON");
      return JSON.parse(new TextDecoder().decode(bytes));
    },
    async text() {
      return isText ? new TextDecoder().decode(bytes) : "";
    },
    async arrayBuffer() {
      return copy.slice(0);
    },
  };
}

function binaryResponse(
  status: number,
  buffer: ArrayBuffer,
  contentType: string,
  extraHeaders?: Record<string, string>,
): LocalTransportResponse {
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "no-store",
    ...(extraHeaders ?? {}),
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusTextFor(status),
    headers,
    async json() {
      throw new Error("Cannot parse binary response as JSON");
    },
    async text() {
      return "";
    },
    async arrayBuffer() {
      return buffer.slice(0);
    },
  };
}

async function extractBinaryBody(body: RequestInit["body"]): Promise<Uint8Array> {
  if (body == null) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }
  if (typeof body === "string") {
    return new Uint8Array(encodeUtf8(body));
  }
  return new Uint8Array(0);
}

function dataPackageErrorResponse(err: DataPackageHttpError): LocalTransportResponse {
  const body: Record<string, unknown> = { detail: err.message };
  if (err.code) body.code = err.code;
  if (err.retryAt) body.retry_at = err.retryAt;
  return jsonResponse(err.status, body);
}

function noContentResponse(): LocalTransportResponse {
  const headers = new Headers();
  return {
    ok: true,
    status: 204,
    statusText: "No Content",
    headers,
    async json() {
      return null;
    },
    async text() {
      return "";
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
  };
}

function sseResponse<T>(payload: LocalSsePayload<T>): LocalTransportResponse {
  const headers = new Headers({ "content-type": "text/event-stream; charset=utf-8" });
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    headers,
    async json() {
      throw new Error("Cannot parse SSE response as JSON");
    },
    async text() {
      return "";
    },
    async arrayBuffer() {
      return new ArrayBuffer(0);
    },
    [LOCAL_SSE_STREAM]: payload as LocalSsePayload<unknown>,
  };
}

function parseBodyRecord(body: RequestInit["body"]): Record<string, unknown> | null {
  if (body == null) return {};
  if (typeof body === "string") {
    if (!body.trim()) return {};
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

function readHeader(headers: HeadersInit | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    for (const [k, v] of headers) {
      if (k.toLowerCase() === target) return v;
    }
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function normalizeProtocol(raw: unknown): LlmProtocol {
  if (raw === "anthropic") return "anthropic";
  if (raw === "responses") return "responses";
  return "openai";
}

function validateAssetSourceUrl(
  input: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, reason: "请输入资源源地址" };
  }
  const checked = validateServerOrigin(trimmed);
  if (!checked.ok) {
    return { ok: false, reason: checked.reason };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: "资源源地址格式无效" };
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${checked.origin}${cleanPath}` };
}

function parseValidLocalImage(raw: unknown): LocalImage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const apiFormat = rec.api_format ?? rec.apiFormat;
  if (!isOneOf(apiFormat, IMAGE_FORMATS)) return null;
  const apiKey = trimString(pickField(rec, "api_key", "apiKey"));
  const model = trimString(rec.model);
  const rawBaseUrl = trimString(pickField(rec, "base_url", "baseUrl"));
  const baseUrl = rawBaseUrl || (apiFormat === "novelai" ? DEFAULT_IMAGE_BASE_URL : "");
  if (!apiKey || !model || !baseUrl) return null;
  return {
    api_format: apiFormat,
    base_url: baseUrl,
    api_key: apiKey,
    model,
  };
}

function mapImageCheckErrorStatus(err: ImageGenerationError): number {
  if (err.reason === "timeout") return 502;
  const msg = err.detail;
  if (
    msg.includes("请填写") ||
    msg.includes("不支持") ||
    msg.includes("无效") ||
    /生图服务返回 (400|401|403|404)\b/.test(msg)
  ) {
    return 422;
  }
  return 502;
}

function normalizeReasoningEffort(raw: unknown): ReasoningEffort | null {
  if (typeof raw === "string" && VALID_EFFORTS.has(raw)) {
    return raw as ReasoningEffort;
  }
  return null;
}

function parseExtraBodyValue(
  raw: unknown,
): { ok: true; value: Record<string, unknown> | null } | { ok: false; detail: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      detail: '额外请求参数需要是一个 JSON 对象，例如 {"enable_thinking": false}',
    };
  }
  const obj = raw as Record<string, unknown>;
  const refused = EXTRA_BODY_REFUSED.filter((key) => key in obj);
  if (refused.length > 0) {
    return {
      ok: false,
      detail: `额外请求参数不能包含 ${refused.map((k) => `「${k}」`).join("、")}：这些由系统生成，改了会弄坏请求`,
    };
  }
  return { ok: true, value: obj };
}

type ParsedOwnLlm =
  | { kind: "absent" }
  | { kind: "invalid"; detail: string }
  | { kind: "present"; config: LlmEndpointConfig };

function parseOwnLlmInput(raw: unknown): ParsedOwnLlm {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { kind: "absent" };
  }
  const rec = raw as Record<string, unknown>;
  const apiKey = typeof rec.api_key === "string" ? rec.api_key.trim() : "";
  const baseUrl = typeof rec.base_url === "string" ? rec.base_url.trim() : "";
  const model = typeof rec.model === "string" ? rec.model.trim() : "";
  if (!apiKey || !baseUrl || !model) {
    return { kind: "absent" };
  }

  const protocol = normalizeProtocol(rec.protocol);
  const rawEffort = rec.reasoning_effort;
  let reasoningEffort: ReasoningEffort | null = null;
  if (rawEffort !== undefined && rawEffort !== null && rawEffort !== "") {
    const normalized = normalizeReasoningEffort(rawEffort);
    if (!normalized) {
      return { kind: "invalid", detail: `不支持的思考强度：${String(rawEffort)}` };
    }
    if (protocol === "anthropic" && normalized === "minimal") {
      return { kind: "invalid", detail: "Anthropic 接口没有「极低」（minimal）这一档" };
    }
    reasoningEffort = normalized;
  }

  const extraChecked = parseExtraBodyValue(rec.extra_body);
  if (!extraChecked.ok) {
    return { kind: "invalid", detail: extraChecked.detail };
  }

  const preset = findProviderPresetByBaseUrl(baseUrl);
  const config: LlmEndpointConfig = {
    providerId: preset?.id ?? "custom",
    protocol,
    baseUrl,
    apiKey,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(extraChecked.value ? { extraBody: extraChecked.value } : {}),
  };
  return { kind: "present", config };
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseProfileBody(
  body: Record<string, unknown>,
): { ok: true; profile: ProducerProfile } | { ok: false; detail: string } {
  const rawAddress =
    typeof body.form_of_address === "string" ? body.form_of_address.trim() : "";
  if (rawAddress.length > MAX_FORM_OF_ADDRESS_LENGTH) {
    return { ok: false, detail: `称呼最多 ${MAX_FORM_OF_ADDRESS_LENGTH} 个字` };
  }

  let gender: Gender | null = null;
  if (body.gender !== null && body.gender !== undefined && body.gender !== "") {
    if (body.gender !== "male" && body.gender !== "female") {
      return { ok: false, detail: "性别参数无效" };
    }
    gender = body.gender;
  }

  const rawTz = typeof body.timezone === "string" ? body.timezone.trim() : "";
  if (rawTz && !isValidTimeZone(rawTz)) {
    return { ok: false, detail: `不认识的时区 ${rawTz}` };
  }

  let birthday: Birthday | null = null;
  if (body.birthday !== null && body.birthday !== undefined) {
    if (typeof body.birthday !== "object" || Array.isArray(body.birthday)) {
      return { ok: false, detail: "生日格式无效" };
    }
    const b = body.birthday as Record<string, unknown>;
    const month = Number(b.month);
    const day = Number(b.day);
    if (
      !Number.isInteger(month) ||
      !Number.isInteger(day) ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > DAYS_IN_MONTH[month]
    ) {
      return { ok: false, detail: `没有 ${b.month} 月 ${b.day} 日这一天` };
    }
    birthday = { month, day };
  }

  let city: City | null = null;
  if (body.city !== null && body.city !== undefined) {
    if (typeof body.city !== "object" || Array.isArray(body.city)) {
      return { ok: false, detail: "城市信息格式无效" };
    }
    const c = body.city as Record<string, unknown>;
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const lat = Number(c.latitude);
    const lon = Number(c.longitude);
    if (
      !name ||
      !Number.isFinite(lat) ||
      lat < -90 ||
      lat > 90 ||
      !Number.isFinite(lon) ||
      lon < -180 ||
      lon > 180
    ) {
      return { ok: false, detail: "城市信息无效" };
    }
    city = {
      name,
      adm2: typeof c.adm2 === "string" ? c.adm2 : "",
      adm1: typeof c.adm1 === "string" ? c.adm1 : "",
      country: typeof c.country === "string" ? c.country : "",
      latitude: lat,
      longitude: lon,
    };
  }

  return {
    ok: true,
    profile: {
      form_of_address: rawAddress || null,
      gender,
      timezone: rawTz || null,
      birthday,
      city,
    },
  };
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function holidaysForYear(year: number): Holiday[] {
  const cached = holidayYearCache.get(year);
  if (cached) return cached;

  const list: Holiday[] = [];
  const yStr = String(year).padStart(4, "0");
  for (let month = 1; month <= 12; month += 1) {
    const dim = daysInCalendarMonth(year, month);
    const mStr = String(month).padStart(2, "0");
    for (let day = 1; day <= dim; day += 1) {
      const name = japanHolidayName(year, month, day);
      if (name) {
        list.push({
          date: `${yStr}-${mStr}-${String(day).padStart(2, "0")}`,
          name,
        });
      }
    }
  }

  if (holidayYearCache.size >= MAX_HOLIDAY_CACHE) {
    const oldest = holidayYearCache.keys().next().value;
    if (oldest !== undefined) holidayYearCache.delete(oldest);
  }
  holidayYearCache.set(year, list);
  return list;
}

function normalizeFishModel(raw: unknown): FishAudioModel | null {
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_FISH_AUDIO_MODEL;
  }
  if (typeof raw === "string" && VALID_FISH_MODELS.has(raw)) {
    return raw as FishAudioModel;
  }
  return null;
}

function readSavedOwnKeys(
  getOwnKeys?: () => LocalOwnKeys | null,
): LocalOwnKeys | null {
  if (getOwnKeys) {
    try {
      const provided = getOwnKeys();
      if (provided) return provided;
    } catch {
      // Fall through to localStorage lookup.
    }
  }
  try {
    if (typeof localStorage === "undefined") return null;
    return localOwnKeys("local");
  } catch {
    return null;
  }
}

function readSavedTtsKey(
  getOwnKeys?: () => LocalOwnKeys | null,
): { apiKey: string; model: FishAudioModel } | null {
  const saved = readSavedOwnKeys(getOwnKeys)?.tts;
  if (!saved?.api_key?.trim()) return null;
  return {
    apiKey: saved.api_key.trim(),
    model: saved.model ?? DEFAULT_FISH_AUDIO_MODEL,
  };
}

function extractTtsCredentials(
  body: Record<string, unknown>,
  getOwnKeys?: () => LocalOwnKeys | null,
): { apiKey: string; model: FishAudioModel } | null {
  const ownKeys =
    body.own_keys && typeof body.own_keys === "object" && !Array.isArray(body.own_keys)
      ? (body.own_keys as Record<string, unknown>)
      : null;
  const bodyTts =
    ownKeys?.tts && typeof ownKeys.tts === "object" && !Array.isArray(ownKeys.tts)
      ? (ownKeys.tts as Record<string, unknown>)
      : null;

  if (bodyTts && typeof bodyTts.api_key === "string" && bodyTts.api_key.trim()) {
    const model = normalizeFishModel(bodyTts.model) ?? DEFAULT_FISH_AUDIO_MODEL;
    return { apiKey: bodyTts.api_key.trim(), model };
  }

  return readSavedTtsKey(getOwnKeys);
}

function compareIsoTimestamps(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function hasUsableLlmEndpoint(
  config: LlmEndpointConfig | null | undefined,
): config is LlmEndpointConfig {
  return Boolean(
    config &&
      config.apiKey.trim().length > 0 &&
      config.baseUrl.trim().length > 0 &&
      config.model.trim().length > 0,
  );
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function trimString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function pickField(rec: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (rec[key] !== undefined && rec[key] !== null) {
      return rec[key];
    }
  }
  return undefined;
}

function parseJudgeCheckBody(
  body: Record<string, unknown>,
):
  | { ok: true; config: LocalJudgeConfig; normalizedBaseUrl?: string }
  | { ok: false; detail: string } {
  const providerRaw = body.provider;
  if (!isOneOf(providerRaw, JUDGE_PROVIDERS)) {
    return { ok: false, detail: "不支持的判断模型服务商" };
  }
  const apiKey = trimString(pickField(body, "api_key", "apiKey"));
  if (!apiKey) {
    return { ok: false, detail: "请填写判断模型 API Key" };
  }

  const rawBaseUrl = trimString(pickField(body, "base_url", "baseUrl"));
  let normalizedBaseUrl: string | undefined;
  if (rawBaseUrl) {
    const checked = normalizeLlmBaseUrl(rawBaseUrl);
    if (!checked.ok) {
      return { ok: false, detail: `判断模型接口地址无效：${checked.reason}` };
    }
    normalizedBaseUrl = checked.url;
  }

  const rawModel = trimString(body.model);
  const accountId = trimString(pickField(body, "account_id", "accountId"));
  const workspaceId = trimString(pickField(body, "workspace_id", "workspaceId"));
  const rawRegion = body.region;
  const rawProtocol = body.protocol;

  switch (providerRaw) {
    case "jev": {
      const base = normalizedBaseUrl ?? DEFAULT_JEV_BASE_URL;
      return {
        ok: true,
        config: {
          provider: "jev",
          apiKey,
          baseUrl: base,
          model: rawModel || DEFAULT_JEV_MODEL,
        },
        normalizedBaseUrl: base,
      };
    }
    case "cloudflare": {
      if (!accountId) {
        return { ok: false, detail: "请填写 Cloudflare 账号 ID" };
      }
      return {
        ok: true,
        config: {
          provider: "cloudflare",
          apiKey,
          accountId,
          model: rawModel || DEFAULT_CLOUDFLARE_JUDGE_MODEL,
        },
      };
    }
    case "bailian": {
      if (!workspaceId && !normalizedBaseUrl) {
        return { ok: false, detail: "请填写阿里云百炼业务空间 ID" };
      }
      let region = DEFAULT_BAILIAN_JUDGE_REGION;
      if (rawRegion !== undefined && rawRegion !== null && rawRegion !== "") {
        if (!isOneOf(rawRegion, JUDGE_BAILIAN_REGIONS)) {
          return { ok: false, detail: `不支持的阿里云百炼地域：${String(rawRegion)}` };
        }
        region = rawRegion;
      }
      return {
        ok: true,
        config: {
          provider: "bailian",
          apiKey,
          ...(workspaceId ? { workspaceId } : {}),
          ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
          region,
          model: rawModel || DEFAULT_BAILIAN_JUDGE_MODEL,
        },
        ...(normalizedBaseUrl ? { normalizedBaseUrl } : {}),
      };
    }
    case "gemini": {
      return {
        ok: true,
        config: {
          provider: "gemini",
          apiKey,
          ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
          model: rawModel || DEFAULT_GEMINI_JUDGE_MODEL,
        },
        ...(normalizedBaseUrl ? { normalizedBaseUrl } : {}),
      };
    }
    case "openai-compat": {
      if (!normalizedBaseUrl) {
        return { ok: false, detail: "请填写判断模型接口地址" };
      }
      if (!rawModel) {
        return { ok: false, detail: "请填写判断模型名称" };
      }
      let protocol: "chat-completions" | "anthropic" = "chat-completions";
      if (rawProtocol !== undefined && rawProtocol !== null && rawProtocol !== "") {
        if (!isOneOf(rawProtocol, JUDGE_OPENAI_PROTOCOLS)) {
          return { ok: false, detail: `不支持的判断模型接口协议：${String(rawProtocol)}` };
        }
        protocol = rawProtocol;
      }
      return {
        ok: true,
        config: {
          provider: "openai-compat",
          apiKey,
          baseUrl: normalizedBaseUrl,
          model: rawModel,
          protocol,
        },
        normalizedBaseUrl,
      };
    }
  }
}

function parseEmbeddingCheckBody(
  body: Record<string, unknown>,
):
  | { ok: true; config: LocalEmbeddingConfig; normalizedBaseUrl?: string }
  | { ok: false; detail: string } {
  const providerRaw = body.provider;
  if (!isOneOf(providerRaw, EMBEDDING_PROVIDERS)) {
    return { ok: false, detail: "不支持的向量化服务商" };
  }
  const apiKey = trimString(pickField(body, "api_key", "apiKey"));
  if (!apiKey) {
    return { ok: false, detail: "请填写向量化服务 API Key" };
  }

  const rawBaseUrl = trimString(pickField(body, "base_url", "baseUrl"));
  let normalizedBaseUrl: string | undefined;
  if (rawBaseUrl) {
    const checked = normalizeLlmBaseUrl(rawBaseUrl);
    if (!checked.ok) {
      return { ok: false, detail: `向量化接口地址无效：${checked.reason}` };
    }
    normalizedBaseUrl = checked.url;
  }

  let dimensions: number | undefined;
  if (body.dimensions !== undefined && body.dimensions !== null && body.dimensions !== "") {
    const dim = Number(body.dimensions);
    if (!Number.isInteger(dim) || dim <= 0) {
      return { ok: false, detail: "向量维度必须是正整数" };
    }
    dimensions = dim;
  }

  const rawModel = trimString(body.model);
  if (providerRaw === "siliconflow") {
    const base = normalizedBaseUrl ?? DEFAULT_SILICONFLOW_EMBEDDING_BASE_URL;
    return {
      ok: true,
      config: {
        provider: "siliconflow",
        apiKey,
        baseUrl: base,
        model: rawModel || DEFAULT_SILICONFLOW_EMBEDDING_MODEL,
        ...(dimensions !== undefined ? { dimensions } : {}),
      },
      normalizedBaseUrl: base,
    };
  }
  if (providerRaw === "gemini") {
    return {
      ok: true,
      config: {
        provider: "gemini",
        apiKey,
        ...(normalizedBaseUrl ? { baseUrl: normalizedBaseUrl } : {}),
        model: rawModel || DEFAULT_GEMINI_EMBEDDING_MODEL,
        ...(dimensions !== undefined ? { dimensions } : {}),
      },
      ...(normalizedBaseUrl ? { normalizedBaseUrl } : {}),
    };
  }
  if (!normalizedBaseUrl) {
    return { ok: false, detail: "请填写向量化接口地址" };
  }
  if (!rawModel) {
    return { ok: false, detail: "请填写向量化模型名称" };
  }
  return {
    ok: true,
    config: {
      provider: "openai-compat",
      apiKey,
      baseUrl: normalizedBaseUrl,
      model: rawModel,
      ...(dimensions !== undefined ? { dimensions } : {}),
    },
    normalizedBaseUrl,
  };
}

function parseRerankCheckBody(
  body: Record<string, unknown>,
  storedEmbeddingApiKey?: string | null,
):
  | {
      ok: true;
      config: LocalRerankConfig;
      embeddingFallbackKey: string | null;
      normalizedBaseUrl?: string;
    }
  | { ok: false; detail: string } {
  const providerRaw = body.provider;
  if (!isOneOf(providerRaw, RERANK_PROVIDERS)) {
    return { ok: false, detail: "不支持的重排服务商" };
  }

  const reuseRaw = pickField(body, "reuse_embedding_key", "reuseEmbeddingKey");
  const reuseEmbeddingKey = reuseRaw === true;
  const ownApiKey = trimString(pickField(body, "api_key", "apiKey"));
  const bodyEmbeddingKey = trimString(
    pickField(body, "embedding_api_key", "embeddingApiKey"),
  );
  const embeddingFallbackKey =
    bodyEmbeddingKey || storedEmbeddingApiKey?.trim() || null;

  const rawBaseUrl = trimString(pickField(body, "base_url", "baseUrl"));
  let normalizedBaseUrl: string | undefined;
  if (rawBaseUrl) {
    const checked = normalizeLlmBaseUrl(rawBaseUrl);
    if (!checked.ok) {
      return { ok: false, detail: `重排接口地址无效：${checked.reason}` };
    }
    normalizedBaseUrl = checked.url;
  }

  const rawModel = trimString(body.model);
  if (providerRaw === "openai-compat") {
    if (!normalizedBaseUrl) {
      return { ok: false, detail: "请填写重排接口地址" };
    }
    if (!rawModel) {
      return { ok: false, detail: "请填写重排模型名称" };
    }
  }

  const base =
    providerRaw === "siliconflow"
      ? (normalizedBaseUrl ?? DEFAULT_SILICONFLOW_RERANK_BASE_URL)
      : normalizedBaseUrl;
  const model =
    rawModel || (providerRaw === "siliconflow" ? DEFAULT_RERANK_MODEL : "");

  const config: LocalRerankConfig = {
    provider: providerRaw,
    ...(ownApiKey ? { apiKey: ownApiKey } : {}),
    reuseEmbeddingKey,
    ...(base ? { baseUrl: base } : {}),
    model,
  };

  if (!resolveRerankApiKey(config, embeddingFallbackKey)) {
    return { ok: false, detail: "请填写重排服务 API Key，或先配置硅基流动检索密钥" };
  }

  return {
    ok: true,
    config,
    embeddingFallbackKey,
    ...(base ? { normalizedBaseUrl: base } : {}),
  };
}

function sanitizeIncomingEnhancementKeys(body: Record<string, unknown>): LocalEnhancementKeys {
  const out: LocalEnhancementKeys = {};
  if (body.judge && typeof body.judge === "object" && !Array.isArray(body.judge)) {
    const parsed = parseJudgeCheckBody(body.judge as Record<string, unknown>);
    if (parsed.ok) out.judge = parsed.config;
  }
  if (
    body.embedding &&
    typeof body.embedding === "object" &&
    !Array.isArray(body.embedding)
  ) {
    const parsed = parseEmbeddingCheckBody(body.embedding as Record<string, unknown>);
    if (parsed.ok) out.embedding = parsed.config;
  }
  if (body.rerank && typeof body.rerank === "object" && !Array.isArray(body.rerank)) {
    const rec = body.rerank as Record<string, unknown>;
    const providerRaw = rec.provider;
    if (isOneOf(providerRaw, RERANK_PROVIDERS)) {
      const model = trimString(rec.model);
      const reuseEmbeddingKey =
        pickField(rec, "reuse_embedding_key", "reuseEmbeddingKey") === true;
      const apiKey = trimString(pickField(rec, "api_key", "apiKey"));
      const rawBaseUrl = trimString(pickField(rec, "base_url", "baseUrl"));
      const checkedBase = rawBaseUrl ? normalizeLlmBaseUrl(rawBaseUrl) : null;
      const baseUrl = checkedBase?.ok ? checkedBase.url : undefined;
      if (model && (apiKey || reuseEmbeddingKey)) {
        out.rerank = {
          provider: providerRaw,
          model,
          ...(apiKey ? { apiKey } : {}),
          ...(typeof pickField(rec, "reuse_embedding_key", "reuseEmbeddingKey") === "boolean"
            ? { reuseEmbeddingKey }
            : {}),
          ...(baseUrl ? { baseUrl } : {}),
        };
      }
    }
  }
  return out;
}

function mapJudgeErrorStatus(err: unknown): number {
  if (err instanceof JudgeRefusedError || err instanceof CloudflareJudgeRefusedError) {
    if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404) {
      return 422;
    }
    if (err.status === 429) return 429;
    return 502;
  }
  if (err instanceof JudgeError) {
    const msg = err.message;
    if (
      msg.includes("无效") ||
      msg.includes("不对") ||
      msg.includes("没有这个") ||
      msg.includes("请填写") ||
      msg.includes("不支持")
    ) {
      return 422;
    }
    return 502;
  }
  return 502;
}

function mapEmbeddingErrorStatus(err: unknown): number {
  if (err instanceof EmbeddingError) {
    if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404) {
      return 422;
    }
    if (err.status === 429) return 429;
    if (!err.transient && !err.status) return 422;
    return 502;
  }
  return 502;
}

function mapRerankErrorStatus(err: unknown): number {
  if (err instanceof RerankError) {
    if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404) {
      return 422;
    }
    if (err.status === 429) return 429;
    if (!err.transient && !err.status) return 422;
    return 502;
  }
  return 502;
}

function extractVoicedJaLines(rawContent: string): string {
  const parser = new ReplyStreamParser();
  parser.feed(rawContent);
  parser.finish();
  const rawSegments = parser.getRawSegments();
  const lines = rawSegments
    .map((seg) => voicedText(seg.ja))
    .filter((line) => line.trim().length > 0);
  if (lines.length > 0) {
    return lines.join("\n");
  }
  return voicedText(rawContent).trim();
}

function mapCycleError(err: unknown): LocalTransportResponse {
  if (err instanceof CyclesOffError) {
    return jsonResponse(409, { detail: err.message });
  }
  if (err instanceof CycleNotFoundError) {
    return jsonResponse(404, { detail: err.message });
  }
  if (err instanceof CycleRefusedError) {
    const payload: Record<string, unknown> = {
      detail: err.message,
      reason: err.reason,
    };
    if (err.overlapping) {
      payload.overlapping = err.overlapping;
    }
    return jsonResponse(422, payload);
  }
  throw err;
}

export class LocalRouter {
  private readonly store: LocalStore;
  private readonly engine: LocalConversationEngine;
  private readonly getSettings: () => LocalLlmSettings | null;
  private readonly statusTracker: ServiceStatusTracker;
  private readonly getEnhancementKeys?: () => LocalEnhancementKeys | null;
  private readonly setEnhancementKeys?: (keys: LocalEnhancementKeys) => Promise<void> | void;
  private readonly getOwnKeys?: () => LocalOwnKeys | null;
  private readonly getAssetSourceUrl?: () => string | null;
  private readonly setAssetSourceUrl?: (url: string | null) => Promise<void> | void;
  private readonly localPackProvider?: LocalPackProvider;
  private readonly onNotificationPrefsChanged?: (opts?: LocalNotificationChangeEvent) => void;
  private readonly onLocalNotificationsChanged?: (opts?: LocalNotificationChangeEvent) => void;
  private readonly onBeforeAccountDelete?: () => Promise<void> | void;
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly webSocketImpl?: typeof WebSocket;
  private readonly now: () => Date;
  private readonly assetUrlMapper: AssetUrlMapper;
  private readonly activeTurnConversations = new Set<string>();
  private readonly activeAborts = new Set<AbortController>();
  private readonly pendingBackgroundTasks = new Set<Promise<void>>();
  private deletingAccount = false;
  private dataPackageBusy = false;
  private fallbackEnhancementKeys: LocalEnhancementKeys | null = null;
  private fallbackAssetSourceUrl: string | null = null;

  constructor(opts: LocalRouterOptions) {
    this.store = opts.store;
    this.engine = opts.engine;
    this.getSettings = opts.getSettings;
    this.statusTracker = opts.statusTracker ?? createServiceStatusTracker();
    this.getEnhancementKeys = opts.getEnhancementKeys;
    this.setEnhancementKeys = opts.setEnhancementKeys;
    this.getOwnKeys = opts.getOwnKeys;
    this.getAssetSourceUrl = opts.getAssetSourceUrl;
    this.setAssetSourceUrl = opts.setAssetSourceUrl;
    this.localPackProvider = opts.localPackProvider;
    this.onNotificationPrefsChanged = opts.onNotificationPrefsChanged;
    this.onLocalNotificationsChanged = opts.onLocalNotificationsChanged;
    this.onBeforeAccountDelete = opts.onBeforeAccountDelete;
    this.registerAbort = opts.registerAbort;
    this.fetchImpl = opts.fetchImpl;
    this.webSocketImpl = opts.webSocketImpl;
    this.now = opts.now ?? (() => new Date());
    this.assetUrlMapper = opts.assetUrlMapper ?? IDENTITY_ASSET_MAPPER;
  }

  /** Waits for all in-flight router-initiated background tasks (reach-outs, letters, moments, re-embedding) to settle. */
  async waitForPendingBackground(): Promise<void> {
    if (this.pendingBackgroundTasks.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingBackgroundTasks));
  }

  private notifyLocalNotificationsChanged(event: LocalNotificationChangeEvent): void {
    this.onNotificationPrefsChanged?.(event);
    this.onLocalNotificationsChanged?.(event);
  }

  private trackAbortController(controller: AbortController): () => void {
    this.activeAborts.add(controller);
    const unregisterExternal = this.registerAbort?.(controller);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeAborts.delete(controller);
      unregisterExternal?.();
    };
  }

  private abortAllActive(): void {
    const controllers = Array.from(this.activeAborts);
    this.activeAborts.clear();
    for (const controller of controllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on already-settled controllers.
      }
    }
  }

  private trackBackgroundTask(work: (signal: AbortSignal) => Promise<unknown>): void {
    if (this.deletingAccount || this.store.isClosed) return;
    const controller = new AbortController();
    const release = this.trackAbortController(controller);
    const task = (async () => {
      try {
        if (controller.signal.aborted || this.store.isClosed) return;
        await work(controller.signal);
      } catch {
        // Router background tasks are strictly best-effort.
      } finally {
        release();
      }
    })();
    this.pendingBackgroundTasks.add(task);
    void task.finally(() => {
      this.pendingBackgroundTasks.delete(task);
    });
  }

  private readEnhancementKeys(): LocalEnhancementKeys | null {
    if (this.getEnhancementKeys) {
      return this.getEnhancementKeys();
    }
    return this.fallbackEnhancementKeys;
  }

  private readAssetSourceUrl(): string | null {
    const raw = this.getAssetSourceUrl
      ? this.getAssetSourceUrl()
      : this.fallbackAssetSourceUrl;
    if (!raw || !raw.trim()) return null;
    const checked = validateAssetSourceUrl(raw);
    return checked.ok ? checked.url : null;
  }

  private buildLocalAccount(): Account {
    return {
      id: "local",
      name: "制作人",
      sign_in_methods: [],
      is_admin: false,
      exempting_keys: ["llm"],
      reach_outs: isReachOutsEnabled(this.store),
      cycles: isCyclesEnabled(this.store),
      moments: isMomentsEnabled(this.store),
      letters: true,
      sponsor_version: null,
      deployer_tts: false,
    };
  }

  private getVisibleStatusServices(): StatusService[] {
    const visible: StatusService[] = ["chat_llm"];
    const settings = this.getSettings();
    if (hasUsableLlmEndpoint(settings?.background)) {
      visible.push("memory_llm");
    }
    const ownKeys = readSavedOwnKeys(this.getOwnKeys);
    if (ownKeys?.tts?.api_key?.trim()) {
      visible.push("tts");
    }
    if (ownKeys?.stt?.api_key?.trim()) {
      visible.push("stt");
    }
    const enh = this.readEnhancementKeys();
    if (enh?.judge?.apiKey?.trim()) {
      visible.push("judge");
    }
    if (hasUsableEmbeddingConfig(enh?.embedding)) {
      visible.push("embedding");
    }
    if (hasUsableRerankConfig(enh?.rerank, enh?.embedding?.apiKey)) {
      visible.push("rerank");
    }
    if (parseValidLocalImage(ownKeys?.image)) {
      visible.push("image");
    }
    return visible;
  }

  async handle(path: string, init: RequestInit = {}): Promise<LocalTransportResponse> {
    const method = (init.method ?? "GET").toUpperCase();
    const url = new URL(path, "http://local.invalid");
    const pathname = url.pathname;
    const query = url.searchParams;
    const deviceTimeZone = readHeader(init.headers, "x-timezone");

    // 1. Auth, account, switches, deletion & key probes
    if (pathname === "/api/auth/providers" && method === "GET") {
      const signInOptions: SignInOptions = {
        providers: [],
        dev_login: false,
        contact: null,
      };
      return jsonResponse(200, signInOptions);
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      return noContentResponse();
    }

    if (pathname === "/api/account" && method === "GET") {
      return jsonResponse(200, this.buildLocalAccount());
    }

    if (pathname === "/api/account/logout-everywhere" && method === "POST") {
      return noContentResponse();
    }

    if (pathname === "/api/account/reach-outs" && method === "PUT") {
      const body = parseBodyRecord(init.body);
      if (!body || typeof body.on !== "boolean") {
        return jsonResponse(422, { detail: "请指定搭话开关状态" });
      }
      await setReachOutsEnabled(this.store, body.on);
      this.notifyLocalNotificationsChanged({
        allowPrompt: body.on,
        reason: "reach_outs_toggle",
      });
      return noContentResponse();
    }

    if (pathname === "/api/account/cycles" && method === "PUT") {
      const body = parseBodyRecord(init.body);
      if (!body || typeof body.on !== "boolean") {
        return jsonResponse(422, { detail: "请指定周期开关状态" });
      }
      await setCyclesEnabled(this.store, body.on);
      this.notifyLocalNotificationsChanged({
        allowPrompt: body.on,
        reason: "cycles_toggle",
      });
      return noContentResponse();
    }

    if (pathname === "/api/account/moments" && method === "PUT") {
      const body = parseBodyRecord(init.body);
      if (!body || typeof body.on !== "boolean") {
        return jsonResponse(422, { detail: "请指定朋友圈开关状态" });
      }
      await setMomentsEnabled(this.store, body.on);
      this.notifyLocalNotificationsChanged({
        allowPrompt: body.on,
        reason: "moments_toggle",
      });
      return noContentResponse();
    }

    if (pathname === "/api/account/delete" && method === "POST") {
      const body = parseBodyRecord(init.body);
      if (!body || body.confirm !== true) {
        return jsonResponse(422, { detail: "需要确认才能删除全部数据" });
      }
      // Image validation can yield while a package is being restored. Prevent
      // a late import transaction from re-populating a cleared account.
      if (this.dataPackageBusy) return dataPackageErrorResponse(busyPackageError());
      this.deletingAccount = true;
      try {
        this.abortAllActive();
        if (this.onBeforeAccountDelete) {
          await this.onBeforeAccountDelete();
        }
        await waitWithTimeout(
          Promise.allSettled([
            this.engine.waitForPendingBackground(),
            this.waitForPendingBackground(),
          ]),
          ACCOUNT_DELETE_DRAIN_TIMEOUT_MS,
        );
        await this.store.resetAllUserData();
      } finally {
        this.deletingAccount = false;
      }
      this.notifyLocalNotificationsChanged({
        allowPrompt: false,
        reason: "account_delete",
      });
      return noContentResponse();
    }

    if (pathname === "/api/account/data-package/export-check" && method === "GET") {
      try {
        parseIncludeParam(query.get("include"));
        if (this.dataPackageBusy || this.deletingAccount) {
          throw busyPackageError();
        }
        return noContentResponse();
      } catch (err) {
        if (err instanceof DataPackageHttpError) {
          return dataPackageErrorResponse(err);
        }
        throw err;
      }
    }

    if (pathname === "/api/account/data-package" && method === "GET") {
      try {
        const categories = parseIncludeParam(query.get("include"));
        if (this.dataPackageBusy || this.deletingAccount) {
          throw busyPackageError();
        }
        this.dataPackageBusy = true;
        try {
          const { bytes, filename } = await exportLocalDataPackage(
            this.store,
            categories,
            this.now(),
          );
          const buffer = bytes.slice().buffer;
          return binaryResponse(200, buffer, "application/zip", {
            "content-disposition": `attachment; filename="${filename}"`,
          });
        } finally {
          this.dataPackageBusy = false;
        }
      } catch (err) {
        if (err instanceof DataPackageHttpError) {
          return dataPackageErrorResponse(err);
        }
        throw err;
      }
    }

    if (pathname === "/api/account/data-package" && method === "POST") {
      try {
        const categories = parseIncludeParam(query.get("include"));
        const rawLength = readHeader(init.headers, "content-length");
        if (rawLength) {
          const declared = Number.parseInt(rawLength, 10);
          if (Number.isFinite(declared) && declared > MAX_PACKAGE_BYTES) {
            throw tooLargePackageError();
          }
        }
        if (this.dataPackageBusy || this.deletingAccount) {
          throw busyPackageError();
        }
        this.dataPackageBusy = true;
        try {
          const bytes = await extractBinaryBody(init.body);
          const imported = await importLocalDataPackage(this.store, bytes, categories, {
            allowLegacyMobilePhotos: true,
            deviceTimeZone: deviceTimeZone ?? DEFAULT_TIMEZONE,
            now: this.now(),
          });
          if (imported.memories > 0 && !this.store.isClosed) {
            const emb = this.readEnhancementKeys()?.embedding;
            if (hasUsableEmbeddingConfig(emb)) {
              this.trackBackgroundTask((signal) =>
                reembedAllMemories(this.store, emb, {
                  fetchImpl: this.fetchImpl,
                  statusTracker: this.statusTracker,
                  signal,
                }),
              );
            }
          }
          return jsonResponse(200, imported);
        } finally {
          this.dataPackageBusy = false;
        }
      } catch (err) {
        if (err instanceof DataPackageHttpError) {
          return dataPackageErrorResponse(err);
        }
        throw err;
      }
    }

    if (pathname === "/api/account/keys/exemption" && method === "GET") {
      const rawOwn = query.get("own") ?? "";
      const services = new Set(
        rawOwn
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      return jsonResponse(200, {
        turns: services.has("llm"),
        calls: services.has("llm") && services.has("tts") && services.has("stt"),
      });
    }

    if (pathname === "/api/account/keys/llm/providers" && method === "GET") {
      return jsonResponse(200, {
        providers: listDynamicLlmProviders(this.store, {
          fetchImpl: this.fetchImpl,
          now: this.now(),
        }),
      });
    }

    const llmProviderModelsMatch =
      /^\/api\/account\/keys\/llm\/providers\/([^/]+)\/models$/.exec(pathname);
    if (llmProviderModelsMatch && method === "GET") {
      const providerId = safeDecode(llmProviderModelsMatch[1]);
      return jsonResponse(200, {
        models: listDynamicProviderModels(this.store, providerId, {
          fetchImpl: this.fetchImpl,
          now: this.now(),
        }),
      });
    }

    if (pathname === "/api/account/keys/llm/efforts" && method === "GET") {
      const protocol = query.get("protocol") ?? "chat-completions";
      const baseUrl = query.get("base_url") ?? "";
      const model = query.get("model") ?? "";
      return jsonResponse(
        200,
        describeDynamicEffortHint(this.store, protocol, baseUrl, model, {
          fetchImpl: this.fetchImpl,
          now: this.now(),
        }),
      );
    }

    if (pathname === "/api/account/keys/llm/check" && method === "POST") {
      return this.handleLlmCheck(init);
    }

    if (pathname === "/api/account/keys/memory-llm/check" && method === "POST") {
      return this.handleLlmCheck(init);
    }

    if (pathname === "/api/account/keys/judge/check" && method === "POST") {
      return this.handleJudgeCheck(init);
    }

    if (pathname === "/api/account/keys/embedding/check" && method === "POST") {
      return this.handleEmbeddingCheck(init);
    }

    if (pathname === "/api/account/keys/rerank/check" && method === "POST") {
      return this.handleRerankCheck(init);
    }

    if (pathname === "/api/local/enhancement-keys" && method === "PUT") {
      return this.handleSyncEnhancementKeys(init);
    }

    if (pathname === "/api/local/asset-source" && method === "GET") {
      return jsonResponse(200, { url: this.readAssetSourceUrl() });
    }

    if (pathname === "/api/local/asset-source" && method === "PUT") {
      return this.handleSetAssetSourceUrl(init);
    }

    // 1b. Standalone local offline asset packs & story corpus management
    if (pathname === "/api/local/packs" && method === "GET") {
      return jsonResponse(
        200,
        this.localPackProvider
          ? this.localPackProvider.getStatus()
          : createEmptyLocalPacksStatus(),
      );
    }

    if (pathname === "/api/local/packs/upload/start" && method === "POST") {
      return this.handleLocalPackUploadStart(init);
    }

    const packUploadChunkMatch = /^\/api\/local\/packs\/upload\/([^/]+)\/chunk$/.exec(pathname);
    if (packUploadChunkMatch && method === "PUT") {
      return this.handleLocalPackUploadChunk(safeDecode(packUploadChunkMatch[1]), init);
    }

    const packUploadCommitMatch = /^\/api\/local\/packs\/upload\/([^/]+)\/commit$/.exec(pathname);
    if (packUploadCommitMatch && method === "POST") {
      return this.handleLocalPackUploadCommit(safeDecode(packUploadCommitMatch[1]));
    }

    const packUploadAbortMatch = /^\/api\/local\/packs\/upload\/([^/]+)$/.exec(pathname);
    if (packUploadAbortMatch && method === "DELETE") {
      if (!this.localPackProvider) {
        return jsonResponse(503, { detail: "当前环境不支持本地素材包导入" });
      }
      await this.localPackProvider.abortUpload(safeDecode(packUploadAbortMatch[1]));
      return noContentResponse();
    }

    if (pathname === "/api/local/packs/import-url" && method === "POST") {
      return this.handleLocalPackImportUrl(init);
    }

    if (
      pathname.startsWith(`${LOCAL_PACK_FILES_PREFIX}/`) &&
      (method === "GET" || method === "HEAD")
    ) {
      return this.handleLocalPackFile(
        pathname.slice(`${LOCAL_PACK_FILES_PREFIX}/`.length),
        method === "HEAD",
      );
    }

    const packKindDeleteMatch = /^\/api\/local\/packs\/(stand|audio|stories)$/.exec(pathname);
    if (packKindDeleteMatch && method === "DELETE") {
      if (!this.localPackProvider) {
        return jsonResponse(503, { detail: "当前环境不支持本地素材包管理" });
      }
      const nextStatus = await this.localPackProvider.removePack(
        packKindDeleteMatch[1] as LocalPackKind,
      );
      return jsonResponse(200, nextStatus);
    }

    if (pathname === "/api/account/keys/llm/models" && method === "POST") {
      return this.handleLlmModels(init);
    }

    if (pathname === "/api/account/keys/tts/check" && method === "POST") {
      return this.handleTtsCheck(init);
    }

    if (pathname === "/api/account/keys/stt/check" && method === "POST") {
      return this.handleSttCheck(init);
    }

    if (pathname === "/api/account/keys/image/check" && method === "POST") {
      return this.handleImageCheck(init);
    }

    // 2. Stats & calendar holidays
    if (pathname === "/api/stats" && method === "GET") {
      const rawRange = query.get("range") ?? "all";
      if (!VALID_STATS_RANGES.has(rawRange)) {
        return jsonResponse(422, { detail: "不支持的统计时间范围" });
      }
      return jsonResponse(
        200,
        computeLocalStats(
          this.store,
          rawRange as StatsRange,
          deviceTimeZone,
          this.now(),
        ),
      );
    }

    if (pathname === "/api/calendar/holidays" && method === "GET") {
      const rawYear = query.get("year") ?? "";
      if (!HOLIDAY_YEAR_RE.test(rawYear)) {
        return jsonResponse(200, []);
      }
      return jsonResponse(200, holidaysForYear(Number(rawYear)));
    }

    // 3. Characters, affinity, achievements & character gifts
    if (pathname === "/api/characters" && method === "GET") {
      const catalog = getPublicCatalog();
      const mapper = this.assetUrlMapper;
      const externalStandUrl = this.readAssetSourceUrl();
      const characters = listBundledCharacters().map((char) => {
        const hasLocalStand =
          char.idol_id !== null &&
          Boolean(this.localPackProvider?.hasFile(`outfits/${char.idol_id}.json`));
        const standAssetsUrl = hasLocalStand ? LOCAL_PACK_FILES_PREFIX : externalStandUrl;
        const apiChar = toApiCharacter(char, catalog.world, standAssetsUrl);
        if (mapper === IDENTITY_ASSET_MAPPER) {
          return apiChar;
        }
        return {
          ...apiChar,
          avatar_url: mapper(apiChar.avatar_url),
          scsp_avatar_url: mapper(apiChar.scsp_avatar_url),
          background_url: mapper(apiChar.background_url),
        };
      });
      return jsonResponse(200, characters);
    }

    const affinityMatch = /^\/api\/characters\/([^/]+)\/affinity$/.exec(pathname);
    if (affinityMatch && method === "GET") {
      const characterId = safeDecode(affinityMatch[1]);
      if (!getBundledCharacter(characterId)) {
        return jsonResponse(404, { detail: "角色不存在" });
      }
      return jsonResponse(200, getAffinityStatus(this.store, characterId, this.now()));
    }

    const achievementsMatch = /^\/api\/characters\/([^/]+)\/achievements$/.exec(pathname);
    if (achievementsMatch && method === "GET") {
      const characterId = safeDecode(achievementsMatch[1]);
      if (!getBundledCharacter(characterId)) {
        return jsonResponse(404, { detail: "角色不存在" });
      }
      return jsonResponse(200, getHerAchievements(this.store, characterId));
    }

    const giveGiftMatch = /^\/api\/characters\/([^/]+)\/gifts$/.exec(pathname);
    if (giveGiftMatch && method === "POST") {
      const characterId = safeDecode(giveGiftMatch[1]);
      const body = parseBodyRecord(init.body);
      const giftId = typeof body?.gift_id === "string" ? body.gift_id.trim() : "";
      if (!giftId) {
        return jsonResponse(422, { detail: "缺少 gift_id" });
      }
      try {
        const given = await giveGift(this.store, characterId, giftId, {
          deviceTimeZone,
          now: this.now(),
        });
        return jsonResponse(200, given);
      } catch (err) {
        if (err instanceof NoSuchCharacterError) {
          return jsonResponse(404, { detail: err.message });
        }
        if (err instanceof NoneLeftError) {
          return jsonResponse(409, { detail: err.message });
        }
        throw err;
      }
    }

    // 4. Gifts wallet, catalog, draws & reset cards
    if (pathname === "/api/gifts" && method === "GET") {
      return jsonResponse(200, await getGiftsState(this.store, undefined, this.now()));
    }

    if (pathname === "/api/gifts/catalog" && method === "GET") {
      return jsonResponse(200, getGiftCatalogInfo());
    }

    if (pathname === "/api/gifts/draws" && method === "POST") {
      const body = parseBodyRecord(init.body);
      if (!body) return jsonResponse(422, { detail: "请求体格式无效" });
      try {
        const result = await drawGifts(this.store, body.all === true, {
          now: this.now(),
        });
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof NoDrawsError) {
          return jsonResponse(409, { detail: err.message });
        }
        throw err;
      }
    }

    if (pathname === "/api/gifts/resets" && method === "POST") {
      try {
        const result = await useResetCard(this.store, { now: this.now() });
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof NoResetCardsError || err instanceof NoOneToResetError) {
          return jsonResponse(409, { detail: err.message });
        }
        throw err;
      }
    }

    // 5. Cycles records & estimates
    if (pathname === "/api/cycles" && method === "GET") {
      return jsonResponse(200, getCyclesView(this.store, deviceTimeZone, this.now()));
    }

    const cycleRecordByIdMatch = /^\/api\/cycles\/records\/([^/]+)$/.exec(pathname);
    if (cycleRecordByIdMatch && method === "PUT") {
      const recordId = safeDecode(cycleRecordByIdMatch[1]);
      const body = parseBodyRecord(init.body);
      if (
        !body ||
        typeof body.first_day !== "string" ||
        typeof body.days !== "number"
      ) {
        return jsonResponse(422, { detail: "周期记录参数无效" });
      }
      try {
        const her = await updateCycleRecord(
          this.store,
          recordId,
          body.first_day,
          body.days,
          deviceTimeZone,
          this.now(),
        );
        return jsonResponse(200, her);
      } catch (err) {
        return mapCycleError(err);
      }
    }

    if (cycleRecordByIdMatch && method === "DELETE") {
      const recordId = safeDecode(cycleRecordByIdMatch[1]);
      try {
        const her = await deleteCycleRecord(
          this.store,
          recordId,
          deviceTimeZone,
          this.now(),
        );
        return jsonResponse(200, her);
      } catch (err) {
        return mapCycleError(err);
      }
    }

    const cycleAddMatch = /^\/api\/cycles\/([^/]+)\/records$/.exec(pathname);
    if (cycleAddMatch && method === "POST") {
      const characterId = safeDecode(cycleAddMatch[1]);
      const body = parseBodyRecord(init.body);
      if (
        !body ||
        typeof body.first_day !== "string" ||
        typeof body.days !== "number"
      ) {
        return jsonResponse(422, { detail: "周期记录参数无效" });
      }
      try {
        const her = await addCycleRecord(
          this.store,
          characterId,
          body.first_day,
          body.days,
          deviceTimeZone,
          this.now(),
        );
        return jsonResponse(200, her);
      } catch (err) {
        return mapCycleError(err);
      }
    }

    // 6. Conversations, turns, reach-outs & read-aloud
    if (pathname === "/api/conversations/latest" && method === "GET") {
      return this.handleLatestConversations(deviceTimeZone);
    }

    if (pathname === "/api/conversations" && method === "GET") {
      const characterId = query.get("character_id")?.trim() ?? "";
      if (!characterId) {
        return jsonResponse(422, { detail: "缺少 character_id 参数" });
      }
      return jsonResponse(200, this.store.listConversations(characterId));
    }

    if (pathname === "/api/conversations" && method === "POST") {
      const body = parseBodyRecord(init.body);
      if (!body) return jsonResponse(422, { detail: "请求体格式无效" });
      const characterId =
        typeof body.character_id === "string" ? body.character_id.trim() : "";
      if (!characterId) {
        return jsonResponse(422, { detail: "缺少 character_id" });
      }
      if (!getBundledCharacter(characterId)) {
        return jsonResponse(404, { detail: "角色不存在" });
      }
      const created = await this.store.createConversation(characterId);
      return jsonResponse(201, created);
    }

    const reachOutReadAloudMatch =
      /^\/api\/conversations\/([^/]+)\/reach-outs\/([^/]+)\/read-aloud$/.exec(pathname);
    if (reachOutReadAloudMatch && method === "POST") {
      const conversationId = safeDecode(reachOutReadAloudMatch[1]);
      const reachOutIdRaw = safeDecode(reachOutReadAloudMatch[2]);
      return this.handleReachOutReadAloud(conversationId, reachOutIdRaw, init);
    }

    const readAloudMatch =
      /^\/api\/conversations\/([^/]+)\/messages\/([^/]+)\/read-aloud$/.exec(pathname);
    if (readAloudMatch && method === "POST") {
      const conversationId = safeDecode(readAloudMatch[1]);
      const msgIdRaw = safeDecode(readAloudMatch[2]);
      return this.handleReadAloud(conversationId, msgIdRaw, init);
    }

    const messagesMatch = /^\/api\/conversations\/([^/]+)\/messages$/.exec(pathname);
    if (messagesMatch && method === "GET") {
      const conversationId = safeDecode(messagesMatch[1]);
      const conversation = this.store.getConversation(conversationId);
      if (!conversation) {
        return jsonResponse(404, { detail: "对话不存在" });
      }
      const baseItems = this.store.listMessages(conversationId);
      const characterMsgIds: number[] = [];
      for (const item of baseItems) {
        if (!("type" in item) && item.role === "character") {
          characterMsgIds.push(item.id);
        }
      }
      const photosByMessage = listPhotosByMessageIds(this.store, characterMsgIds);
      const enrichedMessages: Recorded[] =
        photosByMessage.size > 0
          ? baseItems.map((item) => {
              if ("type" in item || item.role !== "character") return item;
              const photo = photosByMessage.get(item.id);
              return photo ? { ...item, photo } : item;
            })
          : baseItems;
      const reachOuts = listReachOutsForConversation(this.store, conversationId).map(
        toApiReachOut,
      );
      const merged: Recorded[] =
        reachOuts.length > 0
          ? [...enrichedMessages, ...reachOuts].sort((a, b) => {
              const cmp = compareIsoTimestamps(a.created_at, b.created_at);
              if (cmp !== 0) return cmp;
              return a.id - b.id;
            })
          : enrichedMessages;
      const hadUnseenReachOut = hasUnseenReachOut(this.store, conversationId);
      if (hadUnseenReachOut) {
        await markConversationReachOutsSeen(this.store, conversationId);
        this.notifyLocalNotificationsChanged({
          allowPrompt: false,
          reason: "reach_out_seen",
          characterId: conversation.character_id,
          kind: "reach_out",
        });
      }
      return jsonResponse(200, merged);
    }

    const turnsMatch = /^\/api\/conversations\/([^/]+)\/turns$/.exec(pathname);
    if (turnsMatch && method === "POST") {
      const conversationId = safeDecode(turnsMatch[1]);
      return this.handleTurns(conversationId, init);
    }

    const convMatch = /^\/api\/conversations\/([^/]+)$/.exec(pathname);
    if (convMatch && method === "DELETE") {
      const conversationId = safeDecode(convMatch[1]);
      const outcome = await this.store.deleteConversation(conversationId);
      if (outcome === "not_found") {
        return jsonResponse(404, { detail: "对话不存在" });
      }
      if (outcome === "is_current") {
        return jsonResponse(409, {
          detail: "当前对话不能删除，请先开启新对话",
          code: "is_current",
        });
      }
      return noContentResponse();
    }

    // 7. Producer profile & cities
    if (pathname === "/api/profile" && method === "GET") {
      return jsonResponse(200, { ...this.store.getProfile(), finds_cities: true });
    }

    if (pathname === "/api/profile" && method === "PUT") {
      const body = parseBodyRecord(init.body);
      if (!body) return jsonResponse(422, { detail: "请求体格式无效" });
      const parsed = parseProfileBody(body);
      if (!parsed.ok) {
        return jsonResponse(422, { detail: parsed.detail });
      }
      const saved = await this.store.saveProfile(parsed.profile);
      return jsonResponse(200, { ...saved, finds_cities: true });
    }

    if (pathname === "/api/cities" && method === "GET") {
      const q = query.get("q")?.trim() ?? "";
      if (!q) {
        return jsonResponse(200, { cities: [] });
      }
      try {
        const cities = await searchCitiesOpenMeteo(q, this.fetchImpl, init.signal ?? undefined);
        return jsonResponse(200, { cities });
      } catch {
        return jsonResponse(502, { detail: "搜索城市失败，请稍后再试" });
      }
    }

    if (pathname === "/api/cities/nearest" && method === "GET") {
      const latRaw = query.get("latitude");
      const lonRaw = query.get("longitude");
      const lat = latRaw !== null ? Number(latRaw) : NaN;
      const lon = lonRaw !== null ? Number(lonRaw) : NaN;
      if (
        !Number.isFinite(lat) ||
        lat < -90 ||
        lat > 90 ||
        !Number.isFinite(lon) ||
        lon < -180 ||
        lon > 180
      ) {
        return jsonResponse(422, { detail: "经纬度参数无效" });
      }
      try {
        const city = await nearestCityOpenMeteo(
          lat,
          lon,
          this.fetchImpl,
          init.signal ?? undefined,
        );
        return jsonResponse(200, { city });
      } catch {
        return jsonResponse(502, { detail: "定位附近城市失败，请稍后再试" });
      }
    }

    // 8. Memories
    if (pathname === "/api/memories" && method === "GET") {
      return jsonResponse(200, listMemories(this.store));
    }
    if (pathname === "/api/memories" && method === "DELETE") {
      await clearAllMemories(this.store);
      return noContentResponse();
    }
    const memoryDeleteMatch = /^\/api\/memories\/([^/]+)$/.exec(pathname);
    if (memoryDeleteMatch && method === "DELETE") {
      const rawId = safeDecode(memoryDeleteMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "没有这条记忆" });
      }
      const deleted = await deleteMemory(this.store, Number(rawId));
      if (!deleted) {
        return jsonResponse(404, { detail: "没有这条记忆" });
      }
      return noContentResponse();
    }

    // 9. Weekly schedule
    if (pathname === "/api/schedule" && method === "GET") {
      const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
      try {
        return jsonResponse(200, await getOpenSchedule(this.store, tz, this.now()));
      } catch (err) {
        if (err instanceof ScheduleHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    if (pathname === "/api/schedule/weeks" && method === "GET") {
      const from = query.get("from")?.trim() ?? "";
      const to = query.get("to")?.trim() ?? "";
      if (!from || !to) {
        return jsonResponse(422, { detail: "缺少 from 或 to 参数" });
      }
      const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
      try {
        return jsonResponse(
          200,
          await getPastScheduleWeeks(this.store, from, to, tz, this.now()),
        );
      } catch (err) {
        if (err instanceof ScheduleHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    const scheduleWeekMatch = /^\/api\/schedule\/weeks\/([^/]+)$/.exec(pathname);
    if (scheduleWeekMatch && method === "POST") {
      const weekId = safeDecode(scheduleWeekMatch[1]);
      const body = parseBodyRecord(init.body);
      if (!body || !Array.isArray(body.placements)) {
        return jsonResponse(422, { detail: "排班参数格式无效" });
      }
      const placements: Placement[] = [];
      for (const item of body.placements) {
        if (
          !item ||
          typeof item !== "object" ||
          Array.isArray(item) ||
          typeof (item as Record<string, unknown>).job_id !== "string" ||
          typeof (item as Record<string, unknown>).day !== "number" ||
          typeof (item as Record<string, unknown>).slot !== "number"
        ) {
          return jsonResponse(422, { detail: "排班条目格式无效" });
        }
        const rec = item as Record<string, unknown>;
        placements.push({
          job_id: rec.job_id as string,
          day: rec.day as number,
          slot: rec.slot as number,
        });
      }
      const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
      try {
        return jsonResponse(
          200,
          await saveWeekPlacements(this.store, weekId, placements, tz, this.now()),
        );
      } catch (err) {
        if (err instanceof ScheduleHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    // 10. Photos (A4)
    const photoImageMatch = /^\/api\/photos\/([^/]+)\/image$/.exec(pathname);
    if (photoImageMatch && method === "GET") {
      const photoId = safeDecode(photoImageMatch[1]);
      const img = getPhotoImage(this.store, photoId);
      if (!img) {
        return jsonResponse(404, { detail: "照片不存在或尚未生成" });
      }
      return binaryResponse(200, img.bytes.slice().buffer, img.contentType, {
        "cache-control": "private, max-age=86400",
      });
    }

    const photoStatusMatch = /^\/api\/photos\/([^/]+)$/.exec(pathname);
    if (photoStatusMatch && method === "GET") {
      const photoId = safeDecode(photoStatusMatch[1]);
      const photo = getPhotoStatus(this.store, photoId);
      if (!photo) {
        return jsonResponse(404, { detail: "照片不存在" });
      }
      return jsonResponse(200, photo);
    }

    // 11. Letters (B1)
    if (pathname === "/api/letters" && method === "GET") {
      const currentSettings = this.getSettings();
      if (!this.store.isClosed && hasUsableLlmEndpoint(currentSettings?.chat)) {
        const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
        const triggeredAt = this.now();
        this.trackBackgroundTask((signal) =>
          maybeTriggerLocalLetter({
            store: this.store,
            settings: currentSettings,
            timezone: tz,
            now: triggeredAt,
            fetchImpl: this.fetchImpl,
            statusTracker: this.statusTracker,
            signal,
          }),
        );
      }
      return jsonResponse(200, listLetters(this.store, this.assetUrlMapper));
    }

    const letterVoiceMatch = /^\/api\/letters\/([^/]+)\/voice\/([^/]+)$/.exec(pathname);
    if (letterVoiceMatch && method === "GET") {
      const rawId = safeDecode(letterVoiceMatch[1]);
      const rawBlock = safeDecode(letterVoiceMatch[2]);
      return this.handleLetterVoice(rawId, rawBlock, init);
    }

    const letterReadMatch = /^\/api\/letters\/([^/]+)\/read$/.exec(pathname);
    if (letterReadMatch && method === "PUT") {
      const rawId = safeDecode(letterReadMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      const letterId = Number(rawId);
      const letterRow = this.store
        .getDatabase()
        .get<{ character_id: string }>(`SELECT character_id FROM letters WHERE id = ?`, [letterId]);
      const updated = await markLetterRead(this.store, letterId, this.now());
      if (!updated) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      this.notifyLocalNotificationsChanged({
        allowPrompt: false,
        reason: "letter_read",
        characterId: letterRow?.character_id,
        kind: "letter",
      });
      return noContentResponse();
    }

    const letterPoppedMatch = /^\/api\/letters\/([^/]+)\/popped$/.exec(pathname);
    if (letterPoppedMatch && method === "PUT") {
      const rawId = safeDecode(letterPoppedMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      const updated = await markLetterPopped(this.store, Number(rawId), this.now());
      if (!updated) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      return noContentResponse();
    }

    const letterItemMatch = /^\/api\/letters\/([^/]+)$/.exec(pathname);
    if (letterItemMatch && method === "GET") {
      const rawId = safeDecode(letterItemMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      const localAudioInstalled = Boolean(
        this.localPackProvider && this.localPackProvider.getStatus().audio.letterMusicCount > 0,
      );
      const detail = getLetterDetail(this.store, Number(rawId), {
        assetUrlMapper: this.assetUrlMapper,
        assetSourceUrl: localAudioInstalled
          ? LOCAL_PACK_FILES_PREFIX
          : this.readAssetSourceUrl(),
        hasTts: Boolean(readSavedTtsKey(this.getOwnKeys)),
        voiceOverrides: this.getSettings()?.voiceOverrides,
      });
      if (!detail) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      return jsonResponse(200, detail);
    }

    if (letterItemMatch && method === "DELETE") {
      const rawId = safeDecode(letterItemMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      const letterId = Number(rawId);
      const letterRow = this.store
        .getDatabase()
        .get<{ character_id: string }>(`SELECT character_id FROM letters WHERE id = ?`, [letterId]);
      const deleted = await deleteLetter(this.store, letterId);
      if (!deleted) {
        return jsonResponse(404, { detail: "信不存在" });
      }
      this.notifyLocalNotificationsChanged({
        allowPrompt: false,
        reason: "letter_deleted",
        characterId: letterRow?.character_id,
        kind: "letter",
      });
      return noContentResponse();
    }

    // 12. VA-283 Bar (B2)
    if (pathname === "/api/bar" && method === "GET") {
      return jsonResponse(200, getBarStatus(this.store, this.now()));
    }

    if (pathname === "/api/bar/visits" && method === "POST") {
      return this.handleBarStartVisit(init, deviceTimeZone);
    }

    const barServesMatch = /^\/api\/bar\/visits\/([^/]+)\/serves$/.exec(pathname);
    if (barServesMatch && method === "POST") {
      const visitId = safeDecode(barServesMatch[1]);
      return this.handleBarServeDrink(visitId, init);
    }

    const barRetryMatch = /^\/api\/bar\/visits\/([^/]+)\/retry$/.exec(pathname);
    if (barRetryMatch && method === "POST") {
      const visitId = safeDecode(barRetryMatch[1]);
      return this.handleBarRetryTurn(visitId, init);
    }

    const barVisitMatch = /^\/api\/bar\/visits\/([^/]+)$/.exec(pathname);
    if (barVisitMatch && method === "DELETE") {
      const visitId = safeDecode(barVisitMatch[1]);
      try {
        await leaveBarVisit(this.store, visitId, this.now());
        return noContentResponse();
      } catch (err) {
        if (err instanceof BarHttpError) {
          return jsonResponse(err.status, { detail: err.message, code: err.code });
        }
        throw err;
      }
    }

    // 13. Moments (B3)
    if (pathname === "/api/moments/unseen" && method === "GET") {
      if (!isMomentsEnabled(this.store)) {
        return jsonResponse(200, { unseen: false, count: 0 });
      }
      return jsonResponse(200, getUnseenMomentsCount(this.store, this.now()));
    }

    if (pathname === "/api/moments" && method === "GET") {
      if (!isMomentsEnabled(this.store)) {
        return jsonResponse(409, { detail: "朋友圈没有开放" });
      }
      const currentSettings = this.getSettings();
      const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
      if (!this.store.isClosed && hasUsableLlmEndpoint(currentSettings?.chat)) {
        const imageConfig = parseValidLocalImage(readSavedOwnKeys(this.getOwnKeys)?.image);
        const triggeredAt = this.now();
        this.trackBackgroundTask((signal) => {
          const generateImage = imageConfig
            ? async (
                character: Parameters<typeof buildMomentImagePrompt>[0]["character"],
                caption: string,
                context?: {
                  rawImageTag: string | null;
                  pictureTag: Parameters<typeof buildMomentImagePrompt>[0]["pictureTag"];
                  note: string | null;
                  place: Parameters<typeof buildMomentImagePrompt>[0]["place"];
                  at: Date;
                  weather: Parameters<typeof buildMomentImagePrompt>[0]["weather"];
                },
              ) => {
                const prompt = buildMomentImagePrompt({
                  apiFormat: imageConfig.api_format,
                  model: imageConfig.model,
                  character,
                  caption,
                  pictureTag: context?.pictureTag ?? null,
                  note: context?.note ?? null,
                  place: context?.place ?? null,
                  at: context?.at ?? this.now(),
                  weather: context?.weather ?? null,
                });
                const generated = await generateImageBytes(imageConfig, prompt, {
                  ownKey: true,
                  fetchImpl: this.fetchImpl,
                  statusTracker: this.statusTracker,
                  signal,
                });
                return { bytes: generated.bytes, mime: generated.contentType };
              }
            : undefined;
          return maybeTriggerLocalMoment({
            store: this.store,
            settings: currentSettings,
            timezone: tz,
            now: triggeredAt,
            fetchImpl: this.fetchImpl,
            statusTracker: this.statusTracker,
            generateImage,
            signal,
          });
        });
      }
      const rawCursor = query.get("cursor");
      const rawLimit = query.get("limit");
      const characterId = query.get("character_id")?.trim() || undefined;
      const cursor =
        rawCursor !== null && /^\d+$/.test(rawCursor) ? Number(rawCursor) : undefined;
      const limit =
        rawLimit !== null && /^\d+$/.test(rawLimit) && Number(rawLimit) > 0
          ? Number(rawLimit)
          : undefined;
      try {
        const result = await listMoments(this.store, {
          cursor,
          limit,
          characterId,
          now: this.now(),
        });
        return jsonResponse(200, result);
      } catch (err) {
        if (err instanceof MomentsHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    const momentImageMatch = /^\/api\/moments\/([^/]+)\/image$/.exec(pathname);
    if (momentImageMatch && method === "GET") {
      const rawId = safeDecode(momentImageMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "动态图片不存在" });
      }
      try {
        const img = getMomentImage(this.store, Number(rawId), this.now());
        if (!img) {
          return jsonResponse(404, { detail: "动态图片不存在" });
        }
        return binaryResponse(200, img.bytes.slice().buffer, img.contentType, {
          "cache-control": "private, max-age=86400",
        });
      } catch (err) {
        if (err instanceof MomentsHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    const momentLikeMatch = /^\/api\/moments\/([^/]+)\/like$/.exec(pathname);
    if (momentLikeMatch && (method === "PUT" || method === "DELETE")) {
      const rawId = safeDecode(momentLikeMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "动态不存在" });
      }
      try {
        await setMomentLiked(this.store, Number(rawId), method === "PUT", this.now());
        return noContentResponse();
      } catch (err) {
        if (err instanceof MomentsHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    const momentCommentPostMatch = /^\/api\/moments\/([^/]+)\/comment$/.exec(pathname);
    if (momentCommentPostMatch && method === "POST") {
      const rawId = safeDecode(momentCommentPostMatch[1]);
      if (!/^\d+$/.test(rawId)) {
        return jsonResponse(404, { detail: "动态不存在" });
      }
      const body = parseBodyRecord(init.body);
      if (!body || typeof body.text !== "string") {
        return jsonResponse(422, { detail: "请求体格式无效" });
      }
      const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
      try {
        const comment = await addMomentComment(this.store, Number(rawId), body.text, {
          llmSettings: this.getSettings(),
          timezone: tz,
          now: this.now(),
          fetchImpl: this.fetchImpl,
          signal: init.signal ?? undefined,
          statusTracker: this.statusTracker,
          awaitReply: false,
        });
        return jsonResponse(200, comment);
      } catch (err) {
        if (err instanceof MomentsHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    const momentCommentDeleteMatch =
      /^\/api\/moments\/([^/]+)\/comment(?:\/([^/]+))?$/.exec(pathname);
    if (momentCommentDeleteMatch && method === "DELETE") {
      const rawId = safeDecode(momentCommentDeleteMatch[1]);
      const rawCommentId = momentCommentDeleteMatch[2]
        ? safeDecode(momentCommentDeleteMatch[2])
        : undefined;
      if (!/^\d+$/.test(rawId) || (rawCommentId !== undefined && !/^\d+$/.test(rawCommentId))) {
        return jsonResponse(404, { detail: "动态或评论不存在" });
      }
      try {
        await deleteMomentComment(
          this.store,
          Number(rawId),
          rawCommentId !== undefined ? Number(rawCommentId) : undefined,
          this.now(),
        );
        return noContentResponse();
      } catch (err) {
        if (err instanceof MomentsHttpError) {
          return jsonResponse(err.status, { detail: err.message });
        }
        throw err;
      }
    }

    // 14. Service status & announcements
    if (pathname === "/api/service-status" && method === "GET") {
      return jsonResponse(
        200,
        this.statusTracker.snapshot(this.getVisibleStatusServices(), this.now()),
      );
    }
    if (pathname === "/api/announcements" && method === "GET") {
      return jsonResponse(200, []);
    }

    // 15. Everything else unsupported in standalone local mode
    return jsonResponse(404, { detail: UNSUPPORTED_MESSAGE });
  }

  private handleTurns(conversationId: string, init: RequestInit): LocalTransportResponse {
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效" });
    }

    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      return jsonResponse(422, { detail: "没有收到要说的话。" });
    }
    if (text.length > MAX_INPUT_LENGTH) {
      return jsonResponse(422, { detail: `这句话太长了，最多 ${MAX_INPUT_LENGTH} 字。` });
    }

    const conversation = this.store.getConversation(conversationId);
    if (!conversation) {
      return jsonResponse(404, { detail: "对话不存在" });
    }
    if (conversation.ended) {
      return jsonResponse(409, { detail: "她已经结束了对话", code: "conversation_ended" });
    }

    const currentAffinity = getAffinityStatus(
      this.store,
      conversation.character_id,
      this.now(),
    );
    if (currentAffinity.cooldown_until !== null) {
      return jsonResponse(409, {
        detail: "她现在不太想说话",
        cooldown_until: currentAffinity.cooldown_until,
      });
    }

    const storedSettings = this.getSettings();
    const ownKeysRecord =
      body.own_keys && typeof body.own_keys === "object" && !Array.isArray(body.own_keys)
        ? (body.own_keys as Record<string, unknown>)
        : null;
    const parsedOwnLlm = parseOwnLlmInput(ownKeysRecord?.llm);
    if (parsedOwnLlm.kind === "invalid") {
      return jsonResponse(422, { detail: parsedOwnLlm.detail, code: "own_key" });
    }

    let effectiveSettings: LocalLlmSettings | null = storedSettings;
    if (parsedOwnLlm.kind === "present") {
      const parsedMemoryLlm = parseOwnLlmInput(ownKeysRecord?.memory_llm);
      if (parsedMemoryLlm.kind === "invalid") {
        return jsonResponse(422, { detail: parsedMemoryLlm.detail, code: "own_key" });
      }
      effectiveSettings = {
        ...(storedSettings ?? {}),
        chat: parsedOwnLlm.config,
        background:
          parsedMemoryLlm.kind === "present"
            ? parsedMemoryLlm.config
            : (storedSettings?.background ?? null),
      };
    }

    if (!effectiveSettings?.chat?.apiKey?.trim()) {
      return jsonResponse(422, {
        detail: "请先在设置中填写大语言模型 API Key",
        code: "own_key",
      });
    }
    if (!effectiveSettings.chat.baseUrl.trim() || !effectiveSettings.chat.model.trim()) {
      return jsonResponse(422, {
        detail: "请先在设置中完善模型接口地址与模型名称",
        code: "own_key",
      });
    }

    const savedOwnKeys = readSavedOwnKeys(this.getOwnKeys);
    const imageConfig =
      parseValidLocalImage(ownKeysRecord?.image) ??
      parseValidLocalImage(savedOwnKeys?.image);

    const bodyTts =
      ownKeysRecord?.tts &&
      typeof ownKeysRecord.tts === "object" &&
      !Array.isArray(ownKeysRecord.tts)
        ? (ownKeysRecord.tts as Record<string, unknown>)
        : null;
    let ttsModel: FishAudioModel | null = null;
    if (bodyTts && typeof bodyTts.model === "string" && VALID_FISH_MODELS.has(bodyTts.model)) {
      ttsModel = bodyTts.model as FishAudioModel;
    } else if (
      typeof body.read_aloud_model === "string" &&
      VALID_FISH_MODELS.has(body.read_aloud_model)
    ) {
      ttsModel = body.read_aloud_model as FishAudioModel;
    } else if (savedOwnKeys?.tts?.api_key?.trim()) {
      ttsModel = savedOwnKeys.tts.model ?? DEFAULT_FISH_AUDIO_MODEL;
    }

    const controller = new AbortController();
    const externalSignal = init.signal ?? undefined;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const unregister = this.trackAbortController(controller);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      externalSignal?.removeEventListener("abort", onExternalAbort);
      unregister();
    };

    const abort = () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      cleanup();
    };

    const timeZone = readHeader(init.headers, "x-timezone");
    const engine = this.engine;
    const store = this.store;
    const characterId = conversation.character_id;
    const nowFn = this.now;
    const turnSettings = effectiveSettings;
    const statusTracker = this.statusTracker;
    const activeTurnConversations = this.activeTurnConversations;
    const enhancementProvider =
      this.getEnhancementKeys || this.fallbackEnhancementKeys
        ? () => this.readEnhancementKeys()
        : undefined;

    async function* turnStream(): AsyncGenerator<TurnEvent> {
      activeTurnConversations.add(conversationId);
      try {
        for await (const event of engine.runTurn(conversationId, text, {
          signal: controller.signal,
          timeZone,
          settingsOverride: turnSettings,
          statusTracker,
          getEnhancementKeys: enhancementProvider,
          imageConfig,
          ttsModel,
        })) {
          if (controller.signal.aborted) break;
          if (event.type === "done" && !store.isClosed) {
            const {
              hungUp: _hungUp,
              hungUpReason: _hungUpReason,
              judgeConfigured,
              ...wireDone
            } = event;
            try {
              const turnNow = nowFn();
              if (wireDone.affinity !== null) {
                // Affinity (and optional conversation end) was already judged & persisted by engine.
                const rewarded = await store.enqueueWrite(() =>
                  store.getDatabase().transaction(() =>
                    recordAchievementProgressInTx(store.getDatabase(), {
                      characterId,
                      now: turnNow,
                      turns: 1,
                      tier: wireDone.affinity!.tier,
                    }),
                  ),
                );
                yield {
                  ...wireDone,
                  rewarded,
                };
                continue;
              }

              if (judgeConfigured) {
                // Judge was configured but failed for this turn: keep affinity strictly unchanged
                // (never fall back to +0.1), while still advancing turn achievements and returning status.
                const outcome = await store.enqueueWrite(() =>
                  store.getDatabase().transaction(() => {
                    const status = getAffinityStatus(store, characterId, turnNow);
                    const rewarded = recordAchievementProgressInTx(store.getDatabase(), {
                      characterId,
                      now: turnNow,
                      turns: 1,
                      tier: status.tier,
                    });
                    return { status, rewarded };
                  }),
                );
                yield {
                  ...wireDone,
                  affinity: {
                    tier: outcome.status.tier,
                    cooldown_until: outcome.status.cooldown_until,
                  },
                  rewarded: outcome.rewarded,
                };
                continue;
              }

              const outcome = await store.enqueueWrite(() =>
                store.getDatabase().transaction(() => {
                  const db = store.getDatabase();
                  const { change, status } = applyTurnAffinityInTx(
                    db,
                    characterId,
                    turnNow,
                  );
                  if (change) {
                    db.run(`UPDATE messages SET affinity_json = ? WHERE id = ?`, [
                      JSON.stringify(change),
                      wireDone.message.id,
                    ]);
                  }
                  const rewarded = recordAchievementProgressInTx(db, {
                    characterId,
                    now: turnNow,
                    turns: 1,
                    tier: status.tier,
                  });
                  return { change, status, rewarded };
                }),
              );
              yield {
                ...wireDone,
                message: {
                  ...wireDone.message,
                  affinity: outcome.change,
                },
                affinity: {
                  tier: outcome.status.tier,
                  cooldown_until: outcome.status.cooldown_until,
                },
                rewarded: outcome.rewarded,
              };
              continue;
            } catch {
              // Gameplay progression must never break delivery of a completed reply.
              yield wireDone;
              continue;
            }
          }
          if (event.type === "done") {
            const {
              hungUp: _hungUp,
              hungUpReason: _hungUpReason,
              judgeConfigured: _judgeConfigured,
              ...wireDone
            } = event;
            yield wireDone;
            continue;
          }
          yield event;
        }
      } finally {
        activeTurnConversations.delete(conversationId);
        abort();
      }
    }

    return sseResponse<TurnEvent>({
      stream: turnStream(),
      abort,
    });
  }

  private handleLatestConversations(deviceTimeZone?: string): LocalTransportResponse {
    const tz = effectiveTimeZone(this.store.getProfile(), deviceTimeZone);
    const currentSettings = this.getSettings();
    if (
      !this.store.isClosed &&
      isReachOutsEnabled(this.store) &&
      hasUsableLlmEndpoint(currentSettings?.chat)
    ) {
      const triggeredAt = this.now();
      this.trackBackgroundTask((signal) =>
        maybeTriggerLocalReachOut({
          store: this.store,
          settings: currentSettings,
          timezone: tz,
          now: triggeredAt,
          fetchImpl: this.fetchImpl,
          recordServiceStatus: (service, ok, at) => this.statusTracker.record(service, ok, at),
          isBusy: (convId) => this.activeTurnConversations.has(convId),
          signal,
        }),
      );
    }

    const baseList = this.store.listLatestConversations();
    const unreadLetterIds = getUnreadLetterCharacterIds(this.store);
    const enriched = baseList.map((item) => {
      const unseen = hasUnseenReachOut(this.store, item.conversation_id);
      const latestReachOut = getLatestReachOutForConversation(
        this.store,
        item.conversation_id,
      );
      let lastMessage: LastMessage = item.last_message;
      if (
        latestReachOut &&
        (!lastMessage ||
          compareIsoTimestamps(latestReachOut.created_at, lastMessage.created_at) >= 0)
      ) {
        lastMessage = {
          role: "character",
          text: null,
          ja: stripDeliveryCues(latestReachOut.ja),
          zh: stripDeliveryCues(latestReachOut.zh),
          created_at: latestReachOut.created_at,
          reach_out: true,
        };
      }
      const activityAt = lastMessage?.created_at ?? item.created_at;
      return {
        latest: {
          ...item,
          last_message: lastMessage,
          unseen_reach_out: unseen,
          unread_letter: unreadLetterIds.has(item.character_id),
        },
        activityAt,
      };
    });

    enriched.sort((a, b) => {
      const cmp = compareIsoTimestamps(b.activityAt, a.activityAt);
      if (cmp !== 0) return cmp;
      return compareIsoTimestamps(b.latest.created_at, a.latest.created_at);
    });

    return jsonResponse(
      200,
      enriched.map((entry) => entry.latest),
    );
  }

  private async handleReadAloud(
    conversationId: string,
    msgIdRaw: string,
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!this.store.getConversation(conversationId)) {
      return jsonResponse(404, { detail: "对话不存在" });
    }
    if (!/^\d+$/.test(msgIdRaw)) {
      return jsonResponse(404, { detail: "没有这句话" });
    }
    const msgId = Number(msgIdRaw);
    const found = this.store.getMessageForReadAloud(conversationId, msgId);
    if (!found) {
      return jsonResponse(404, { detail: "没有这句话" });
    }

    return this.synthesizeReadAloud(found.characterId, found.rawContent, init);
  }

  private async handleReachOutReadAloud(
    conversationId: string,
    reachOutIdRaw: string,
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!this.store.getConversation(conversationId)) {
      return jsonResponse(404, { detail: "对话不存在" });
    }
    if (!/^\d+$/.test(reachOutIdRaw)) {
      return jsonResponse(404, { detail: "没有这条搭话" });
    }
    const reachOut = getReachOutById(this.store, conversationId, Number(reachOutIdRaw));
    if (!reachOut) {
      return jsonResponse(404, { detail: "没有这条搭话" });
    }

    const rawContent =
      reachOut.raw_content && reachOut.raw_content.length > 0
        ? reachOut.raw_content
        : reachOut.segments.length > 0
          ? reachOut.segments.map((s) => `<ja>${s.ja}</ja><zh>${s.zh}</zh>`).join("")
          : `<ja>${reachOut.ja}</ja><zh>${reachOut.zh}</zh>`;

    return this.synthesizeReadAloud(reachOut.character_id, rawContent, init);
  }

  private async synthesizeReadAloud(
    characterId: string,
    rawContent: string,
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    const character = getBundledCharacter(characterId);
    const voiceId =
      this.getSettings()?.voiceOverrides?.[characterId]?.trim() ||
      character?.voice_id?.trim() ||
      "";
    if (!character || !voiceId) {
      return jsonResponse(503, { detail: "她还没有配置音色，朗读不了" });
    }

    const body = parseBodyRecord(init.body) ?? {};
    const creds = extractTtsCredentials(body, this.getOwnKeys);
    if (!creds) {
      return jsonResponse(422, {
        detail: "请先在「设置 → 自带密钥」填写 Fish Audio 语音合成密钥",
        code: "own_key",
      });
    }

    const text = extractVoicedJaLines(rawContent);
    if (!text) {
      return jsonResponse(422, { detail: "这句话没有可朗读的日文内容" });
    }

    const catalog = getPublicCatalog();
    try {
      const audio = await synthesizeFishTts({
        apiKey: creds.apiKey,
        model: creds.model,
        voiceId,
        text,
        sampleRate: 44100,
        latency: "normal",
        readings: catalog.readings,
        fetchImpl: this.fetchImpl,
        signal: init.signal ?? undefined,
      });
      this.statusTracker.record("tts", true, this.now());
      return binaryResponse(200, audio, "audio/mpeg");
    } catch (err) {
      if (!init.signal?.aborted) {
        this.statusTracker.record("tts", false, this.now());
      }
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status === 422 ? 502 : err.status, {
          detail: err.message,
          code: err.code === "rate_limit" ? "rate_limit" : "own_key",
        });
      }
      return jsonResponse(502, {
        detail: "没能合成语音，请检查 Fish Audio 密钥或网络后再试",
        code: "own_key",
      });
    }
  }

  private async handleJudgeCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const parsed = parseJudgeCheckBody(body);
    if (!parsed.ok) {
      return jsonResponse(422, { detail: parsed.detail });
    }

    try {
      const checked = await testJudgeConnection(parsed.config, {
        fetchImpl: this.fetchImpl,
        signal: init.signal ?? undefined,
      });
      return jsonResponse(200, {
        ok: true,
        model: checked.model,
        ...(parsed.normalizedBaseUrl
          ? { base_url: parsed.normalizedBaseUrl, baseUrl: parsed.normalizedBaseUrl }
          : {}),
        ...(parsed.config.provider === "bailian"
          ? { region: parsed.config.region ?? DEFAULT_BAILIAN_JUDGE_REGION }
          : {}),
        latency_ms: checked.latencyMs,
      });
    } catch (err) {
      const status = mapJudgeErrorStatus(err);
      const detail =
        err instanceof Error ? err.message : "判断模型试调失败，请检查配置或网络";
      return jsonResponse(status, { detail });
    }
  }

  private async handleEmbeddingCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const parsed = parseEmbeddingCheckBody(body);
    if (!parsed.ok) {
      return jsonResponse(422, { detail: parsed.detail });
    }

    try {
      const checked = await testEmbeddingConnection(parsed.config, {
        fetchImpl: this.fetchImpl,
        signal: init.signal ?? undefined,
      });
      return jsonResponse(200, {
        ok: true,
        model: parsed.config.model,
        ...(parsed.normalizedBaseUrl
          ? { base_url: parsed.normalizedBaseUrl, baseUrl: parsed.normalizedBaseUrl }
          : {}),
        dimensions: checked.dimensions,
        latency_ms: checked.latencyMs,
      });
    } catch (err) {
      const status = mapEmbeddingErrorStatus(err);
      const detail =
        err instanceof Error ? err.message : "向量化服务试调失败，请检查配置或网络";
      return jsonResponse(status, { detail });
    }
  }

  private async handleRerankCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const storedEmbeddingKey = this.readEnhancementKeys()?.embedding?.apiKey ?? null;
    const parsed = parseRerankCheckBody(body, storedEmbeddingKey);
    if (!parsed.ok) {
      return jsonResponse(422, { detail: parsed.detail });
    }

    try {
      const checked = await testRerankConnection(
        parsed.config,
        parsed.embeddingFallbackKey,
        {
          fetchImpl: this.fetchImpl,
          signal: init.signal ?? undefined,
        },
      );
      return jsonResponse(200, {
        ok: true,
        model: checked.model,
        ...(parsed.normalizedBaseUrl
          ? { base_url: parsed.normalizedBaseUrl, baseUrl: parsed.normalizedBaseUrl }
          : {}),
        latency_ms: checked.latencyMs,
      });
    } catch (err) {
      const status = mapRerankErrorStatus(err);
      const detail =
        err instanceof Error ? err.message : "重排服务试调失败，请检查配置或网络";
      return jsonResponse(status, { detail });
    }
  }

  private async handleSyncEnhancementKeys(
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const prevEmbedding = this.readEnhancementKeys()?.embedding;
    const prevModelKey = hasUsableEmbeddingConfig(prevEmbedding)
      ? embeddingModelKey(prevEmbedding)
      : null;

    const sanitized = sanitizeIncomingEnhancementKeys(body);
    this.fallbackEnhancementKeys = sanitized;
    if (this.setEnhancementKeys) {
      await this.setEnhancementKeys(sanitized);
    }

    const nextEmbedding = sanitized.embedding;
    if (
      hasUsableEmbeddingConfig(nextEmbedding) &&
      !this.store.isClosed &&
      prevModelKey !== embeddingModelKey(nextEmbedding)
    ) {
      this.trackBackgroundTask((signal) =>
        reembedAllMemories(this.store, nextEmbedding, {
          fetchImpl: this.fetchImpl,
          statusTracker: this.statusTracker,
          signal,
        }),
      );
    }

    return noContentResponse();
  }

  private async handleTtsCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (!apiKey) {
      return jsonResponse(422, { detail: "请填写 Fish Audio 密钥", code: "own_key" });
    }
    const model = normalizeFishModel(body.model);
    if (!model) {
      return jsonResponse(422, { detail: "不支持的 Fish Audio 模型" });
    }

    try {
      await checkFishAudioKey(apiKey, model, this.fetchImpl, init.signal ?? undefined);
      return jsonResponse(200, {});
    } catch (err) {
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      return jsonResponse(502, {
        detail: "校验 Fish Audio 密钥失败，请检查网络",
        code: "network",
      });
    }
  }

  private async handleSttCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const apiKey = typeof body.api_key === "string" ? body.api_key.trim() : "";
    if (!apiKey) {
      return jsonResponse(422, { detail: "请填写语音识别密钥", code: "own_key" });
    }
    const provider =
      typeof body.provider === "string" && body.provider.trim()
        ? body.provider.trim()
        : "soniox";

    try {
      if (provider === "bailian") {
        const result = await checkBailianSttKey(
          apiKey,
          init.signal ?? undefined,
          this.webSocketImpl,
        );
        return jsonResponse(200, { region: result.region });
      }
      if (provider === "soniox") {
        await checkSonioxSttKey(apiKey, this.fetchImpl, init.signal ?? undefined);
        return jsonResponse(200, { region: null });
      }
      return jsonResponse(422, { detail: "不支持的语音识别服务商" });
    } catch (err) {
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      return jsonResponse(502, {
        detail: "校验语音识别密钥失败，请检查网络",
        code: "network",
      });
    }
  }

  private async handleLlmCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const baseUrl =
      typeof body.base_url === "string"
        ? body.base_url
        : typeof body.baseUrl === "string"
          ? body.baseUrl
          : "";
    const apiKey =
      typeof body.api_key === "string"
        ? body.api_key
        : typeof body.apiKey === "string"
          ? body.apiKey
          : "";
    const model = typeof body.model === "string" ? body.model : "";
    const providerId =
      typeof body.provider_id === "string"
        ? body.provider_id
        : typeof body.providerId === "string"
          ? body.providerId
          : "custom";

    const protocol = normalizeProtocol(body.protocol);
    const rawEffort = body.reasoning_effort ?? body.reasoningEffort;
    let reasoningEffort: ReasoningEffort | null = null;
    if (rawEffort !== undefined && rawEffort !== null && rawEffort !== "") {
      const normalized = normalizeReasoningEffort(rawEffort);
      if (!normalized) {
        return jsonResponse(422, { detail: `不支持的思考强度：${String(rawEffort)}` });
      }
      if (protocol === "anthropic" && normalized === "minimal") {
        return jsonResponse(422, { detail: "Anthropic 接口没有「极低」（minimal）这一档" });
      }
      reasoningEffort = normalized;
    }

    const extraChecked = parseExtraBodyValue(body.extra_body ?? body.extraBody);
    if (!extraChecked.ok) {
      return jsonResponse(422, { detail: extraChecked.detail });
    }

    const config: LlmEndpointConfig = {
      providerId,
      protocol,
      baseUrl,
      apiKey,
      model,
      reasoningEffort,
      ...(extraChecked.value ? { extraBody: extraChecked.value } : {}),
    };

    try {
      const checked = await testLlmConnection(
        config,
        this.fetchImpl,
        init.signal ?? undefined,
      );
      return jsonResponse(200, {
        base_url: checked.baseUrl,
        model: checked.model,
        latency_ms: checked.latencyMs,
      });
    } catch (err) {
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      return jsonResponse(502, {
        detail: "测试模型连接失败，请检查网络或配置",
        code: "network",
      });
    }
  }

  private createLinkedAbort(externalSignal?: AbortSignal): {
    controller: AbortController;
    cleanup: () => void;
    abort: () => void;
  } {
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }
    const unregister = this.trackAbortController(controller);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      externalSignal?.removeEventListener("abort", onExternalAbort);
      unregister();
    };
    const abort = () => {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      cleanup();
    };
    return { controller, cleanup, abort };
  }

  private wrapBarVisitStream(
    generator: AsyncGenerator<VisitEvent>,
    controller: AbortController,
    abort: () => void,
  ): LocalTransportResponse {
    async function* barStream(): AsyncGenerator<VisitEvent> {
      try {
        for await (const event of generator) {
          if (controller.signal.aborted) break;
          yield event;
        }
      } finally {
        await generator.return?.(undefined).catch(() => {});
        abort();
      }
    }
    return sseResponse<VisitEvent>({
      stream: barStream(),
      abort,
    });
  }

  private handleBarStartVisit(
    init: RequestInit,
    deviceTimeZone?: string,
  ): LocalTransportResponse {
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效" });
    }
    const ownKeysRecord =
      body.own_keys && typeof body.own_keys === "object" && !Array.isArray(body.own_keys)
        ? (body.own_keys as Record<string, unknown>)
        : null;
    const parsedOwnLlm = parseOwnLlmInput(ownKeysRecord?.llm);
    if (parsedOwnLlm.kind === "invalid") {
      return jsonResponse(422, { detail: parsedOwnLlm.detail, code: "own_key" });
    }
    const llmConfig =
      parsedOwnLlm.kind === "present"
        ? parsedOwnLlm.config
        : (this.getSettings()?.chat ?? null);

    const { controller, cleanup, abort } = this.createLinkedAbort(init.signal ?? undefined);
    try {
      const gen = startBarVisit({
        store: this.store,
        llmConfig,
        now: this.now(),
        deviceTimeZone,
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
      });
      return this.wrapBarVisitStream(gen, controller, abort);
    } catch (err) {
      cleanup();
      if (err instanceof BarHttpError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      throw err;
    }
  }

  private handleBarServeDrink(
    visitId: string,
    init: RequestInit,
  ): LocalTransportResponse {
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效", code: "broken_drink" });
    }
    const ownKeysRecord =
      body.own_keys && typeof body.own_keys === "object" && !Array.isArray(body.own_keys)
        ? (body.own_keys as Record<string, unknown>)
        : null;
    const parsedOwnLlm = parseOwnLlmInput(ownKeysRecord?.llm);
    if (parsedOwnLlm.kind === "invalid") {
      return jsonResponse(422, { detail: parsedOwnLlm.detail, code: "own_key" });
    }
    const llmConfig =
      parsedOwnLlm.kind === "present"
        ? parsedOwnLlm.config
        : (this.getSettings()?.chat ?? null);

    const { controller, cleanup, abort } = this.createLinkedAbort(init.signal ?? undefined);
    try {
      const gen = serveBarDrink({
        store: this.store,
        visitId,
        served: body as unknown as ServedBody,
        llmConfig,
        now: this.now(),
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
      });
      return this.wrapBarVisitStream(gen, controller, abort);
    } catch (err) {
      cleanup();
      if (err instanceof BarHttpError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      throw err;
    }
  }

  private handleBarRetryTurn(
    visitId: string,
    init: RequestInit,
  ): LocalTransportResponse {
    const llmConfig = this.getSettings()?.chat ?? null;
    const { controller, cleanup, abort } = this.createLinkedAbort(init.signal ?? undefined);
    try {
      const gen = retryBarTurn({
        store: this.store,
        visitId,
        llmConfig,
        now: this.now(),
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
      });
      return this.wrapBarVisitStream(gen, controller, abort);
    } catch (err) {
      cleanup();
      if (err instanceof BarHttpError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      throw err;
    }
  }

  private async handleLetterVoice(
    rawId: string,
    rawBlock: string,
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!/^\d+$/.test(rawId) || !/^\d+$/.test(rawBlock)) {
      return jsonResponse(404, { detail: "语音片段不存在" });
    }
    const ttsCreds = readSavedTtsKey(this.getOwnKeys);
    if (!ttsCreds) {
      return jsonResponse(422, {
        detail: "请先在「设置 → 自带密钥」填写 Fish Audio 语音合成密钥",
        code: "own_key",
      });
    }
    try {
      const audio = await synthesizeLetterVoiceBlock(
        this.store,
        Number(rawId),
        Number(rawBlock),
        {
          apiKey: ttsCreds.apiKey,
          model: ttsCreds.model,
          voiceOverrides: this.getSettings()?.voiceOverrides,
        },
        {
          fetchImpl: this.fetchImpl,
          signal: init.signal ?? undefined,
          statusTracker: this.statusTracker,
          now: this.now(),
        },
      );
      if (!audio) {
        return jsonResponse(404, { detail: "语音片段不存在" });
      }
      return binaryResponse(200, audio.bytes.slice().buffer, audio.contentType);
    } catch (err) {
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status === 422 ? 502 : err.status, {
          detail: err.message,
          code: err.code === "rate_limit" ? "rate_limit" : "own_key",
        });
      }
      return jsonResponse(502, {
        detail: "没能合成语音，请检查 Fish Audio 密钥或网络后再试",
        code: "own_key",
      });
    }
  }

  private async handleLocalPackUploadStart(
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!this.localPackProvider) {
      return jsonResponse(503, { detail: "当前环境不支持本地素材包导入" });
    }
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效" });
    }
    const filename = typeof body.filename === "string" ? body.filename.trim() : "pack.zip";
    const totalBytes = typeof body.total_bytes === "number" ? body.total_bytes : 0;
    const rawKind = body.kind;
    const kind: LocalPackKind | undefined =
      rawKind === "stand" || rawKind === "audio" || rawKind === "stories"
        ? rawKind
        : undefined;
    try {
      const started = await this.localPackProvider.startUpload({
        filename: filename || "pack.zip",
        totalBytes,
        kind,
      });
      return jsonResponse(200, {
        upload_id: started.uploadId,
        chunk_size: started.chunkSize,
      });
    } catch (err) {
      if (err instanceof LocalPackError) {
        return jsonResponse(err.status, { detail: err.message });
      }
      return jsonResponse(500, { detail: "无法初始化素材包上传" });
    }
  }

  private async handleLocalPackUploadChunk(
    uploadId: string,
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!this.localPackProvider) {
      return jsonResponse(503, { detail: "当前环境不支持本地素材包导入" });
    }
    const bytes = await extractBinaryBody(init.body);
    if (bytes.byteLength === 0) {
      return jsonResponse(400, { detail: "分片内容为空" });
    }
    if (bytes.byteLength > MAX_LOCAL_PACK_CHUNK_BYTES) {
      return jsonResponse(413, { detail: "单个上传分片过大" });
    }
    try {
      await this.localPackProvider.appendUploadChunk(uploadId, bytes);
      return noContentResponse();
    } catch (err) {
      if (err instanceof LocalPackError) {
        return jsonResponse(err.status, { detail: err.message });
      }
      return jsonResponse(500, { detail: "写入素材包分片失败" });
    }
  }

  private async handleLocalPackUploadCommit(
    uploadId: string,
  ): Promise<LocalTransportResponse> {
    if (!this.localPackProvider) {
      return jsonResponse(503, { detail: "当前环境不支持本地素材包导入" });
    }
    try {
      const result = await this.localPackProvider.commitUpload(uploadId);
      return jsonResponse(200, result);
    } catch (err) {
      if (err instanceof LocalPackError) {
        return jsonResponse(err.status, { detail: err.message });
      }
      return jsonResponse(500, {
        detail: err instanceof Error ? err.message : "安装素材包失败",
      });
    }
  }

  private async handleLocalPackImportUrl(
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    if (!this.localPackProvider?.importFromUrl) {
      return jsonResponse(503, { detail: "当前环境不支持通过链接下载导入素材包" });
    }
    const body = parseBodyRecord(init.body);
    if (!body || typeof body.url !== "string" || !body.url.trim()) {
      return jsonResponse(422, { detail: "请输入素材包直链地址" });
    }
    const checked = validateAssetSourceUrl(body.url.trim());
    if (!checked.ok) {
      return jsonResponse(422, { detail: checked.reason });
    }
    const rawKind = body.kind;
    const kind: LocalPackKind | undefined =
      rawKind === "stand" || rawKind === "audio" || rawKind === "stories"
        ? rawKind
        : undefined;
    try {
      const result = await this.localPackProvider.importFromUrl(checked.url, kind);
      return jsonResponse(200, result);
    } catch (err) {
      if (err instanceof LocalPackError) {
        return jsonResponse(err.status, { detail: err.message });
      }
      return jsonResponse(502, {
        detail: err instanceof Error ? err.message : "下载并安装素材包失败",
      });
    }
  }

  private async handleLocalPackFile(
    rawRelPath: string,
    headOnly: boolean,
  ): Promise<LocalTransportResponse> {
    if (!this.localPackProvider) {
      return jsonResponse(404, { detail: "未安装本地素材包" });
    }
    const decoded = rawRelPath
      .split("/")
      .map((seg) => safeDecode(seg))
      .join("/");
    const file = await this.localPackProvider.readFile(decoded);
    if (!file) {
      return jsonResponse(404, { detail: "素材文件不存在" });
    }
    if (headOnly) {
      const headers = new Headers({
        "content-type": file.contentType,
        "content-length": String(file.bytes.byteLength),
        "cache-control": "public, max-age=3600",
      });
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers,
        async json() {
          return null;
        },
        async text() {
          return "";
        },
        async arrayBuffer() {
          return new ArrayBuffer(0);
        },
      };
    }
    return packFileResponse(file.bytes, file.contentType);
  }

  private async handleSetAssetSourceUrl(
    init: RequestInit,
  ): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效" });
    }
    const rawUrl = body.url;
    let normalized: string | null = null;
    if (rawUrl === null || rawUrl === undefined) {
      normalized = null;
    } else if (typeof rawUrl === "string") {
      if (rawUrl.trim()) {
        const checked = validateAssetSourceUrl(rawUrl);
        if (!checked.ok) {
          return jsonResponse(422, { detail: checked.reason });
        }
        normalized = checked.url;
      } else {
        normalized = null;
      }
    } else {
      return jsonResponse(422, { detail: "资源源地址格式无效" });
    }

    this.fallbackAssetSourceUrl = normalized;
    if (this.setAssetSourceUrl) {
      await this.setAssetSourceUrl(normalized);
    }
    return noContentResponse();
  }

  private async handleImageCheck(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) {
      return jsonResponse(422, { detail: "请求体格式无效", code: "own_key" });
    }

    const rawFormat = body.api_format ?? body.apiFormat;
    if (!isOneOf(rawFormat, IMAGE_FORMATS)) {
      return jsonResponse(422, {
        detail: `不支持的生图接口格式：${String(rawFormat ?? "")}`,
        code: "own_key",
      });
    }

    const baseUrl = trimString(pickField(body, "base_url", "baseUrl"));
    const apiKey = trimString(pickField(body, "api_key", "apiKey"));
    const model = trimString(body.model);

    if (!apiKey) {
      return jsonResponse(422, { detail: "请填写生图 API Key", code: "own_key" });
    }
    if (!model) {
      return jsonResponse(422, { detail: "请填写生图模型名称", code: "own_key" });
    }

    try {
      const checked = await checkOwnImageKey(
        {
          api_format: rawFormat,
          base_url: baseUrl,
          api_key: apiKey,
          model,
        },
        {
          fetchImpl: this.fetchImpl,
          signal: init.signal ?? undefined,
        },
      );
      return jsonResponse(200, {
        base_url: checked.base_url,
        model: checked.model,
      });
    } catch (err) {
      if (err instanceof ImageGenerationError) {
        return jsonResponse(mapImageCheckErrorStatus(err), {
          detail: err.detail,
          code: "own_key",
        });
      }
      return jsonResponse(502, {
        detail: "生图服务试调失败，请检查配置或网络",
        code: "own_key",
      });
    }
  }

  private async handleLlmModels(init: RequestInit): Promise<LocalTransportResponse> {
    const body = parseBodyRecord(init.body);
    if (!body) return jsonResponse(422, { detail: "请求体格式无效" });

    const baseUrl =
      typeof body.base_url === "string"
        ? body.base_url
        : typeof body.baseUrl === "string"
          ? body.baseUrl
          : "";
    const apiKey =
      typeof body.api_key === "string"
        ? body.api_key
        : typeof body.apiKey === "string"
          ? body.apiKey
          : "";
    const protocol = normalizeProtocol(body.protocol);

    try {
      const models = await listLlmModels(
        protocol,
        baseUrl,
        apiKey,
        this.fetchImpl,
        init.signal ?? undefined,
      );
      return jsonResponse(200, { models });
    } catch (err) {
      if (err instanceof LlmClientError) {
        return jsonResponse(err.status, { detail: err.message, code: err.code });
      }
      return jsonResponse(502, {
        detail: "获取模型列表失败，请检查网络或配置",
        code: "network",
      });
    }
  }
}
