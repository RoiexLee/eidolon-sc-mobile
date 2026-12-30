// Runtime browser/WebView compatibility shims installed before React mounts:
// 1. iOS WKWebView lacks Ogg Vorbis support: automatically redirect `/sounds/connect.ogg` -> `/sounds/connect.mp3`.
// 2. Native WebView `bundle://` resolver: lazily resolves `bundle://...` images via `asset.read`.
// 3. Offline embedded WebView (`isNativeWebView()` && `location.origin === "https://eidolon.local"`):
//    intercepts `/gifts/...`, `/reset-card/...`, and `/sounds/...` (with `.ogg` -> `.mp3`),
//    mapping them to `bundle://...` and resolving base64 `data:` URIs via `asset.read` (cached
//    in memory by `transportClient`). Desktop HTTP preview (`http://localhost:*` / LAN Vite)
//    is untouched and continues serving static paths over HTTP.

import {
  isNativeWebView,
  readBundledAsset,
  saveNativeDownload,
} from "../bridge/transportClient";

const OFFLINE_ORIGIN = "https://eidolon.local";

let installed = false;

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

  const relative = stripOfflineOrigin(raw);
  if (relative.startsWith("/gifts/") || relative.startsWith("/reset-card/")) {
    return `bundle://${relative.slice(1)}`;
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
  const needsOggFallback = offline || !supportsOggVorbis();
  if (!needsOggFallback) return;

  const srcDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "src");
  const originalSrcSet = srcDescriptor?.set;
  const originalPlay = HTMLMediaElement.prototype.play;
  const originalPause = HTMLMediaElement.prototype.pause;

  const assignOfflineAudio = (el: HTMLMediaElement, bundleUrl: string): void => {
    const state: PendingAudioState = {
      requested: bundleUrl,
      playRequested: false,
      waiters: [],
    };
    pendingMedia.set(el, state);

    void readBundledAsset(bundleUrl).then((dataUri) => {
      const current = pendingMedia.get(el);
      if (current !== state) return;
      pendingMedia.delete(el);

      if (!dataUri) {
        for (const w of state.waiters) w.reject(new Error(`Unable to load offline audio: ${bundleUrl}`));
        return;
      }

      if (originalSrcSet) {
        originalSrcSet.call(el, dataUri);
      } else {
        el.setAttribute("src", dataUri);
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
          pendingMedia.delete(this);
          originalSrcSet.call(this, rewriteConnectOgg(value));
          return;
        }
        pendingMedia.delete(this);
        originalSrcSet.call(this, value);
      },
    });
  }

  if (offline) {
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

  const applyBundledImgSrc = (img: HTMLImageElement, bundleUrl: string): void => {
    if (img.dataset.eidolonBundleSrc === bundleUrl) return;
    img.dataset.eidolonBundleSrc = bundleUrl;
    void readBundledAsset(bundleUrl).then((dataUri) => {
      if (dataUri && img.dataset.eidolonBundleSrc === bundleUrl) {
        if (originalSrcSet) {
          originalSrcSet.call(img, dataUri);
        } else {
          originalSetAttribute.call(img, "src", dataUri);
        }
      }
    });
  };

  if (imgSrcDescriptor?.set && imgSrcDescriptor.configurable && originalSrcSet) {
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      ...imgSrcDescriptor,
      set(this: HTMLImageElement, value: string) {
        if (typeof value === "string") {
          const bundleUrl = toImageBundleUrl(value);
          if (bundleUrl) {
            applyBundledImgSrc(this, bundleUrl);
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
      const bundleUrl = toImageBundleUrl(value);
      if (bundleUrl) {
        applyBundledImgSrc(this, bundleUrl);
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
    const bundleUrl = toImageBundleUrl(rawUrl);
    if (!bundleUrl) return;
    void readBundledAsset(bundleUrl).then((dataUri) => {
      if (dataUri && el.style.backgroundImage.includes(rawUrl)) {
        el.style.backgroundImage = el.style.backgroundImage.replace(rawUrl, dataUri);
      }
    });
  };

  const processElement = (el: Element): void => {
    if (el instanceof HTMLImageElement) {
      const attr = el.getAttribute("src");
      if (attr) {
        const bundleUrl = toImageBundleUrl(attr);
        if (bundleUrl) {
          el.removeAttribute("src");
          applyBundledImgSrc(el, bundleUrl);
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

const DATA_PACKAGE_PATH = "/api/account/data-package";

function extractDataPackageDownloadPath(rawHref: string | null | undefined): string | null {
  if (!rawHref) return null;
  try {
    const parsed = new URL(rawHref, OFFLINE_ORIGIN);
    if (parsed.origin !== OFFLINE_ORIGIN) return null;
    if (parsed.pathname !== DATA_PACKAGE_PATH) return null;
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

function installOfflineDownloadShim(): void {
  if (typeof window === "undefined" || !isOfflineNativeWebView()) return;

  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function patchedAnchorClick(this: HTMLAnchorElement): void {
    const rawHref = this.getAttribute("href") ?? this.href;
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

export function installWebViewCompatShims(): void {
  if (installed) return;
  installed = true;
  installAudioShims();
  installBundleImageResolver();
  installOfflineDownloadShim();
}
