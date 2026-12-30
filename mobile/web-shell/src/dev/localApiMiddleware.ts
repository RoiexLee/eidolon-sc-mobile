// Vite dev-only Node middleware bridging `/api/*` straight into the real local engine
// (`NodeSqliteAdapter` + `LocalStore` + `LocalConversationEngine` + `LocalRouter`)
// and serving `/bundled/*` directly from `mobile/assets/bundled/`.

import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

import type { LLMOffer, LLMProvider } from "@/lib/llmProviders";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openNodeSqlite } from "@mobile/engine/db/nodeSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { LLM_PROVIDER_PRESETS } from "@mobile/engine/llm/presets";
import type { LlmEndpointConfig, LocalLlmSettings, ReasoningEffort } from "@mobile/engine/llm/types";
import { LocalRouter } from "@mobile/engine/router/localRouter";
import { isLocalSseResponse, LOCAL_SSE_STREAM } from "@mobile/engine/router/sseSymbol";

interface DevRuntime {
  router: LocalRouter;
  store: LocalStore;
  updateSettingsFromBody: (bodyText: string | undefined) => void;
  close: () => Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".woff2": "font/woff2",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const VALID_EFFORTS = new Set<string>(["none", "minimal", "low", "medium", "high", "xhigh"]);

function toEndpointConfig(raw: unknown): LlmEndpointConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const apiKey = typeof obj.api_key === "string" ? obj.api_key.trim() : "";
  const baseUrl = typeof obj.base_url === "string" ? obj.base_url.trim() : "";
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (!apiKey || !baseUrl || !model) return null;
  const protocol = obj.protocol === "anthropic" ? "anthropic" : "openai";
  const effort =
    typeof obj.reasoning_effort === "string" && VALID_EFFORTS.has(obj.reasoning_effort)
      ? (obj.reasoning_effort as ReasoningEffort)
      : null;
  return {
    providerId: "custom",
    protocol,
    baseUrl,
    apiKey,
    model,
    reasoningEffort: effort,
  };
}

function readEnvDefaultSettings(): LocalLlmSettings | null {
  const apiKey = (process.env.EIDOLON_LLM_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.EIDOLON_LLM_BASE_URL || "https://api.openai.com/v1").trim();
  const model = (process.env.EIDOLON_LLM_MODEL || "gpt-4.1-mini").trim();
  const protocol = process.env.EIDOLON_LLM_PROTOCOL === "anthropic" ? "anthropic" : "openai";
  return {
    chat: {
      providerId: "env",
      protocol,
      baseUrl,
      apiKey,
      model,
    },
  };
}

/**
 * Rewrites `bundle://...` asset URIs in JSON responses into `/bundled/...` so browser preview
 * loads avatars, SCSP avatars, backgrounds, and signatures directly from `mobile/assets/bundled/`.
 */
function rewriteBundleUris(text: string): string {
  return text.replace(/"bundle:\/\/([^"]+)"/g, '"/bundled/$1"');
}

function buildPresetProviders(): LLMProvider[] {
  return LLM_PROVIDER_PRESETS.filter((p) => p.id !== "custom" && p.baseUrl).map((p) => ({
    id: p.id,
    name: p.name,
    protocol: p.protocol === "anthropic" ? "anthropic" : "chat-completions",
    base_url: p.baseUrl,
    base_urls: [p.baseUrl],
  }));
}

