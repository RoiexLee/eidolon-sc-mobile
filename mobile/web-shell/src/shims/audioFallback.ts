// Runtime browser/WebView compatibility shims installed before React mounts:
// 1. iOS WKWebView lacks Ogg Vorbis support: automatically redirect `/sounds/connect.ogg` -> `/sounds/connect.mp3`.
// 2. Native WebView `bundle://` & API binary image resolver: lazily resolves `bundle://...` via
//    `asset.read` and `/api/photos/*/image`, `/api/moments/*/image` via bridged `api(path)` -> `blob:` URLs.
// 3. Offline embedded WebView (`isNativeWebView()` && `location.origin === "https://eidolon.local"`):
//    intercepts `/gifts/...`, `/reset-card/...`, `/bar/img/...`, `/bar/fonts/...`, and `/sounds/...`
//    (with `.ogg` -> `.mp3`), mapping them to `bundle://...` and resolving base64 `data:` URIs via
//    `asset.read` (cached in memory by `transportClient`). Desktop HTTP preview (`http://localhost:*`
//    / LAN Vite) is untouched and continues serving static paths over HTTP.
// 4. Native WebView `<a download>` interceptor: bridges `blob:` image downloads (such as stats share
//    cards) to `shareNativeImage` and offline `/api/account/data-package` exports to `saveNativeDownload`.

import { api } from "../bridge/apiTransport.webview";
import {
  isNativeWebView,
  readBundledAsset,
  saveNativeDownload,
  shareNativeImage,
  transcodeNativeOgg,
} from "../bridge/transportClient";

const OFFLINE_ORIGIN = "https://eidolon.local";
const API_IMAGE_PATH_RE =
  /^\/api\/(?:(?:photos|moments)\/[^/?#]+\/image|local\/packs\/files\/.+\.(?:png|jpe?g|webp|gif))(?:\?.*)?$/i;
const LOCAL_PACK_FILES_PATH_RE = /^\/api\/local\/packs\/files\/.+$/i;
const LOCAL_PACK_AUDIO_PATH_RE =
  /^\/api\/local\/packs\/files\/.+\.(?:ogg|m4a|mp3|wav)(?:\?.*)?$/i;
const BAR_OGG_PATH_RE = /\/bar\/(?:music|sfx)\/[^/?#]+\.ogg(?:\?.*)?$/i;

let installed = false;
const apiImageBlobCache = new Map<string, string>();
const inflightApiImages = new Map<string, Promise<string | null>>();
const apiAudioBlobCache = new Map<string, string>();
const inflightApiAudio = new Map<string, Promise<string | null>>();
const loadedBarFonts = new Set<string>();

function isOfflineNativeWebView(): boolean {
  return (
    typeof window !== "undefined" &&
    isNativeWebView() &&
    window.location.origin === OFFLINE_ORIGIN
  );
}

function rewriteConnectOgg(url: string): string {
  if (url === "/sounds/connect.ogg" || url.endsWith("/sounds/connect.ogg")) {
    return `${url.slice(0, -4)}.mp3`;
  }
  return url;
}

function stripOfflineOrigin(url: string): string {
  if (url.startsWith(`${OFFLINE_ORIGIN}/`)) {
    return url.slice(OFFLINE_ORIGIN.length);
  }
  return url;
}

/** Maps a raw image URL to a `bundle://...` key when it needs native `asset.read` resolution. */
function toImageBundleUrl(raw: string): string | null {
  if (!raw) return null;
  if (raw.startsWith("bundle://")) return raw;
  if (!isOfflineNativeWebView()) return null;

  const relative = (stripOfflineOrigin(raw).split("?")[0] ?? "").trim();
  if (
    relative.startsWith("/gifts/") ||
    relative.startsWith("/reset-card/") ||
    relative.startsWith("/bar/img/")
  ) {
    return `bundle://${relative.slice(1)}`;
  }
  return null;
}

/** Matches `/api/photos/<id>/image` and `/api/moments/<id>/image` inside native WebView. */
function toApiImagePath(raw: string): string | null {
  if (!raw || !isNativeWebView()) return null;
  const relative = stripOfflineOrigin(raw.trim());
  if (API_IMAGE_PATH_RE.test(relative)) {
    return relative;
  }
  return null;
}

/** Maps a `/bar/fonts/...` or `./bar/fonts/...` URL to `bundle://bar/fonts/...` in offline WebView mode. */
function toBarFontBundleUrl(raw: string): string | null {
  if (!raw || !isOfflineNativeWebView()) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("bundle://bar/fonts/")) return trimmed;

  const relative = (stripOfflineOrigin(trimmed).split("?")[0] ?? "").trim();
  if (relative.startsWith("/bar/fonts/")) {
    return `bundle://${relative.slice(1)}`;
  }
  if (relative.startsWith("./bar/fonts/")) {
    return `bundle://${relative.slice(2)}`;
  }
  if (relative.startsWith("bar/fonts/")) {
    return `bundle://${relative}`;
  }
  return null;
}

/** Fetches a protected binary image endpoint through bridged `api(path)` and caches its `blob:` URL. */
function readApiImageBlobUrl(path: string): Promise<string | null> {
  const cached = apiImageBlobCache.get(path);
  if (cached) return Promise.resolve(cached);

  const pending = inflightApiImages.get(path);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const res = await api(path, { method: "GET" });
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) return null;
      const contentType = res.headers.get("content-type") || "image/png";
      const blobUrl = URL.createObjectURL(new Blob([buf], { type: contentType }));
      apiImageBlobCache.set(path, blobUrl);
      return blobUrl;
    } catch {
      return null;
    } finally {
      inflightApiImages.delete(path);
    }
  })();

  inflightApiImages.set(path, promise);
  return promise;
}

