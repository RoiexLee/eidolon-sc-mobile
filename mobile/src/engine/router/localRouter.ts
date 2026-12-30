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
  ProducerProfile,
  SignInOptions,
  TurnEvent,
} from "@/lib/api";
import type { Holiday } from "@/lib/calendar";
import type { LLMOffer, LLMProvider } from "@/lib/llmProviders";
import {
  DEFAULT_FISH_AUDIO_MODEL,
  FISH_AUDIO_MODELS,
  localOwnKeys,
  type FishAudioModel,
  type LLMProtocol,
} from "@/lib/localOwnKeys";
import {
  REASONING_EFFORTS,
  type EffortHint,
  type ReasoningEffort as FrontendReasoningEffort,
} from "@/lib/reasoningEffort";
import { STATS_RANGES, type StatsRange } from "@/lib/stats";
import { voicedText } from "@mobile/engine/conversation/deliveryCues";
import {
  LocalConversationEngine,
  MAX_INPUT_LENGTH,
} from "@mobile/engine/conversation/engine";
import { ReplyStreamParser } from "@mobile/engine/conversation/replyFormat";
import type { LocalStore } from "@mobile/engine/db/store";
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
import { listLlmModels, testLlmConnection } from "@mobile/engine/llm/client";
import {
  findProviderPreset,
  findProviderPresetByBaseUrl,
  LLM_PROVIDER_PRESETS,
} from "@mobile/engine/llm/presets";
import {
  LlmClientError,
  type LlmEndpointConfig,
  type LlmProtocol,
  type LocalLlmSettings,
  type ReasoningEffort,
} from "@mobile/engine/llm/types";
import {
  getBundledCharacter,
  getPublicCatalog,
  listBundledCharacters,
  toApiCharacter,
} from "@mobile/engine/prompt/catalog";
import { japanHolidayName } from "@mobile/engine/prompt/holidays";
import {
  nearestCityOpenMeteo,
  searchCitiesOpenMeteo,
} from "@mobile/engine/prompt/weather";
import {
  LOCAL_SSE_STREAM,
  type LocalSsePayload,
  type LocalTransportResponse,
} from "@mobile/engine/router/sseSymbol";
import { checkFishAudioKey, synthesizeFishTts } from "@mobile/engine/voice/fishTts";
import { checkBailianSttKey, checkSonioxSttKey } from "@mobile/engine/voice/sttClient";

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

export type AssetUrlMapper = (bundleUrl: string | null) => string | null;

const IDENTITY_ASSET_MAPPER: AssetUrlMapper = (bundleUrl) => bundleUrl;

