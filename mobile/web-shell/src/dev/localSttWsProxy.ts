// Vite dev-only local WebSocket proxy for realtime streaming STT (`/__local_stt`).
//
// Bridges browser 16 kHz Int16LE PCM frames to `connectLocalStt` (Alibaba Cloud Bailian /
// Soniox) using Node's `ws` library so the browser preview can open authenticated upstream
// WebSocket handshakes (custom `Authorization` headers) with zero extra npm dependencies.

import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import type NodeWebSocket from "ws";

import {
  BAILIAN_REGIONS,
  STT_PROVIDERS,
  type BailianRegion,
  type SttProvider,
} from "@/lib/localOwnKeys";
import { LlmClientError } from "@mobile/engine/llm/types";
import { getPublicCatalog } from "@mobile/engine/prompt/catalog";
import type { ServiceStatusTracker } from "@mobile/engine/serviceStatus";
import { buildHotWords } from "@mobile/engine/voice/hotWords";
import { connectLocalStt, type LocalSttSession } from "@mobile/engine/voice/sttClient";

const require = createRequire(import.meta.url);
const WsModule = require("ws") as typeof NodeWebSocket;

export const LOCAL_STT_WS_PATH = "/__local_stt";

interface StartMessage {
  type: "start";
  characterId?: string;
  provider?: string;
  apiKey?: string;
  region?: string | null;
}

interface ControlMessage {
  type: string;
  muted?: unknown;
  characterId?: unknown;
  provider?: unknown;
  apiKey?: unknown;
  region?: unknown;
}

function rawDataToUint8Array(data: NodeWebSocket.Data): Uint8Array {
  if (typeof data === "string") {
    const buf = Buffer.from(data, "utf8");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (Buffer.isBuffer(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const merged = Buffer.concat(data);
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
  }
  return new Uint8Array(data);
}

function rawDataToUtf8(data: NodeWebSocket.Data): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function isOneOf<T extends string>(value: unknown, known: readonly T[]): value is T {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

function shouldBypassEnvProxy(hostname: string): boolean {
  const noProxyRaw = process.env.NO_PROXY || process.env.no_proxy || "";
  if (!noProxyRaw.trim()) return false;
  const host = hostname.toLowerCase();
  for (const rawEntry of noProxyRaw.split(",")) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const clean = entry.replace(/^\./, "");
    if (host === clean || host.endsWith(`.${clean}`)) return true;
  }
  return false;
}

function resolveEnvProxyForWs(wsUrl: string): URL | null {
  let target: URL;
  try {
    target = new URL(wsUrl);
  } catch {
    return null;
  }
  if (shouldBypassEnvProxy(target.hostname)) return null;
  const proxyRaw =
    target.protocol === "wss:"
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!proxyRaw || !proxyRaw.trim()) return null;
  try {
    const parsed = new URL(proxyRaw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Zero-dependency HTTP CONNECT tunnel agent so Node `ws` connects to overseas WSS endpoints
 * (such as `wss://api.fish.audio/v1/tts/live` or `wss://stt-rt.soniox.com`) via `HTTPS_PROXY`.
 */
class HttpConnectTunnelAgent extends https.Agent {
  private readonly proxyUrl: URL;
  private readonly targetIsTls: boolean;

  constructor(proxyUrl: URL, targetIsTls: boolean) {
    super({ keepAlive: false });
    this.proxyUrl = proxyUrl;
    this.targetIsTls = targetIsTls;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex {
    const rawOpts = options as Record<string, unknown>;
    const targetHost = String(rawOpts.host ?? rawOpts.hostname ?? "");
    const targetPort = Number(rawOpts.port ?? (this.targetIsTls ? 443 : 80));
    const proxyPort =
      this.proxyUrl.port ? Number(this.proxyUrl.port) : this.proxyUrl.protocol === "https:" ? 443 : 80;
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    };
    if (this.proxyUrl.username || this.proxyUrl.password) {
      const creds = Buffer.from(
        `${decodeURIComponent(this.proxyUrl.username)}:${decodeURIComponent(this.proxyUrl.password)}`,
      ).toString("base64");
      headers["Proxy-Authorization"] = `Basic ${creds}`;
    }

    const req = http.request({
      host: this.proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers,
    });

    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        callback?.(
          new Error(`Proxy CONNECT ${targetHost}:${targetPort} failed (${res.statusCode})`),
          socket,
        );
        return;
      }
      if (!this.targetIsTls) {
        callback?.(null, socket);
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: String(rawOpts.servername ?? targetHost),
      });
      callback?.(null, tlsSocket);
    });

    req.once("error", (err) => {
      callback?.(err, undefined as unknown as Duplex);
    });
    req.end();
    // Node's `http.ClientRequest` ignores the sync return when `callback` is supplied.
    return undefined as unknown as Duplex;
  }
}