function buildPresetModels(providerId: string): LLMOffer[] {
  const preset = LLM_PROVIDER_PRESETS.find((p) => p.id === providerId);
  if (!preset || !preset.baseUrl) return [];
  const protocol = preset.protocol === "anthropic" ? "anthropic" : "chat-completions";
  return preset.models.map((m) => ({
    model: m.id,
    name: m.label,
    protocol,
    base_url: preset.baseUrl,
  }));
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function createRuntime(dbPath: string): DevRuntime {
  const db = openNodeSqlite(dbPath);
  const store = new LocalStore(db);

  let cachedSettings: LocalLlmSettings | null = readEnvDefaultSettings();
  const activeAborts = new Set<AbortController>();
  const registerAbort = (controller: AbortController) => {
    activeAborts.add(controller);
    return () => activeAborts.delete(controller);
  };

  const getSettings = () => cachedSettings;

  const updateSettingsFromBody = (bodyText: string | undefined) => {
    if (!bodyText) return;
    try {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      const ownKeys =
        parsed.own_keys && typeof parsed.own_keys === "object" && !Array.isArray(parsed.own_keys)
          ? (parsed.own_keys as Record<string, unknown>)
          : null;
      if (!ownKeys) return;
      const chat = toEndpointConfig(ownKeys.llm);
      if (!chat) return;
      const background = toEndpointConfig(ownKeys.memory_llm);
      cachedSettings = { chat, background };
    } catch {
      // Non-JSON body; ignore.
    }
  };

  const engine = new LocalConversationEngine({
    store,
    getSettings,
    registerAbort,
  });

  const router = new LocalRouter({
    store,
    engine,
    getSettings,
    registerAbort,
  });

  return {
    router,
    store,
    updateSettingsFromBody,
    async close() {
      for (const ctrl of Array.from(activeAborts)) {
        ctrl.abort();
      }
      activeAborts.clear();
      await engine.waitForPendingTitles().catch(() => {});
      await store.close().catch(() => {});
    },
  };
}

export function createDevLocalHandlers(options: { dbPath: string; bundledDir: string }) {
  const runtime = createRuntime(options.dbPath);
  const bundledRoot = path.resolve(options.bundledDir);

  const handleBundled = (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): void => {
    const reqUrl = req.url ?? "";
    if (!reqUrl.startsWith("/bundled/")) {
      next();
      return;
    }

    const pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
    const rel = decodeURIComponent(pathname.slice("/bundled/".length));
    const resolved = path.resolve(bundledRoot, rel);
    if (!resolved.startsWith(bundledRoot + path.sep) && resolved !== bundledRoot) {
      res.statusCode = 403;
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    const ext = path.extname(resolved).toLowerCase();
    res.statusCode = 200;
    res.setHeader("Content-Type", MIME_TYPES[ext] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=3600");
    fs.createReadStream(resolved).pipe(res);
  };

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> => {
    const reqUrl = req.url ?? "";
    if (!reqUrl.startsWith("/api/") && reqUrl !== "/api") {
      next();
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(reqUrl, "http://127.0.0.1");

    // Supply built-in provider/model presets so `/settings/own-keys` picker works out of the box in dev preview.
    if (parsedUrl.pathname === "/api/account/keys/llm/providers" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ providers: buildPresetProviders() }));
      return;
    }
    const providerModelsMatch = /^\/api\/account\/keys\/llm\/providers\/([^/]+)\/models$/.exec(
      parsedUrl.pathname,
    );
    if (providerModelsMatch && method === "GET") {
      const providerId = decodeURIComponent(providerModelsMatch[1]);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ models: buildPresetModels(providerId) }));
      return;
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    req.on("close", onClose);

    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
        else if (Array.isArray(value)) headers.set(key, value.join(", "));
      }

      let bodyText: string | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const raw = await readRequestBody(req);
        if (raw.length > 0) {
          bodyText = raw.toString("utf8");
          runtime.updateSettingsFromBody(bodyText);
        }
      }

      const localRes = await runtime.router.handle(reqUrl, {
        method,
        headers,
        body: bodyText,
        signal: controller.signal,
      });

      if (isLocalSseResponse(localRes)) {
        res.statusCode = localRes.status;
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();

        const { stream, abort } = localRes[LOCAL_SSE_STREAM];

        const onClientDisconnect = () => abort();
        req.on("close", onClientDisconnect);
        try {
          for await (const event of stream) {
            if (res.writableEnded || res.destroyed) break;
            res.write(`data: ${JSON.stringify(event)}\n\n`);
          }
        } finally {
          req.off("close", onClientDisconnect);
          abort();
          if (!res.writableEnded) res.end();
        }
        return;
      }

      res.statusCode = localRes.status;
      localRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });

      if (localRes.status === 204 || localRes.status === 205 || localRes.status === 304) {
        res.end();
        return;
      }

      const contentType = localRes.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const text = await localRes.text();
        res.end(rewriteBundleUris(text));
        return;
      }

      if (contentType.startsWith("text/")) {
        res.end(await localRes.text());
        return;
      }

      const buf = Buffer.from(await localRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            detail: err instanceof Error ? err.message : "本地开发中间件内部错误",
          }),
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      req.off("close", onClose);
    }
  };

  return {
    handleBundled,
    handleApi,
    close: runtime.close,
  };
}