type ResolvedImageSource = {
  key: string;
  load: () => Promise<string | null>;
};

function toLocalPackFilePath(raw: string): string | null {
  if (!raw || !isNativeWebView()) return null;
  const relative = stripOfflineOrigin(raw.trim());
  if (LOCAL_PACK_FILES_PATH_RE.test(relative)) {
    return relative;
  }
  return null;
}

function toLocalPackAudioPath(raw: string): string | null {
  if (!raw || !isNativeWebView()) return null;
  const relative = stripOfflineOrigin(raw.trim());
  if (LOCAL_PACK_AUDIO_PATH_RE.test(relative)) {
    return relative;
  }
  return null;
}

function readApiAudioBlobUrl(path: string): Promise<string | null> {
  const cached = apiAudioBlobCache.get(path);
  if (cached) return Promise.resolve(cached);

  const pending = inflightApiAudio.get(path);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const res = await api(path, { method: "GET" });
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength === 0) return null;
      const contentType = res.headers.get("content-type") || "audio/mp4";
      const blobUrl = URL.createObjectURL(new Blob([buf], { type: contentType }));
      apiAudioBlobCache.set(path, blobUrl);
      return blobUrl;
    } catch {
      return null;
    } finally {
      inflightApiAudio.delete(path);
    }
  })();

  inflightApiAudio.set(path, promise);
  return promise;
}

function resolveNativeImageSource(raw: string): ResolvedImageSource | null {
  const bundleUrl = toImageBundleUrl(raw);
  if (bundleUrl) {
    return { key: bundleUrl, load: () => readBundledAsset(bundleUrl) };
  }
  const apiPath = toApiImagePath(raw);
  if (apiPath) {
    return { key: apiPath, load: () => readApiImageBlobUrl(apiPath) };
  }
  return null;
}

/** Maps a raw audio URL to a `bundle://sounds/...` key in offline WebView mode. */
function toAudioBundleUrl(raw: string): string | null {
  if (!raw || !isOfflineNativeWebView()) return null;
  const rewritten = rewriteConnectOgg(raw);
  if (rewritten.startsWith("bundle://sounds/")) return rewritten;

  const relative = stripOfflineOrigin(rewritten);
  if (relative.startsWith("/sounds/")) {
    return `bundle://${relative.slice(1)}`;
  }
  return null;
}

function isBarOggAudioUrl(raw: string): boolean {
  if (!raw) return false;
  return BAR_OGG_PATH_RE.test(raw.trim());
}

function replaceOggWithM4a(raw: string): string {
  return raw.replace(/\.ogg(\?.*)?$/i, ".m4a$1");
}