/**
 * Thin compatibility adapter wrapping Node `ws.WebSocket` to match React Native's
 * 3-argument WebSocket constructor (`new WebSocket(url, protocols?, { headers })`) and
 * browser-like `onopen`/`onmessage`/`onerror`/`onclose` callbacks expected by `sttClient.ts`
 * and `fishWsTts.ts`, with automatic `HTTPS_PROXY`/`HTTP_PROXY` CONNECT tunneling.
 */
export class NodeWebSocketAdapter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  private readonly raw: NodeWebSocket;
  private closingExplicitly = false;

  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: { message?: string }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;

  constructor(
    url: string,
    protocols?: string | string[] | null,
    options?: { headers?: Record<string, string> },
  ) {
    const proxyUrl = resolveEnvProxyForWs(url);
    const wsOptions: NodeWebSocket.ClientOptions = {};
    if (options?.headers) {
      wsOptions.headers = options.headers;
    }
    if (proxyUrl) {
      wsOptions.agent = new HttpConnectTunnelAgent(proxyUrl, url.startsWith("wss:"));
    }
    const hasOpts = Object.keys(wsOptions).length > 0;
    if (protocols !== undefined && protocols !== null) {
      this.raw = hasOpts ? new WsModule(url, protocols, wsOptions) : new WsModule(url, protocols);
    } else if (hasOpts) {
      this.raw = new WsModule(url, wsOptions);
    } else {
      this.raw = new WsModule(url);
    }

    this.raw.on("open", () => {
      this.onopen?.({});
    });

    this.raw.on("message", (data: NodeWebSocket.Data, isBinary?: boolean) => {
      const binary = typeof isBinary === "boolean" ? isBinary : typeof data !== "string";
      if (binary) {
        this.onmessage?.({ data: rawDataToUint8Array(data) });
      } else {
        this.onmessage?.({ data: rawDataToUtf8(data) });
      }
    });

    // Always bind an `error` listener so Node's EventEmitter never crashes the Vite server.
    this.raw.on("error", (err: Error) => {
      if (this.closingExplicitly) return;
      this.onerror?.({ message: err.message });
    });

    this.raw.on("close", (code: number, reason: string | Buffer) => {
      this.onclose?.({
        code,
        reason: typeof reason === "string" ? reason : reason.toString("utf8"),
      });
    });
  }

  get readyState(): number {
    return this.raw.readyState;
  }

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.raw.send(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.raw.send(Buffer.from(data));
      return;
    }
    this.raw.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  close(code?: number, reason?: string): void {
    this.closingExplicitly = true;
    if (this.raw.readyState === WsModule.CONNECTING) {
      this.raw.terminate();
      return;
    }
    if (this.raw.readyState === WsModule.OPEN) {
      this.raw.close(code, reason);
    }
  }
}

export interface LocalSttWsProxy {
  /** Handles `/__local_stt` upgrade requests; returns `false` for all other paths (e.g. HMR). */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  /** Closes all active browser connections and upstream STT sessions cleanly. */
  close(): Promise<void>;
}

