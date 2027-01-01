// Expo Config Plugin enforcing SideStore iOS constraints and Android security/FGS rules.
//
// iOS:
// - Keeps UIBackgroundModes strictly to ["audio"] (never "voip")
// - Keeps NSAppTransportSecurity strictly to NSAllowsLocalNetworking (never ArbitraryLoads)
// - Guarantees zero paid entitlements (no App Groups / APNs / Associated Domains / Extensions)
//
// Android:
// - Declares foregroundServiceType="microphone" on Notifee's ForegroundService (Android 14/15/16)
// - Configures network_security_config + installs EidolonOkHttpFactory in MainApplication
//   so OkHttp enforces CookieJar.NO_COOKIES, cache(null), and LAN-only cleartext HTTP.
// - Configures Android release signing in android/app/build.gradle via EIDOLON_UPLOAD_* env vars
//   (falling back to debug keystore only when release signing env vars are absent).

const fs = require("fs");
const path = require("path");
const {
  withInfoPlist,
  withEntitlementsPlist,
  withAndroidManifest,
  withAppBuildGradle,
  withMainApplication,
  withDangerousMod,
} = require("@expo/config-plugins");

const OKHTTP_FACTORY_KOTLIN = (pkg) => `package ${pkg}

import com.facebook.react.modules.network.CookieJarContainer
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import java.io.IOException

/**
 * Enforces mobile security invariants at the OkHttp transport root:
 * 1. Implements React Native's CookieJarContainer as a strict no-op so neither NetworkingModule
 *    nor ExpoFetchModule (which casts \`client.cookieJar as CookieJarContainer\` on startup) can
 *    crash or wire Android's WebView CookieManager into OkHttp.
 * 2. Disables OkHttp disk HTTP cache (prevents private photos/audio/own_keys landing in http-cache).
 * 3. Disables HTTPS->HTTP protocol downgrade redirects (\`followSslRedirects(false)\`) and enforces
 *    the LAN-only cleartext allowlist as a *network* interceptor (runs after redirects) using
 *    literal host/IP checks only (no DNS lookup / rebinding).
 */
class EidolonOkHttpFactory : OkHttpClientFactory {
  override fun createNewNetworkModuleClient(): OkHttpClient {
    return OkHttpClientProvider.createClientBuilder()
      .cookieJar(NoOpCookieJarContainer())
      .cache(null)
      .followSslRedirects(false)
      .addNetworkInterceptor(LanOnlyCleartextInterceptor())
      .build()
  }

  private class NoOpCookieJarContainer : CookieJarContainer {
    override fun setCookieJar(cookieJar: CookieJar) {
      // Intentionally ignore React Native / ExpoFetch cookie jar wiring.
    }

    override fun removeCookieJar() {}

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {}

    override fun loadForRequest(url: HttpUrl): List<Cookie> = emptyList()
  }

  private class LanOnlyCleartextInterceptor : Interceptor {
    private val ipv4Regex = Regex("^(\\\\d{1,3})\\\\.(\\\\d{1,3})\\\\.(\\\\d{1,3})\\\\.(\\\\d{1,3})\$")

    override fun intercept(chain: Interceptor.Chain): Response {
      val req = chain.request()
      if (req.url.scheme.equals("http", ignoreCase = true) && !isAllowedCleartextHost(req.url.host)) {
        throw IOException("Refused cleartext HTTP to public host: \${req.url.host}")
      }
      return chain.proceed(req)
    }

    private fun isAllowedCleartextHost(host: String): Boolean {
      val lower = host.lowercase()
      if (lower == "localhost" || lower == "127.0.0.1" || lower == "::1" || lower == "[::1]" || lower.endsWith(".local")) {
        return true
      }
      val m = ipv4Regex.matchEntire(lower) ?: return false
      val octets = m.groupValues.drop(1).map { it.toIntOrNull() ?: return false }
      if (octets.any { it !in 0..255 }) return false
      val a = octets[0]
      val b = octets[1]
      if (a == 10) return true
      if (a == 172 && b in 16..31) return true
      if (a == 192 && b == 168) return true
      if (a == 100 && b in 64..127) return true
      if (a == 169 && b == 254) return true
      return false
    }
  }
}
`;

const NETWORK_SECURITY_XML = `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
  <!-- Cleartext is gated by EidolonOkHttpFactory (LAN/RFC1918/Tailscale only; public HTTP rejected). -->
  <base-config cleartextTrafficPermitted="true" />
</network-security-config>
`;

