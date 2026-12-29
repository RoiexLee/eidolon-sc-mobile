import { describe, expect, it } from "vitest";

import {
  isAllowedCleartextHost,
  originNamespace,
  validateServerOrigin,
} from "@mobile/runtime/serverOrigin";

describe("isAllowedCleartextHost", () => {
  it("allows loopback and mDNS .local hosts", () => {
    expect(isAllowedCleartextHost("localhost")).toBe(true);
    expect(isAllowedCleartextHost("LOCALHOST")).toBe(true);
    expect(isAllowedCleartextHost("127.0.0.1")).toBe(true);
    expect(isAllowedCleartextHost("::1")).toBe(true);
    expect(isAllowedCleartextHost("[::1]")).toBe(true);
    expect(isAllowedCleartextHost("eidolon-mac.local")).toBe(true);
  });

  it("allows RFC1918 LAN, link-local, and Tailscale CGNAT ranges", () => {
    // 10.0.0.0/8
    expect(isAllowedCleartextHost("10.0.0.1")).toBe(true);
    expect(isAllowedCleartextHost("10.255.255.254")).toBe(true);
    // 172.16.0.0/12
    expect(isAllowedCleartextHost("172.16.0.1")).toBe(true);
    expect(isAllowedCleartextHost("172.31.255.254")).toBe(true);
    // 192.168.0.0/16
    expect(isAllowedCleartextHost("192.168.0.1")).toBe(true);
    expect(isAllowedCleartextHost("192.168.1.123")).toBe(true);
    // Tailscale / CGNAT 100.64.0.0/10
    expect(isAllowedCleartextHost("100.64.0.1")).toBe(true);
    expect(isAllowedCleartextHost("100.100.100.100")).toBe(true);
    expect(isAllowedCleartextHost("100.127.255.254")).toBe(true);
    // Link-local 169.254.0.0/16
    expect(isAllowedCleartextHost("169.254.1.1")).toBe(true);
  });

  it("rejects public domains and public IPv4 boundary addresses", () => {
    expect(isAllowedCleartextHost("example.com")).toBe(false);
    expect(isAllowedCleartextHost("eidolon.app")).toBe(false);
    expect(isAllowedCleartextHost("1.1.1.1")).toBe(false);
    expect(isAllowedCleartextHost("8.8.8.8")).toBe(false);
    // Boundaries just outside RFC1918 / CGNAT
    expect(isAllowedCleartextHost("172.15.255.255")).toBe(false);
    expect(isAllowedCleartextHost("172.32.0.1")).toBe(false);
    expect(isAllowedCleartextHost("192.167.1.1")).toBe(false);
    expect(isAllowedCleartextHost("192.169.1.1")).toBe(false);
    expect(isAllowedCleartextHost("100.63.255.255")).toBe(false);
    expect(isAllowedCleartextHost("100.128.0.1")).toBe(false);
    // Invalid octets
    expect(isAllowedCleartextHost("192.168.1.256")).toBe(false);
  });
});

describe("validateServerOrigin", () => {
  it("rejects public cleartext HTTP URLs", () => {
    const domain = validateServerOrigin("http://eidolon.example.com");
    expect(domain.ok).toBe(false);
    if (!domain.ok) expect(domain.reason).toContain("HTTPS");

    const publicIp = validateServerOrigin("http://8.8.8.8:8000");
    expect(publicIp.ok).toBe(false);

    const outsideTailscale = validateServerOrigin("http://100.128.0.1:8000");
    expect(outsideTailscale.ok).toBe(false);
  });

  it("allows HTTP for localhost, RFC1918 LAN, .local, and Tailscale", () => {
    expect(validateServerOrigin("http://localhost:8000")).toEqual({
      ok: true,
      origin: "http://localhost:8000",
    });
    expect(validateServerOrigin("http://127.0.0.1:8000/api/auth/providers")).toEqual({
      ok: true,
      origin: "http://127.0.0.1:8000",
    });
    expect(validateServerOrigin("http://192.168.1.50:8000/")).toEqual({
      ok: true,
      origin: "http://192.168.1.50:8000",
    });
    expect(validateServerOrigin("http://10.0.2.2:8000")).toEqual({
      ok: true,
      origin: "http://10.0.2.2:8000",
    });
    expect(validateServerOrigin("http://172.20.10.2:8000")).toEqual({
      ok: true,
      origin: "http://172.20.10.2:8000",
    });
    expect(validateServerOrigin("http://100.88.12.34:8000")).toEqual({
      ok: true,
      origin: "http://100.88.12.34:8000",
    });
    expect(validateServerOrigin("http://studio.local:8000")).toEqual({
      ok: true,
      origin: "http://studio.local:8000",
    });
  });

  it("normalizes HTTPS URLs, defaults bare hosts to HTTPS, and strips paths/queries", () => {
    expect(validateServerOrigin("  eidolon.example.com/conversations?tab=1  ")).toEqual({
      ok: true,
      origin: "https://eidolon.example.com",
    });
    expect(validateServerOrigin("HTTPS://EIDOLON.EXAMPLE.COM:8443/api/")).toEqual({
      ok: true,
      origin: "https://eidolon.example.com:8443",
    });
    expect(validateServerOrigin("https://eidolon.example.com:443/")).toEqual({
      ok: true,
      origin: "https://eidolon.example.com",
    });
  });

  it("rejects empty, malformed, and non-http(s) scheme inputs", () => {
    expect(validateServerOrigin("")).toMatchObject({ ok: false });
    expect(validateServerOrigin("   ")).toMatchObject({ ok: false });
    expect(validateServerOrigin("https://")).toMatchObject({ ok: false });
    expect(validateServerOrigin("http://[::1")).toMatchObject({ ok: false });
    expect(validateServerOrigin("http://exa mple.com")).toMatchObject({ ok: false });
    expect(validateServerOrigin("ftp://example.com")).toMatchObject({ ok: false });
    expect(validateServerOrigin("javascript:alert(1)")).toMatchObject({ ok: false });
  });
});

describe("originNamespace", () => {
  it("produces deterministic 16-char lowercase hex digests distinct across origins", () => {
    const a1 = originNamespace("https://a.example.com");
    const a2 = originNamespace("https://a.example.com");
    const b = originNamespace("https://b.example.com");
    const aPort = originNamespace("https://a.example.com:8443");
    const aHttp = originNamespace("http://localhost:8000");

    expect(a1).toBe(a2);
    expect(a1).toMatch(/^[0-9a-f]{16}$/);
    expect(b).toMatch(/^[0-9a-f]{16}$/);
    expect(new Set([a1, b, aPort, aHttp]).size).toBe(4);
  });
});
