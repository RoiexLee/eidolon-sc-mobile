// Mobile-only backend endpoints and runtime lifecycle helpers:
// - Server probing (`GET /api/auth/providers` + `mobile_auth` check)
// - Mobile dev login (`POST /api/auth/dev-login?client=mobile`)
// - PKCE S256 system-browser OAuth (`GET /api/auth/{provider}/start?client=mobile` -> `POST /api/auth/exchange`)
// - Authenticated private media caching via Expo FileSystem (`File` / `Directory` / `Paths`)
// - Full runtime reload / state reset on server switch or sign-out

import * as Crypto from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { fetch as expoFetch } from "expo/fetch";
import * as Updates from "expo-updates";
import * as WebBrowser from "expo-web-browser";
import { DevSettings } from "react-native";

import { api, json, type SignInOptions } from "@/lib/api";
import type { Provider } from "@/lib/signIn";
import { detectTimezone } from "@/lib/timezone";
import { originNamespace, validateServerOrigin } from "@mobile/runtime/serverOrigin";
import { getActiveServerOrigin } from "@mobile/runtime/storage";

/** Custom scheme redirect URI accepted by backend `mobile_auth.MOBILE_CALLBACK_URL`. */
export const MOBILE_AUTH_CALLBACK_URL = "eidolon-sc://auth/callback";

export type ServerProbeResult = SignInOptions & {
  origin: string;
  mobile_auth: boolean;
};

export type MobileOAuthOptions = {
  invite?: string;
  ephemeral?: boolean;
};

export type MobileOAuthResult =
  | { ok: true; token: string }
  | { ok: false; cancelled: boolean; error: string | null };

type ContextResetHandler = () => void | Promise<void>;

let contextResetHandler: ContextResetHandler | null = null;

/** Registers a fallback state-reset handler used when `expo-updates` reload is unavailable (e.g. dev builds). */
export function registerContextResetHandler(handler: ContextResetHandler | null): () => void {
  contextResetHandler = handler;
  return () => {
    if (contextResetHandler === handler) contextResetHandler = null;
  };
}

function assertValidOrigin(input: string): string {
  const checked = validateServerOrigin(input);
  if (!checked.ok) {
    throw new Error(checked.reason);
  }
  return checked.origin;
}

/** Performs an unauthenticated mobile fetch against an explicit server origin (never leaks another server's Bearer token). */
async function anonymousFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-timezone", detectTimezone());
  const requestInit: RequestInit = {
    ...init,
    headers,
    credentials: "omit",
    cache: "no-store",
  };
  return (await expoFetch(
    url,
    requestInit as Parameters<typeof expoFetch>[1],
  )) as unknown as Response;
}

/** Probes a candidate server origin and reports supported sign-in methods and `mobile_auth` support. */
export async function probeServer(origin: string): Promise<ServerProbeResult> {
  const normalized = assertValidOrigin(origin);
  const res = await anonymousFetch(`${normalized}/api/auth/providers`, { method: "GET" });
  const data = await json<SignInOptions>(res);
  return {
    origin: normalized,
    providers: Array.isArray(data.providers) ? data.providers : [],
    dev_login: Boolean(data.dev_login),
    contact: data.contact ?? null,
    mobile_auth: data.mobile_auth === true,
  };
}