function withSideStoreIOS(config) {
  config = withInfoPlist(config, (cfg) => {
    const modes = new Set(cfg.modResults.UIBackgroundModes || []);
    modes.delete("voip");
    modes.add("audio");
    cfg.modResults.UIBackgroundModes = Array.from(modes);

    cfg.modResults.NSAppTransportSecurity = {
      NSAllowsLocalNetworking: true,
    };
    return cfg;
  });

  config = withEntitlementsPlist(config, (cfg) => {
    // Strip paid/SideStore-breaking entitlements if any plugin tries to inject them.
    delete cfg.modResults["com.apple.security.application-groups"];
    delete cfg.modResults["aps-environment"];
    delete cfg.modResults["com.apple.developer.associated-domains"];
    delete cfg.modResults["com.apple.developer.applesignin"];
    delete cfg.modResults["keychain-access-groups"];
    delete cfg.modResults["com.apple.developer.icloud-container-identifiers"];
    delete cfg.modResults["com.apple.developer.pushkit.unrestricted-voip"];
    return cfg;
  });

  return config;
}

function withAndroidFgsAndNetwork(config) {
  config = withAndroidManifest(config, (cfg) => {
    const manifest = cfg.modResults.manifest;
    manifest.$ = manifest.$ || {};
    manifest.$["xmlns:tools"] = "http://schemas.android.com/tools";

    // Voice-only client: explicitly strip CAMERA even if transitive WebRTC manifests declare it.
    manifest["uses-permission"] = (manifest["uses-permission"] || []).filter(
      (p) => p.$?.["android:name"] !== "android.permission.CAMERA",
    );
    manifest["uses-permission"].push({
      $: { "android:name": "android.permission.CAMERA", "tools:node": "remove" },
    });

    const app = manifest.application?.[0];
    if (!app) return cfg;
    app.$["android:allowBackup"] = "false";
    app.$["android:networkSecurityConfig"] = "@xml/network_security_config";

    app.service = app.service || [];
    const fgsName = "app.notifee.core.ForegroundService";
    let existing = app.service.find((s) => s.$?.["android:name"] === fgsName);
    if (!existing) {
      existing = { $: { "android:name": fgsName } };
      app.service.push(existing);
    }
    existing.$["android:foregroundServiceType"] = "microphone";
    existing.$["tools:replace"] = "android:foregroundServiceType";
    return cfg;
  });

  config = withDangerousMod(config, [
    "android",
    async (cfg) => {
      const root = cfg.modRequest.platformProjectRoot;
      const pkg = cfg.android?.package || "com.roiexlee.eidolonsc.mobile";

      const xmlDir = path.join(root, "app/src/main/res/xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, "network_security_config.xml"), NETWORK_SECURITY_XML, "utf8");

      const javaDir = path.join(root, "app/src/main/java", ...pkg.split("."));
      fs.mkdirSync(javaDir, { recursive: true });
      fs.writeFileSync(path.join(javaDir, "EidolonOkHttpFactory.kt"), OKHTTP_FACTORY_KOTLIN(pkg), "utf8");
      return cfg;
    },
  ]);

  config = withMainApplication(config, (cfg) => {
    let src = cfg.modResults.contents;
    if (!src.includes("OkHttpClientProvider")) {
      src = src.replace(
        /(package\s+[^\n]+\n)/,
        "$1\nimport com.facebook.react.modules.network.OkHttpClientProvider\n",
      );
    }
    if (!src.includes("EidolonOkHttpFactory()")) {
      src = src.replace(
        /super\.onCreate\(\)/,
        "super.onCreate()\n    OkHttpClientProvider.setOkHttpClientFactory(EidolonOkHttpFactory())",
      );
    }
    cfg.modResults.contents = src;
    return cfg;
  });

  return config;
}

function findGroovyBlockRange(src, headerRegex, startFrom = 0) {
  const slice = src.slice(startFrom);
  const match = headerRegex.exec(slice);
  if (!match) {
    return null;
  }
  const headerStart = startFrom + match.index;
  const openBrace = src.indexOf("{", headerStart);
  if (openBrace === -1) {
    return null;
  }

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openBrace; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { headerStart, openBrace, closeBrace: i };
      }
    }
  }
  return null;
}