export function createLocalSttWsProxy(options: {
  statusTracker: ServiceStatusTracker;
  connectStt?: typeof connectLocalStt;
}): LocalSttWsProxy {
  const { statusTracker, connectStt = connectLocalStt } = options;
  const wss = new WsModule.Server({ noServer: true });
  const activeCleanups = new Set<() => Promise<void>>();

  const sendJson = (clientWs: NodeWebSocket, payload: Record<string, unknown>): void => {
    if (clientWs.readyState !== WsModule.OPEN) return;
    try {
      clientWs.send(JSON.stringify(payload));
    } catch {
      // Ignore write failures on disconnecting sockets.
    }
  };

  wss.on("connection", (clientWs: NodeWebSocket) => {
    let started = false;
    let closed = false;
    let pendingMuted = false;
    let session: LocalSttSession | null = null;
    const startAbort = new AbortController();

    const cleanup = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      activeCleanups.delete(cleanup);
      if (!startAbort.signal.aborted) {
        startAbort.abort();
      }
      const activeSession = session;
      session = null;
      if (activeSession) {
        await activeSession.close().catch(() => {});
      }
      if (
        clientWs.readyState === WsModule.OPEN ||
        clientWs.readyState === WsModule.CONNECTING
      ) {
        try {
          clientWs.close();
        } catch {
          clientWs.terminate();
        }
      }
    };

    activeCleanups.add(cleanup);

    const handleStart = async (msg: StartMessage): Promise<void> => {
      if (started || closed) return;
      started = true;

      const provider: SttProvider | null = isOneOf(msg.provider, STT_PROVIDERS)
        ? msg.provider
        : null;
      const apiKey = typeof msg.apiKey === "string" ? msg.apiKey.trim() : "";
      const region: BailianRegion | null = isOneOf(msg.region, BAILIAN_REGIONS)
        ? msg.region
        : null;

      if (!provider) {
        sendJson(clientWs, {
          type: "error",
          message: "不支持的语音识别服务商",
          code: "own_key",
        });
        await cleanup();
        return;
      }
      if (!apiKey) {
        sendJson(clientWs, {
          type: "error",
          message: "请先在「设置 → 自带密钥」填写语音识别（STT）API Key",
          code: "own_key",
        });
        await cleanup();
        return;
      }

      const hotWords = buildHotWords(getPublicCatalog());

      try {
        const connected = await connectStt({
          provider,
          apiKey,
          region,
          hotWords,
          signal: startAbort.signal,
          WebSocketImpl: NodeWebSocketAdapter as unknown as typeof WebSocket,
          callbacks: {
            onInterim: (text) => {
              if (!closed) {
                sendJson(clientWs, { type: "interim", text });
              }
            },
            onFinal: (text) => {
              if (!closed) {
                statusTracker.record("stt", true);
                sendJson(clientWs, { type: "final", text });
              }
            },
            onSpeechStart: () => {
              if (!closed) {
                sendJson(clientWs, { type: "speech-start" });
              }
            },
            onSpeechEnd: () => {
              if (!closed) {
                sendJson(clientWs, { type: "speech-end" });
              }
            },
            onError: (err) => {
              if (closed) return;
              statusTracker.record("stt", false);
              sendJson(clientWs, {
                type: "error",
                message: err.message,
                ...(err instanceof LlmClientError && err.code ? { code: err.code } : {}),
              });
            },
            onClose: () => {
              if (closed) return;
              sendJson(clientWs, { type: "closed" });
              void cleanup();
            },
          },
        });

        if (closed) {
          await connected.close().catch(() => {});
          return;
        }

        session = connected;
        if (pendingMuted) {
          session.setMuted(true);
        }
        statusTracker.record("stt", true);
        sendJson(clientWs, { type: "ready" });
      } catch (err) {
        if (closed || startAbort.signal.aborted) return;
        statusTracker.record("stt", false);
        const message = err instanceof Error ? err.message : "连接语音识别服务失败";
        sendJson(clientWs, {
          type: "error",
          message,
          ...(err instanceof LlmClientError && err.code ? { code: err.code } : {}),
        });
        await cleanup();
      }
    };

    clientWs.on("message", (data: NodeWebSocket.Data, isBinary?: boolean) => {
      if (closed) return;

      const binary = typeof isBinary === "boolean" ? isBinary : typeof data !== "string";
      if (binary) {
        if (!session) return;
        const pcmBytes = rawDataToUint8Array(data);
        if (pcmBytes.byteLength > 0) {
          session.sendPcm(pcmBytes);
        }
        return;
      }

      let parsed: ControlMessage | null = null;
      try {
        const raw = JSON.parse(rawDataToUtf8(data)) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          parsed = raw as ControlMessage;
        }
      } catch {
        return;
      }
      if (!parsed || typeof parsed.type !== "string") return;

      switch (parsed.type) {
        case "start":
          void handleStart(parsed as StartMessage);
          break;
        case "mute":
          pendingMuted = Boolean(parsed.muted);
          session?.setMuted(pendingMuted);
          break;
        case "finalize":
          session?.finalize();
          break;
        case "close":
          void cleanup();
          break;
        default:
          break;
      }
    });

    clientWs.on("close", () => {
      void cleanup();
    });

    clientWs.on("error", () => {
      void cleanup();
    });
  });

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const reqUrl = req.url ?? "";
    let pathname = "";
    try {
      pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
    } catch {
      return false;
    }
    if (pathname !== LOCAL_STT_WS_PATH) {
      return false;
    }

    wss.handleUpgrade(req, socket as Socket, head, (ws: NodeWebSocket) => {
      wss.emit("connection", ws, req);
    });
    return true;
  };

  const close = async (): Promise<void> => {
    const pending = Array.from(activeCleanups).map((fn) => fn().catch(() => {}));
    await Promise.allSettled(pending);
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return { handleUpgrade, close };
}
