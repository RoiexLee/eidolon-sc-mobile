// In-process API router emulating the Eidolon-SC REST & SSE contract in standalone local mode.
//
// Returns `LocalTransportResponse` objects compatible with `frontend/src/lib/api.ts`'s `json<T>`,
// `expectNoContent`, and `apiTransport.native.ts`'s `LOCAL_SSE_STREAM` fast path without touching
// network sockets or relying on browser-only `ReadableStream` constructors in Hermes.

import type { Account, Birthday, City, Gender, ProducerProfile, TurnEvent } from "@/lib/api";
import {
  LocalConversationEngine,
  MAX_INPUT_LENGTH,
} from "@mobile/engine/conversation/engine";
import type { LocalStore } from "@mobile/engine/db/store";
import { listLlmModels, testLlmConnection } from "@mobile/engine/llm/client";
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
import {
  nearestCityOpenMeteo,
  searchCitiesOpenMeteo,
} from "@mobile/engine/prompt/weather";
import {
  LOCAL_SSE_STREAM,
  type LocalSsePayload,
  type LocalTransportResponse,
} from "@mobile/engine/router/sseSymbol";

const LOCAL_ACCOUNT: Account = {
  id: "local",
  name: "制作人",
  sign_in_methods: [],
  is_admin: false,
  exempting_keys: ["llm"],
  reach_outs: null,
  cycles: null,
  moments: null,
  letters: false,
  sponsor_version: null,
  deployer_tts: false,
};

const UNSUPPORTED_MESSAGE =
  "当前纯本地模式暂未开启此功能，可在设置中切换自托管服务器。";

const MAX_FORM_OF_ADDRESS_LENGTH = 40;
const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const VALID_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export interface LocalRouterOptions {
  store: LocalStore;
  engine: LocalConversationEngine;
  getSettings: () => LocalLlmSettings | null;
  registerAbort?: (controller: AbortController) => () => void;
  fetchImpl?: typeof fetch;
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
  return "openai";
}

function normalizeReasoningEffort(raw: unknown): ReasoningEffort | null {
  if (typeof raw === "string" && VALID_EFFORTS.has(raw)) {
    return raw as ReasoningEffort;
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

export class LocalRouter {
  private readonly store: LocalStore;
  private readonly engine: LocalConversationEngine;
  private readonly getSettings: () => LocalLlmSettings | null;
  private readonly registerAbort?: (controller: AbortController) => () => void;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: LocalRouterOptions) {
    this.store = opts.store;
    this.engine = opts.engine;
    this.getSettings = opts.getSettings;
    this.registerAbort = opts.registerAbort;
    this.fetchImpl = opts.fetchImpl;
  }

  async handle(path: string, init: RequestInit = {}): Promise<LocalTransportResponse> {
    const method = (init.method ?? "GET").toUpperCase();
    const url = new URL(path, "http://local.invalid");
    const pathname = url.pathname;
    const query = url.searchParams;

    // 1. Account & exemption
    if (pathname === "/api/account" && method === "GET") {
      return jsonResponse(200, LOCAL_ACCOUNT);
    }

    if (pathname === "/api/account/keys/exemption" && method === "GET") {
      return jsonResponse(200, { turns: true, calls: false });
    }

    // 2. LLM key probe & model listing
    if (pathname === "/api/account/keys/llm/check" && method === "POST") {
      return this.handleLlmCheck(init);
    }

    if (pathname === "/api/account/keys/llm/models" && method === "POST") {
      return this.handleLlmModels(init);
    }

    // 3. Characters
    if (pathname === "/api/characters" && method === "GET") {
      const catalog = getPublicCatalog();
      const characters = listBundledCharacters().map((char) =>
        toApiCharacter(char, catalog.world),
      );
      return jsonResponse(200, characters);
    }

    // 4. Conversations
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

    // 5. Producer profile & cities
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

    // 6. Memories (no-op empty storage in v0.2-A)
    if (pathname === "/api/memories" && method === "GET") {
      return jsonResponse(200, []);
    }
    if (pathname === "/api/memories" && method === "DELETE") {
      return noContentResponse();
    }
    if (/^\/api\/memories\/[^/]+$/.test(pathname) && method === "DELETE") {
      return noContentResponse();
    }

    // 7. Everything else unsupported in standalone local mode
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

    const settings = this.getSettings();
    if (!settings?.chat?.apiKey?.trim()) {
      return jsonResponse(422, {
        detail: "请先在设置中填写大语言模型 API Key",
        code: "own_key",
      });
    }
    if (!settings.chat.baseUrl.trim() || !settings.chat.model.trim()) {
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

    async function* turnStream(): AsyncGenerator<TurnEvent> {
      try {
        for await (const event of engine.runTurn(conversationId, text, {
          signal: controller.signal,
          timeZone,
        })) {
          if (controller.signal.aborted) break;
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

    const config: LlmEndpointConfig = {
      providerId,
      protocol: normalizeProtocol(body.protocol),
      baseUrl,
      apiKey,
      model,
      reasoningEffort: normalizeReasoningEffort(body.reasoning_effort ?? body.reasoningEffort),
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