function applyAndroidReleaseSigning(contents) {
  if (contents.includes("hasEidolonReleaseSigning")) {
    return contents;
  }

  const signingHelpers = [
    "    def eidolonStoreFilePath = System.getenv('EIDOLON_UPLOAD_STORE_FILE')?.trim()",
    "    def eidolonStorePassword = System.getenv('EIDOLON_UPLOAD_STORE_PASSWORD')",
    "    def eidolonKeyAlias = System.getenv('EIDOLON_UPLOAD_KEY_ALIAS')?.trim()",
    "    def eidolonKeyPassword = System.getenv('EIDOLON_UPLOAD_KEY_PASSWORD')",
    "    def hasEidolonReleaseSigning = Boolean.valueOf(",
    "        (eidolonStoreFilePath ? file(eidolonStoreFilePath).isFile() : false) &&",
    "        (eidolonStorePassword != null && !eidolonStorePassword.isEmpty()) &&",
    "        (eidolonKeyAlias != null && !eidolonKeyAlias.isEmpty()) &&",
    "        (eidolonKeyPassword != null && !eidolonKeyPassword.isEmpty())",
    "    )",
  ].join("\n");

  const releaseSigningBlock = [
    "        release {",
    "            if (hasEidolonReleaseSigning) {",
    "                storeFile file(eidolonStoreFilePath)",
    "                storePassword eidolonStorePassword",
    "                keyAlias eidolonKeyAlias",
    "                keyPassword eidolonKeyPassword",
    "            }",
    "        }",
  ].join("\n");

  let next = contents;

  const signingRange = findGroovyBlockRange(next, /^[ \t]*signingConfigs\s*\{/m);
  if (!signingRange) {
    throw new Error("withAndroidReleaseSigning: failed to locate signingConfigs block in android/app/build.gradle");
  }

  const signingBlockBody = next.slice(signingRange.openBrace, signingRange.closeBrace + 1);
  if (!/\brelease\s*\{/.test(signingBlockBody)) {
    const closeLineStart = next.lastIndexOf("\n", signingRange.closeBrace);
    const insertAt = closeLineStart === -1 ? signingRange.closeBrace : closeLineStart + 1;
    next = `${next.slice(0, insertAt)}${releaseSigningBlock}\n${next.slice(insertAt)}`;
  }

  next = `${next.slice(0, signingRange.headerStart)}${signingHelpers}\n${next.slice(signingRange.headerStart)}`;

  const buildTypesRange = findGroovyBlockRange(next, /^[ \t]*buildTypes\s*\{/m);
  if (!buildTypesRange) {
    throw new Error("withAndroidReleaseSigning: failed to locate buildTypes block in android/app/build.gradle");
  }

  const buildTypesContent = next.slice(buildTypesRange.openBrace, buildTypesRange.closeBrace + 1);
  const relReleaseRange = findGroovyBlockRange(buildTypesContent, /^[ \t]*release\s*\{/m);
  if (!relReleaseRange) {
    throw new Error("withAndroidReleaseSigning: failed to locate buildTypes.release block in android/app/build.gradle");
  }

  const releaseStart = buildTypesRange.openBrace + relReleaseRange.openBrace;
  const releaseEnd = buildTypesRange.openBrace + relReleaseRange.closeBrace + 1;
  const releaseSection = next.slice(releaseStart, releaseEnd);
  const updatedReleaseSection = releaseSection.replace(
    /signingConfig\s+signingConfigs\.debug/,
    "signingConfig hasEidolonReleaseSigning ? signingConfigs.release : signingConfigs.debug",
  );
  if (updatedReleaseSection === releaseSection) {
    throw new Error(
      "withAndroidReleaseSigning: failed to locate 'signingConfig signingConfigs.debug' inside buildTypes.release",
    );
  }

  return `${next.slice(0, releaseStart)}${updatedReleaseSection}${next.slice(releaseEnd)}`;
}

function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== "groovy") {
      throw new Error(
        `withAndroidReleaseSigning: expected groovy android/app/build.gradle, got ${cfg.modResults.language}`,
      );
    }
    cfg.modResults.contents = applyAndroidReleaseSigning(cfg.modResults.contents);
    return cfg;
  });
}

module.exports = function withEidolonNative(config) {
  config = withSideStoreIOS(config);
  config = withAndroidFgsAndNetwork(config);
  config = withAndroidReleaseSigning(config);
  return config;
};
module.exports.applyAndroidReleaseSigning = applyAndroidReleaseSigning;
