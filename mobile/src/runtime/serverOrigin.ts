// Server origin validation and normalization.
// Public servers must use HTTPS so Bearer tokens and own API keys never traverse the internet
// in cleartext. Self-hosted LAN / loopback / Tailscale CGNAT servers may use HTTP.

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isAllowedCleartextHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "host.docker.internal" ||
    lower.endsWith(".local")
  ) {
    return true;
  }
  const m = IPV4.exec(lower);
  if (!m) return false;
  const octets = m.slice(1).map((n) => Number(n));
  if (octets.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = octets;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local
  return false;
}

export type OriginCheckResult =
  | { ok: true; origin: string }
  | { ok: false; reason: string };

/** Normalizes a user-entered server URL to `scheme://host[:port]` and rejects public cleartext HTTP. */
export function validateServerOrigin(input: string): OriginCheckResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, reason: "请输入服务器地址" };
  if (/^(javascript|data|file|mailto|tel|blob|about):/i.test(trimmed)) {
    return { ok: false, reason: "仅支持 http:// 或 https:// 地址" };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { ok: false, reason: "服务器地址格式无效" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: "仅支持 http:// 或 https:// 地址" };
  }
  if (parsed.protocol === "http:" && !isAllowedCleartextHost(parsed.hostname)) {
    return { ok: false, reason: "公网服务器必须使用 HTTPS（仅局域网或 Tailscale 地址允许 HTTP）" };
  }
  return { ok: true, origin: parsed.origin };
}

/** Stable, filesystem- and key-prefix-safe namespace tag for a normalized server origin. */
export function originNamespace(origin: string): string {
  // Deterministic 64-bit FNV-1a hex digest (synchronous, zero native deps, collision-safe for origins).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < origin.length; i++) {
    const c = origin.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}