export interface LocalRouterOptions {
  store: LocalStore;
  engine: LocalConversationEngine;
  getSettings: () => LocalLlmSettings | null;
  registerAbort?: (controller: AbortController) => () => void;
  fetchImpl?: typeof fetch;
  webSocketImpl?: typeof WebSocket;
  now?: () => Date;
  assetUrlMapper?: AssetUrlMapper;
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

function binaryResponse(
  status: number,
  buffer: ArrayBuffer,
  contentType: string,
): LocalTransportResponse {
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "no-store",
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

function toUpstreamProtocol(protocol: LlmProtocol): LLMProtocol {
  if (protocol === "anthropic") return "anthropic";
  if (protocol === "responses") return "responses";
  return "chat-completions";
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

function listUpstreamLlmProviders(): LLMProvider[] {
  return LLM_PROVIDER_PRESETS.filter(
    (preset) => preset.id !== "custom" && preset.baseUrl.trim().length > 0,
  ).map((preset) => ({
    id: preset.id,
    name: preset.name,
    protocol: toUpstreamProtocol(preset.protocol),
    base_url: preset.baseUrl,
    base_urls: [preset.baseUrl],
  }));
}

function listUpstreamLlmProviderModels(providerId: string): LLMOffer[] {
  const preset = findProviderPreset(providerId);
  if (!preset || !preset.baseUrl.trim()) {
    return [];
  }
  const protocol = toUpstreamProtocol(preset.protocol);
  return preset.models.map((m) => ({
    model: m.id,
    name: m.label,
    protocol,
    base_url: preset.baseUrl,
  }));
}

function describeLocalEffortHint(
  protocol: string,
  baseUrl: string,
  rawModel: string,
): EffortHint | null {
  const model = rawModel.trim();
  if (!model) return null;

  const isAnthropic = protocol === "anthropic";
  const bare = model.toLowerCase().split("/").pop() ?? model.toLowerCase();
  const matchedProvider = findProviderPresetByBaseUrl(baseUrl)?.id;
  const openAiEfforts: FrontendReasoningEffort[] = isAnthropic
    ? ["low", "medium", "high"]
    : ["minimal", "low", "medium", "high"];

  if (/^claude-(sonnet|opus|haiku)-4/.test(bare)) {
    const efforts: FrontendReasoningEffort[] = /opus-4[-.]6/.test(bare)
      ? ["low", "medium", "high", "max"]
      : ["low", "medium", "high"];
    return {
      provider: matchedProvider ?? "anthropic",
      model,
      thinks: true,
      efforts,
      turns_off: isAnthropic ? "by_effort" : "by_switch",
    };
  }

  if (/^(gpt-5|o1|o3|o4)/.test(bare)) {
    const turnsOff = /^gpt-5\.[1-9]/.test(bare) ? "by_effort" : null;
    const efforts: FrontendReasoningEffort[] = /^gpt-5\.[2-9]/.test(bare)
      ? isAnthropic
        ? ["low", "medium", "high", "xhigh"]
        : ["minimal", "low", "medium", "high", "xhigh"]
      : openAiEfforts;
    return {
      provider: matchedProvider ?? "openai",
      model,
      thinks: true,
      efforts,
      turns_off: turnsOff,
    };
  }

  if (/^gpt-4(\.1|o)/.test(bare)) {
    return {
      provider: matchedProvider ?? "openai",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  if (/^gemini-2\.5-flash/.test(bare)) {
    return {
      provider: matchedProvider ?? "gemini",
      model,
      thinks: true,
      efforts: openAiEfforts,
      turns_off: "by_effort",
    };
  }

  if (/^gemini-2\.5-pro/.test(bare)) {
    return {
      provider: matchedProvider ?? "gemini",
      model,
      thinks: true,
      efforts: openAiEfforts,
      turns_off: null,
    };
  }

  if (bare === "deepseek-reasoner" || bare.startsWith("deepseek-r1")) {
    return {
      provider: matchedProvider ?? "deepseek",
      model,
      thinks: true,
      efforts: [],
      turns_off: null,
    };
  }

  if (bare === "deepseek-chat" || bare.startsWith("deepseek-v3")) {
    return {
      provider: matchedProvider ?? "deepseek",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  if (/^qwen3/.test(bare)) {
    return {
      provider: matchedProvider ?? "dashscope",
      model,
      thinks: true,
      efforts: [],
      turns_off: "by_switch",
    };
  }

  if (/^qwen-(plus|max|turbo)$/.test(bare)) {
    return {
      provider: matchedProvider ?? "dashscope",
      model,
      thinks: false,
      efforts: [],
      turns_off: null,
    };
  }

  return null;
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

function readSavedTtsKey(): { apiKey: string; model: FishAudioModel } | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const saved = localOwnKeys("local").tts;
    if (!saved?.api_key?.trim()) return null;
    return {
      apiKey: saved.api_key.trim(),
      model: saved.model ?? DEFAULT_FISH_AUDIO_MODEL,
    };
  } catch {
    return null;
  }
}

function extractTtsCredentials(
  body: Record<string, unknown>,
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

  return readSavedTtsKey();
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
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;
  private readonly webSocketImpl?: typeof WebSocket;
  private readonly now: () => Date;
  private readonly assetUrlMapper: AssetUrlMapper;

  constructor(opts: LocalRouterOptions) {
    this.store = opts.store;
    this.engine = opts.engine;
    this.getSettings = opts.getSettings;
    this.registerAbort = opts.registerAbort;
    this.fetchImpl = opts.fetchImpl;
    this.webSocketImpl = opts.webSocketImpl;
    this.now = opts.now ?? (() => new Date());
    this.assetUrlMapper = opts.assetUrlMapper ?? IDENTITY_ASSET_MAPPER;
  }

  private buildLocalAccount(): Account {
    return {
      id: "local",
      name: "制作人",
      sign_in_methods: [],
      is_admin: false,
      exempting_keys: ["llm"],
      reach_outs: null,
      cycles: isCyclesEnabled(this.store),
      moments: null,
      letters: false,
      sponsor_version: null,
      deployer_tts: false,
    };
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

    if (pathname === "/api/account/cycles" && method === "PUT") {
      const body = parseBodyRecord(init.body);
      if (!body || typeof body.on !== "boolean") {
        return jsonResponse(422, { detail: "请指定周期开关状态" });
      }
      await setCyclesEnabled(this.store, body.on);
      return noContentResponse();
    }

    if (pathname === "/api/account/delete" && method === "POST") {
      const body = parseBodyRecord(init.body);
      if (!body || body.confirm !== true) {
        return jsonResponse(422, { detail: "需要确认才能删除全部数据" });
      }
      await this.store.resetAllUserData();
      return noContentResponse();
    }

    if (pathname === "/api/account/data-package/export-check" && method === "GET") {
      return jsonResponse(422, {
        detail: "纯本地模式暂不支持数据包导出，如需导出请连接自托管服务器。",
      });
    }

    if (pathname === "/api/account/data-package" && method === "POST") {
      return jsonResponse(422, {
        detail: "纯本地模式暂不支持数据包导入，如需迁移数据请连接自托管服务器。",
      });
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
      return jsonResponse(200, { providers: listUpstreamLlmProviders() });
    }

    const llmProviderModelsMatch =
      /^\/api\/account\/keys\/llm\/providers\/([^/]+)\/models$/.exec(pathname);
    if (llmProviderModelsMatch && method === "GET") {
      const providerId = safeDecode(llmProviderModelsMatch[1]);
      return jsonResponse(200, { models: listUpstreamLlmProviderModels(providerId) });
    }

    if (pathname === "/api/account/keys/llm/efforts" && method === "GET") {
      const protocol = query.get("protocol") ?? "chat-completions";
      const baseUrl = query.get("base_url") ?? "";
      const model = query.get("model") ?? "";
      return jsonResponse(200, describeLocalEffortHint(protocol, baseUrl, model));
    }

    if (pathname === "/api/account/keys/llm/check" && method === "POST") {
      return this.handleLlmCheck(init);
    }

    if (pathname === "/api/account/keys/memory-llm/check" && method === "POST") {
      return jsonResponse(422, {
        detail: "纯本地模式暂不支持独立记忆模型，记忆与对话标题将复用对话模型。",
      });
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
      return jsonResponse(422, {
        detail: "纯本地模式暂不支持生图服务，生图请连接自托管服务器。",
      });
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
      const characters = listBundledCharacters().map((char) => {
        const apiChar = toApiCharacter(char, catalog.world);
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

    // 6. Conversations, turns & read-aloud
    if (pathname === "/api/conversations/latest" && method === "GET") {
      return jsonResponse(200, this.store.listLatestConversations());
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
      if (!this.store.getConversation(conversationId)) {
        return jsonResponse(404, { detail: "对话不存在" });
      }
      return jsonResponse(200, this.store.listMessages(conversationId));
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

    // 8. Memories (no-op empty storage in standalone local mode)
    if (pathname === "/api/memories" && method === "GET") {
      return jsonResponse(200, []);
    }
    if (pathname === "/api/memories" && method === "DELETE") {
      return noContentResponse();
    }
    if (/^\/api\/memories\/[^/]+$/.test(pathname) && method === "DELETE") {
      return noContentResponse();
    }

    // 9. Graceful empty/disabled states for server-only features so shared UI renders cleanly
    if (pathname === "/api/service-status" && method === "GET") {
      return jsonResponse(200, { window_minutes: 60, services: [] });
    }
    if (pathname === "/api/announcements" && method === "GET") {
      return jsonResponse(200, []);
    }
    if (pathname === "/api/schedule" && method === "GET") {
      return jsonResponse(200, { enabled: false });
    }
    if (pathname === "/api/bar" && method === "GET") {
      return jsonResponse(200, { enabled: false });
    }
    if (pathname === "/api/letters" && method === "GET") {
      return jsonResponse(200, { letters: [] });
    }
    if (
      (pathname === "/api/moments" || pathname === "/api/moments/unseen") &&
      method === "GET"
    ) {
      return jsonResponse(409, { detail: "朋友圈在当前模式未开启" });
    }

    // 10. Everything else unsupported in standalone local mode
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

    const unregister = this.registerAbort?.(controller);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      externalSignal?.removeEventListener("abort", onExternalAbort);
      unregister?.();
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

    async function* turnStream(): AsyncGenerator<TurnEvent> {
      try {
        for await (const event of engine.runTurn(conversationId, text, {
          signal: controller.signal,
          timeZone,
          settingsOverride: turnSettings,
        })) {
          if (controller.signal.aborted) break;
          if (event.type === "done" && !store.isClosed) {
            try {
              const turnNow = nowFn();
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
                      event.message.id,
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
                ...event,
                message: {
                  ...event.message,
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
            }
          }
          yield event;
        }
      } finally {
        abort();
      }
    }

    return sseResponse<TurnEvent>({
      stream: turnStream(),
      abort,
    });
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

    const character = getBundledCharacter(found.characterId);
    if (!character || !character.voice_id.trim()) {
      return jsonResponse(503, { detail: "她还没有配置音色，朗读不了" });
    }

    const body = parseBodyRecord(init.body) ?? {};
    const creds = extractTtsCredentials(body);
    if (!creds) {
      return jsonResponse(422, {
        detail: "请先在「设置 → 自带密钥」填写 Fish Audio 语音合成密钥",
        code: "own_key",
      });
    }

    const text = extractVoicedJaLines(found.rawContent);
    if (!text) {
      return jsonResponse(422, { detail: "这句话没有可朗读的日文内容" });
    }

    const catalog = getPublicCatalog();
    try {
      const audio = await synthesizeFishTts({
        apiKey: creds.apiKey,
        model: creds.model,
        voiceId: character.voice_id,
        text,
        sampleRate: 44100,
        latency: "normal",
        readings: catalog.readings,
        fetchImpl: this.fetchImpl,
        signal: init.signal ?? undefined,
      });
      return binaryResponse(200, audio, "audio/mpeg");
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