function decodeDataUriToBytes(dataUri: string): Uint8Array | null {
  const comma = dataUri.indexOf(",");
  if (comma < 0) return null;
  try {
    const bin = atob(dataUri.slice(comma + 1));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function supportsOggVorbis(): boolean {
  if (typeof Audio === "undefined") return true;
  try {
    const probe = new Audio();
    return probe.canPlayType('audio/ogg; codecs="vorbis"') !== "";
  } catch {
    return false;
  }
}

interface PendingAudioState {
  requested: string;
  playRequested: boolean;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

const pendingMedia = new WeakMap<HTMLMediaElement, PendingAudioState>();

function installAudioShims(): void {
  if (typeof window === "undefined") return;

  const offline = isOfflineNativeWebView();
  const nativeWebView = isNativeWebView();
  const nativeOggSupported = supportsOggVorbis();
  const needsOggFallback = offline || nativeWebView || !nativeOggSupported;
  if (!needsOggFallback) return;

  const originalCanPlayType = HTMLMediaElement.prototype.canPlayType;
  const originalFetch = window.fetch.bind(window);
  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  const originalSrcSet = srcDescriptor?.set;
  const originalPlay = HTMLMediaElement.prototype.play;
  const originalPause = HTMLMediaElement.prototype.pause;

  // On iOS Safari/WKWebView (`!nativeOggSupported`), allow upstream `useBarSound.ts` to keep bar
  // tracks & SFX enabled; actual `.ogg` loads are transparently resolved via `.m4a` sibling first,
  // falling back to native Ogg->WAV transcoding inside WebView.
  if (!nativeOggSupported && typeof originalCanPlayType === "function") {
    HTMLMediaElement.prototype.canPlayType = function patchedCanPlayType(
      this: HTMLMediaElement,
      type: string,
    ): CanPlayTypeResult {
      if (typeof type === "string" && /^audio\/ogg\b/i.test(type.trim())) {
        return "maybe";
      }
      return originalCanPlayType.call(this, type);
    };
  }

  const resolveBarOggMediaUrl = async (oggUrl: string): Promise<string | null> => {
    const localPackPath = toLocalPackAudioPath(oggUrl);
    if (localPackPath) {
      const m4aPath = replaceOggWithM4a(localPackPath);
      const m4aBlob = await readApiAudioBlobUrl(m4aPath);
      if (m4aBlob) return m4aBlob;
      // Fallback: decode local pack Ogg via native transcode or raw blob when supported.
      return readApiAudioBlobUrl(localPackPath);
    }
    const m4aUrl = replaceOggWithM4a(oggUrl);
    try {
      const head = await originalFetch(m4aUrl, { method: "HEAD" });
      if (head.ok) return m4aUrl;
    } catch {
      // Ignore HEAD failures (e.g., CORS / missing .m4a) and fall back to native transcode.
    }
    if (isNativeWebView()) {
      return transcodeNativeOgg(oggUrl);
    }
    return null;
  };

  if (nativeWebView || !nativeOggSupported) {
    window.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const rawUrl =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();

      // Route `/api/local/packs/files/*` over the native WebView bridge (with `.m4a` sibling preference on iOS).
      const localPackPath = toLocalPackFilePath(rawUrl);
      if (localPackPath && (method === "GET" || method === "HEAD")) {
        if (!nativeOggSupported && method === "GET" && isBarOggAudioUrl(localPackPath)) {
          try {
            const m4aRes = await api(replaceOggWithM4a(localPackPath), {
              method: "GET",
              signal: init?.signal ?? undefined,
            });
            if (m4aRes.ok) return m4aRes;
          } catch {
            // Fall through to raw pack file.
          }
        }
        return api(localPackPath, {
          method,
          signal: init?.signal ?? undefined,
        });
      }

      if (!nativeOggSupported && method === "GET" && isBarOggAudioUrl(rawUrl)) {
        // 1. Prefer zero-cost sibling `.m4a` (hardware AAC decoded on iOS) when present.
        try {
          const m4aRes = await originalFetch(replaceOggWithM4a(rawUrl), init);
          if (m4aRes.ok) {
            return m4aRes;
          }
        } catch {
          // Fall through to native Ogg transcoding.
        }
        // 2. Native WebView fallback: decode external Ogg Vorbis via react-native-audio-api -> WAV.
        if (isNativeWebView()) {
          const dataUri = await transcodeNativeOgg(rawUrl);
          if (dataUri) {
            const bytes = decodeDataUriToBytes(dataUri);
            if (bytes) {
              const copy = new ArrayBuffer(bytes.byteLength);
              new Uint8Array(copy).set(bytes);
              return new Response(copy, {
                status: 200,
                headers: { "content-type": "audio/wav" },
              });
            }
          }
        }
      }
      return originalFetch(input, init);
    }) as typeof window.fetch;
  }

  const assignAsyncAudio = (
    el: HTMLMediaElement,
    key: string,
    loader: () => Promise<string | null>,
  ): void => {
    const state: PendingAudioState = {
      requested: key,
      playRequested: false,
      waiters: [],
    };
    pendingMedia.set(el, state);

    void loader().then((resolvedSrc) => {
      const current = pendingMedia.get(el);
      if (current !== state) return;
      pendingMedia.delete(el);

      if (!resolvedSrc) {
        for (const w of state.waiters) w.reject(new Error(`Unable to load audio: ${key}`));
        return;
      }

      if (originalSrcSet) {
        originalSrcSet.call(el, resolvedSrc);
      } else {
        el.setAttribute("src", resolvedSrc);
      }

      if (state.playRequested) {
        Promise.resolve(originalPlay.call(el)).then(
          () => {
            for (const w of state.waiters) w.resolve();
          },
          (err) => {
            for (const w of state.waiters) w.reject(err);
          },
        );
      } else {
        for (const w of state.waiters) w.resolve();
      }
    });
  };

  const assignOfflineAudio = (el: HTMLMediaElement, bundleUrl: string): void => {
    assignAsyncAudio(el, bundleUrl, () => readBundledAsset(bundleUrl));
  };

  if (srcDescriptor?.set && srcDescriptor.configurable && originalSrcSet) {
    Object.defineProperty(HTMLMediaElement.prototype, "src", {
      ...srcDescriptor,
      set(this: HTMLMediaElement, value: string) {
        if (typeof value === "string") {
          const bundleUrl = toAudioBundleUrl(value);
          if (bundleUrl) {
            assignOfflineAudio(this, bundleUrl);
            return;
          }
          if (!nativeOggSupported && isBarOggAudioUrl(value)) {
            assignAsyncAudio(this, value, () => resolveBarOggMediaUrl(value));
            return;
          }
          const localAudioPath = toLocalPackAudioPath(value);
          if (localAudioPath) {
            assignAsyncAudio(this, localAudioPath, () => readApiAudioBlobUrl(localAudioPath));
            return;
          }
          pendingMedia.delete(this);
          originalSrcSet.call(this, rewriteConnectOgg(value));
          return;
        }
        pendingMedia.delete(this);
        originalSrcSet.call(this, value);
      },
    });
  }

  if (offline || !nativeOggSupported) {
    HTMLMediaElement.prototype.play = function patchedPlay(this: HTMLMediaElement): Promise<void> {
      const pending = pendingMedia.get(this);
      if (pending) {
        pending.playRequested = true;
        return new Promise<void>((resolve, reject) => {
          pending.waiters.push({ resolve, reject });
        });
      }
      return originalPlay.call(this);
    };

    HTMLMediaElement.prototype.pause = function patchedPause(this: HTMLMediaElement): void {
      const pending = pendingMedia.get(this);
      if (pending) {
        pending.playRequested = false;
      }
      originalPause.call(this);
    };
  }

  const NativeAudio = window.Audio;
  if (typeof NativeAudio === "function") {
    const PatchedAudio = function AudioFallback(src?: string): HTMLAudioElement {
      if (typeof src === "string") {
        const bundleUrl = toAudioBundleUrl(src);
        if (bundleUrl) {
          const el = new NativeAudio();
          assignOfflineAudio(el, bundleUrl);
          return el;
        }
        if (!nativeOggSupported && isBarOggAudioUrl(src)) {
          const el = new NativeAudio();
          assignAsyncAudio(el, src, () => resolveBarOggMediaUrl(src));
          return el;
        }
        const localAudioPath = toLocalPackAudioPath(src);
        if (localAudioPath) {
          const el = new NativeAudio();
          assignAsyncAudio(el, localAudioPath, () => readApiAudioBlobUrl(localAudioPath));
          return el;
        }
        return new NativeAudio(rewriteConnectOgg(src));
      }
      return new NativeAudio(src);
    } as unknown as typeof Audio;
    PatchedAudio.prototype = NativeAudio.prototype;
    Object.setPrototypeOf(PatchedAudio, NativeAudio);
    window.Audio = PatchedAudio;
  }
}

function installBundleImageResolver(): void {
  if (typeof window === "undefined" || !isNativeWebView()) return;

  const imgSrcDescriptor = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  const originalSrcSet = imgSrcDescriptor?.set;
  const originalSetAttribute = Element.prototype.setAttribute;

  const applyResolvedImgSrc = (img: HTMLImageElement, source: ResolvedImageSource): void => {
    if (img.dataset.eidolonBundleSrc === source.key) return;
    img.dataset.eidolonBundleSrc = source.key;
    void source.load().then((resolvedUri) => {
      if (img.dataset.eidolonBundleSrc !== source.key) return;
      if (!resolvedUri) {
        delete img.dataset.eidolonBundleSrc;
        img.dispatchEvent(new Event("error"));
        return;
      }
      if (originalSrcSet) {
        originalSrcSet.call(img, resolvedUri);
      } else {
        originalSetAttribute.call(img, "src", resolvedUri);
      }
    });
  };

  if (imgSrcDescriptor?.set && imgSrcDescriptor.configurable && originalSrcSet) {
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...imgSrcDescriptor,
      set(this: HTMLImageElement, value: string) {
        if (typeof value === "string") {
          const source = resolveNativeImageSource(value);
          if (source) {
            applyResolvedImgSrc(this, source);
            return;
          }
        }
        delete this.dataset.eidolonBundleSrc;
        originalSrcSet.call(this, value);
      },
    });
  }

  // React 19 sets `<img src="...">` via `setAttribute`: intercept before WebView fires a 404 request.
  HTMLImageElement.prototype.setAttribute = function patchedImgSetAttribute(
    this: HTMLImageElement,
    qualifiedName: string,
    value: string,
  ): void {
    if (qualifiedName.toLowerCase() === "src" && typeof value === "string") {
      const source = resolveNativeImageSource(value);
      if (source) {
        applyResolvedImgSrc(this, source);
        return;
      }
      delete this.dataset.eidolonBundleSrc;
    }
    originalSetAttribute.call(this, qualifiedName, value);
  };

  const resolveBgUrl = (el: HTMLElement): void => {
    const bg = el.style.backgroundImage;
    if (!bg) return;
    const match = /url\(["']?([^"')]+)["']?\)/.exec(bg);
    if (!match) return;
    const rawUrl = match[1];
    const source = resolveNativeImageSource(rawUrl);
    if (!source) return;
    void source.load().then((resolvedUri) => {
      if (resolvedUri && el.style.backgroundImage.includes(rawUrl)) {
        el.style.backgroundImage = el.style.backgroundImage.replace(rawUrl, resolvedUri);
      }
    });
  };

  const processElement = (el: Element): void => {
    if (el instanceof HTMLImageElement) {
      const attr = el.getAttribute("src");
      if (attr) {
        const source = resolveNativeImageSource(attr);
        if (source) {
          el.removeAttribute("src");
          applyResolvedImgSrc(el, source);
        }
      }
    }
    if (el instanceof HTMLElement) {
      resolveBgUrl(el);
    }
  };

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "attributes" && record.target instanceof Element) {
        processElement(record.target);
      } else if (record.type === "childList") {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          processElement(node);
          node.querySelectorAll("img[src], [style*='url(']").forEach(processElement);
        }
      }
    }
  });

  if (document.documentElement) {
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["src", "style"],
    });
  }
}