/** Signs in with a development name against `POST /api/auth/dev-login?client=mobile` and returns the Bearer token. */
export async function devLoginMobile(origin: string, name: string): Promise<string> {
  const normalized = assertValidOrigin(origin);
  const res = await anonymousFetch(`${normalized}/api/auth/dev-login?client=mobile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const data = await json<{ token: string }>(res);
  if (typeof data.token !== "string" || data.token.length === 0) {
    throw new Error("服务器未返回有效的登录令牌");
  }
  return data.token;
}

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Pure-JS RFC 4648 base64url encoder without padding (safe in Hermes without browser `btoa`). */
function bytesToBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;

    out += BASE64URL_ALPHABET[b0 >> 2];
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (hasB1) out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (hasB2) out += BASE64URL_ALPHABET[b2 & 0x3f];
  }
  return out;
}

function base64ToBase64Url(base64: string): string {
  return base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function generatePkceS256(): Promise<{ codeVerifier: string; codeChallenge: string }> {
  // 32 random bytes -> 43 base64url chars, matching backend `_PKCE_VERIFIER` (`[A-Za-z0-9._~-]{43,128}`).
  const randomBytes = Crypto.getRandomBytes(32);
  const codeVerifier = bytesToBase64Url(randomBytes);
  const digestBase64 = await Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    codeVerifier,
    { encoding: Crypto.CryptoEncoding.BASE64 },
  );
  return {
    codeVerifier,
    codeChallenge: base64ToBase64Url(digestBase64),
  };
}

/**
 * Runs PKCE S256 mobile OAuth in the system browser (`ASWebAuthenticationSession` / Chrome Custom Tabs),
 * captures `eidolon-sc://auth/callback?code=...`, and exchanges the one-time code for a Bearer token.
 */
export async function startMobileOAuth(
  origin: string,
  provider: Provider,
  opts?: MobileOAuthOptions,
): Promise<MobileOAuthResult> {
  const normalized = assertValidOrigin(origin);
  const { codeVerifier, codeChallenge } = await generatePkceS256();

  const params = new URLSearchParams({
    client: "mobile",
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  if (opts?.invite) {
    params.set("invite", opts.invite);
  }

  const startUrl = `${normalized}/api/auth/${provider}/start?${params.toString()}`;
  const authResult = await WebBrowser.openAuthSessionAsync(startUrl, MOBILE_AUTH_CALLBACK_URL, {
    preferEphemeralSession: opts?.ephemeral ?? false,
  });

  if (authResult.type !== "success") {
    return { ok: false, cancelled: true, error: null };
  }

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(authResult.url);
  } catch {
    return { ok: false, cancelled: false, error: "state" };
  }

  const callbackError = callbackUrl.searchParams.get("error");
  if (callbackError) {
    return {
      ok: false,
      cancelled: callbackError === "cancelled",
      error: callbackError,
    };
  }

  const code = callbackUrl.searchParams.get("code");
  if (!code) {
    return { ok: false, cancelled: false, error: "state" };
  }

  const exchangeRes = await anonymousFetch(`${normalized}/api/auth/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: codeVerifier }),
  });
  const data = await json<{ token: string }>(exchangeRes);
  if (typeof data.token !== "string" || data.token.length === 0) {
    throw new Error("服务器未返回有效的登录令牌");
  }
  return { ok: true, token: data.token };
}

function sanitizePathSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, "_");
  return cleaned.length > 0 && cleaned !== "." && cleaned !== ".." ? cleaned : "_";
}

function privateCacheRoot(): Directory {
  return new Directory(Paths.cache, "private");
}

/**
 * Downloads an authenticated private media asset (e.g. photo, moment image, letter audio)
 * via Bearer auth into `<cache>/private/<originHash>/<userId>/<hash>` and returns its `file://` URI.
 */
export async function downloadPrivateMedia(relativePath: string, userId: string): Promise<string> {
  const origin = getActiveServerOrigin();
  if (!origin) {
    throw new Error("未配置服务器地址，无法下载媒体资源");
  }

  const normalizedPath = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
  const originHash = originNamespace(origin);
  const userDir = new Directory(privateCacheRoot(), originHash, sanitizePathSegment(userId));
  const fileHash = await Crypto.digestStringAsync(
    Crypto.CryptoDigestAlgorithm.SHA256,
    normalizedPath,
    { encoding: Crypto.CryptoEncoding.HEX },
  );
  const targetFile = new File(userDir, fileHash);

  if (targetFile.exists && (targetFile.size ?? 0) > 0) {
    return targetFile.uri;
  }

  const res = await api(normalizedPath, { method: "GET" });
  if (!res.ok) {
    await json(res);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());

  if (!userDir.exists) {
    userDir.create({ intermediates: true, idempotent: true });
  }

  try {
    targetFile.create({ intermediates: true, overwrite: true });
    targetFile.write(bytes);
  } catch (err) {
    try {
      if (targetFile.exists) targetFile.delete();
    } catch {
      // Ignore cleanup failures after write error.
    }
    throw err;
  }

  return targetFile.uri;
}

/** Clears cached private media for a specific user (under the active server) or for all servers/users. */
export async function clearPrivateMediaCache(userId?: string): Promise<void> {
  const root = privateCacheRoot();
  if (!root.exists) return;

  if (!userId) {
    try {
      root.delete();
    } catch {
      // Already removed or inaccessible.
    }
    return;
  }

  const safeUser = sanitizePathSegment(userId);
  const activeOrigin = getActiveServerOrigin();
  if (activeOrigin) {
    const dir = new Directory(root, originNamespace(activeOrigin), safeUser);
    if (dir.exists) {
      try {
        dir.delete();
      } catch {
        // Ignore cleanup failures.
      }
    }
    return;
  }

  // Fallback when no active origin is set: remove matching user cache folders across origins.
  for (const entry of root.list()) {
    if (entry instanceof Directory) {
      const candidate = new Directory(entry, safeUser);
      if (candidate.exists) {
        try {
          candidate.delete();
        } catch {
          // Ignore cleanup failures.
        }
      }
    }
  }
}

/**
 * Resets the entire JS runtime or registered app state on server switch / sign-out so
 * module-level caches in shared upstream `../frontend/src/lib/*` modules cannot leak across servers.
 */
export async function reloadAppForContextSwitch(): Promise<void> {
  if (Updates.isEnabled) {
    try {
      await Updates.reloadAsync();
      return;
    } catch {
      // Fall through to registered JS reset handler or DevSettings reload.
    }
  }

  if (contextResetHandler) {
    await contextResetHandler();
    return;
  }

  if (typeof DevSettings?.reload === "function") {
    DevSettings.reload();
  }
}