function unquoteFontFamily(family: string): string {
  return family.trim().replace(/^(['"])(.*)\1$/, "$2");
}

function registerOfflineFontFace(family: string, dataUri: string, format: string | null): void {
  const srcValue = format ? `url("${dataUri}") format("${format}")` : `url("${dataUri}")`;
  if (typeof FontFace !== "undefined" && document.fonts) {
    try {
      const face = new FontFace(family, srcValue, { display: "block" });
      void face
        .load()
        .then((loaded) => {
          document.fonts.add(loaded);
        })
        .catch(() => {});
      return;
    } catch {
      // Fall through to inline @font-face style injection.
    }
  }
  const style = document.createElement("style");
  style.textContent = `@font-face{font-family:${JSON.stringify(family)};src:${srcValue};font-display:block;}`;
  (document.head ?? document.documentElement)?.appendChild(style);
}

function scanOfflineBarFonts(): void {
  if (!isOfflineNativeWebView() || typeof document === "undefined") return;

  const collect = (parent: CSSStyleSheet | CSSGroupingRule): void => {
    // Remove the original offline URL before document.fonts.load can request it.
    // Iterate backwards because CSSRuleList is live.
    for (let index = parent.cssRules.length - 1; index >= 0; index--) {
      const rule = parent.cssRules[index];
      if (typeof CSSFontFaceRule !== "undefined" && rule instanceof CSSFontFaceRule) {
        const rawFamily = rule.style.getPropertyValue("font-family");
        const family = unquoteFontFamily(rawFamily);
        const src = rule.style.getPropertyValue("src") || rule.cssText;
        if (!family || !src) continue;

        for (const match of src.matchAll(
          /url\((['"]?)([^'")]+)\1\)(?:\s*format\((['"]?)([^'")]+)\3\))?/gi,
        )) {
          const rawUrl = match[2];
          const format = match[4] ?? null;
          const bundleUrl = toBarFontBundleUrl(rawUrl);
          if (!bundleUrl) continue;
          parent.deleteRule(index);
          const cacheKey = `${family}|${bundleUrl}`;
          if (loadedBarFonts.has(cacheKey)) break;
          loadedBarFonts.add(cacheKey);
          void readBundledAsset(bundleUrl).then((dataUri) => {
            if (dataUri) {
              registerOfflineFontFace(family, dataUri, format);
            }
          });
          break;
        }
      } else if (typeof CSSGroupingRule !== "undefined" && rule instanceof CSSGroupingRule) {
        collect(rule);
      }
    }
  };

  for (const sheet of Array.from(document.styleSheets)) {
    try {
      collect(sheet);
    } catch {
      // Ignore cross-origin stylesheets that disallow cssRules inspection.
    }
  }
}

function installOfflineBarFontShim(): void {
  if (typeof window === "undefined" || !isOfflineNativeWebView()) return;
  scanOfflineBarFonts();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanOfflineBarFonts, { once: true });
  }
}

const DATA_PACKAGE_PATH = "/api/account/data-package";
const DEFAULT_BLOB_IMAGE_FILENAME = "eidolon-stats.png";

function extractDataPackageDownloadPath(rawHref: string | null | undefined): string | null {
  if (!rawHref || !isOfflineNativeWebView()) return null;
  try {
    const parsed = new URL(rawHref, OFFLINE_ORIGIN);
    if (parsed.origin !== OFFLINE_ORIGIN) return null;
    if (parsed.pathname !== DATA_PACKAGE_PATH) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function extractBlobDownloadUrl(
  anchor: HTMLAnchorElement,
  rawHref: string | null | undefined,
): string | null {
  if (!rawHref || !rawHref.startsWith("blob:")) return null;
  if (!anchor.hasAttribute("download") && !anchor.download) return null;
  return rawHref;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read blob"));
    reader.readAsDataURL(blob);
  });
}

async function shareBlobDownload(blobUrl: string, filename: string): Promise<void> {
  try {
    const res = await fetch(blobUrl);
    if (!res.ok) return;
    const blob = await res.blob();
    const base64 = await blobToBase64(blob);
    if (!base64) return;
    shareNativeImage(filename || DEFAULT_BLOB_IMAGE_FILENAME, base64);
  } catch {
    // Ignore errors when blob URL is revoked or unreadable.
  }
}

function installOfflineDownloadShim(): void {
  if (typeof window === "undefined" || !isNativeWebView()) return;

  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function patchedAnchorClick(this: HTMLAnchorElement): void {
    const rawHref = this.getAttribute("href") ?? this.href;
    const blobUrl = extractBlobDownloadUrl(this, rawHref);
    if (blobUrl) {
      const filename = this.download?.trim() || DEFAULT_BLOB_IMAGE_FILENAME;
      void shareBlobDownload(blobUrl, filename);
      return;
    }
    const path = extractDataPackageDownloadPath(rawHref);
    if (path) {
      const filename = this.download?.trim() || undefined;
      void saveNativeDownload(path, filename);
      return;
    }
    originalClick.call(this);
  };

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a");
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const rawHref = anchor.getAttribute("href") ?? anchor.href;
      const blobUrl = extractBlobDownloadUrl(anchor, rawHref);
      if (blobUrl) {
        event.preventDefault();
        event.stopPropagation();
        const filename = anchor.download?.trim() || DEFAULT_BLOB_IMAGE_FILENAME;
        void shareBlobDownload(blobUrl, filename);
        return;
      }
      const path = extractDataPackageDownloadPath(rawHref);
      if (!path) return;
      event.preventDefault();
      event.stopPropagation();
      const filename = anchor.download?.trim() || undefined;
      void saveNativeDownload(path, filename);
    },
    true,
  );
}

function installLocalPackXhrShim(): void {
  if (typeof window === "undefined" || !isNativeWebView() || typeof XMLHttpRequest === "undefined") {
    return;
  }

  const xhrPaths = new WeakMap<XMLHttpRequest, string>();
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async: boolean = true,
    username?: string | null,
    password?: string | null,
  ): void {
    const rawUrl = typeof url === "string" ? url : url.toString();
    const packPath = method.toUpperCase() === "GET" ? toLocalPackFilePath(rawUrl) : null;
    if (packPath) {
      xhrPaths.set(this, packPath);
      return;
    }
    xhrPaths.delete(this);
    if (username !== undefined || password !== undefined) {
      originalOpen.call(this, method, rawUrl, Boolean(async), username ?? null, password ?? null);
    } else {
      originalOpen.call(this, method, rawUrl, Boolean(async));
    }
  } as typeof XMLHttpRequest.prototype.open;

  XMLHttpRequest.prototype.send = function patchedSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const packPath = xhrPaths.get(this);
    if (!packPath) {
      originalSend.call(this, body);
      return;
    }
    xhrPaths.delete(this);

    const xhr = this;
    const desiredType = xhr.responseType;
    void api(packPath, { method: "GET" })
      .then(async (res) => {
        const payload =
          desiredType === "arraybuffer"
            ? await res.arrayBuffer()
            : desiredType === "blob"
              ? await res.blob()
              : await res.text();
        Object.defineProperty(xhr, "status", { configurable: true, value: res.status });
        Object.defineProperty(xhr, "statusText", { configurable: true, value: res.statusText });
        Object.defineProperty(xhr, "readyState", { configurable: true, value: 4 });
        Object.defineProperty(xhr, "response", { configurable: true, value: payload });
        if (typeof payload === "string") {
          Object.defineProperty(xhr, "responseText", { configurable: true, value: payload });
        }
        xhr.dispatchEvent(new Event("readystatechange"));
        xhr.dispatchEvent(new ProgressEvent("load"));
        xhr.dispatchEvent(new ProgressEvent("loadend"));
      })
      .catch(() => {
        Object.defineProperty(xhr, "status", { configurable: true, value: 0 });
        Object.defineProperty(xhr, "readyState", { configurable: true, value: 4 });
        xhr.dispatchEvent(new Event("readystatechange"));
        xhr.dispatchEvent(new ProgressEvent("error"));
        xhr.dispatchEvent(new ProgressEvent("loadend"));
      });
  };
}

export function installWebViewCompatShims(): void {
  if (installed) return;
  installed = true;
  installAudioShims();
  installBundleImageResolver();
  installLocalPackXhrShim();
  installOfflineBarFontShim();
  installOfflineDownloadShim();
}
