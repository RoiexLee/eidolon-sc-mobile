#!/usr/bin/env node
/**
 * Generates an AltStore / SideStore Source JSON v2 manifest (`sidestore-source.json`)
 * with exact byte size and SHA-256 digest computed from the built unsigned `.ipa`.
 *
 * Usage:
 *   node mobile/scripts/generate-sidestore-source.mjs \
 *     --version 0.1.0 \
 *     --build-number 42 \
 *     --download-url https://github.com/<owner>/<repo>/releases/download/mobile-v0.1.0/EidolonSC-unsigned.ipa \
 *     --ipa dist/EidolonSC-unsigned.ipa \
 *     --min-os 16.0 \
 *     --out dist/sidestore-source.json
 */

import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_BUNDLE_ID = "com.roiexlee.eidolonsc.mobile";
const DEFAULT_MIN_OS = "16.4";
const DEFAULT_OUT = "sidestore-source.json";
const TINT_COLOR = "#1c2a4a";

// Mirrors `ios.infoPlist` privacy usage descriptions in `mobile/app.config.ts`.
// Per AltStore / SideStore Source JSON v2 spec, `appPermissions.privacy` is a
// key-value map of `NS*UsageDescription` keys to human-readable descriptions.
const APP_PERMISSIONS = {
  entitlements: [],
  privacy: {
    NSMicrophoneUsageDescription: "用于与 283 事务所的角色进行实时语音通话。",
    NSPhotoLibraryAddUsageDescription: "用于将角色发来的照片与统计分享图保存到相册。",
    NSLocationWhenInUseUsageDescription: "用于在制作人档案中自动查找你所在的城市，不会保存精确位置。",
    NSLocalNetworkUsageDescription: "用于连接局域网内的自托管 Eidolon-SC 服务器或静态资源源。",
  },
};

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf("=");
    let key;
    let value;
    if (eqIndex !== -1) {
      key = token.slice(2, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      key = token.slice(2);
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Missing value for option --${key}`);
      }
      i += 1;
    }
    args[key] = value;
  }
  return args;
}

function firstDefined(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== "") return obj[k];
  }
  return undefined;
}

async function computeFileDigest(filePath) {
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`IPA path is not a regular file: ${filePath}`);
  }
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return {
    size: stat.size,
    sha256: hash.digest("hex"),
  };
}

async function main() {
  const raw = parseArgs(process.argv.slice(2));

  const version = firstDefined(raw, ["version"]);
  const buildNumber = firstDefined(raw, ["build-number", "buildNumber"]);
  const downloadURL = firstDefined(raw, ["download-url", "downloadURL"]);
  const ipaPath = firstDefined(raw, ["ipa", "ipa-path", "ipaPath"]);
  const minOSVersion = firstDefined(raw, ["min-os", "min-os-version", "minOSVersion"]) ?? DEFAULT_MIN_OS;
  const outPath = firstDefined(raw, ["out", "output"]) ?? DEFAULT_OUT;
  const bundleIdentifier = firstDefined(raw, ["bundle-id", "bundleIdentifier"]) ?? DEFAULT_BUNDLE_ID;
  const repo = firstDefined(raw, ["repo", "repository"]) ?? process.env.GITHUB_REPOSITORY ?? "";
  const releaseNotes =
    firstDefined(raw, ["notes", "localized-description"]) ??
    `Eidolon-SC Mobile ${version} (Build ${buildNumber}) - 适用于 SideStore 安装的未签名 iOS 版本。`;
  const date = firstDefined(raw, ["date"]) ?? new Date().toISOString();

  const missing = [];
  if (!version) missing.push("--version");
  if (!buildNumber) missing.push("--build-number");
  if (!downloadURL) missing.push("--download-url");
  if (!ipaPath) missing.push("--ipa");
  if (missing.length > 0) {
    throw new Error(`Missing required option(s): ${missing.join(", ")}`);
  }

  const resolvedIpa = path.resolve(ipaPath);
  const { size, sha256 } = await computeFileDigest(resolvedIpa);

  const iconURL =
    firstDefined(raw, ["icon-url", "iconURL"]) ??
    (repo ? `https://raw.githubusercontent.com/${repo}/main/mobile/assets/icon.png` : "");
  const website =
    firstDefined(raw, ["website"]) ?? (repo ? `https://github.com/${repo}` : "");

  const source = {
    name: "Eidolon-SC",
    subtitle: "和 283 事务所的偶像说说话",
    description:
      "Eidolon-SC 移动端客户端（非官方粉丝作品）：内置 29 位角色填 API Key 开箱即聊，并支持切换连接自托管服务器进行实时语音通话。",
    ...(iconURL ? { iconURL } : {}),
    ...(website ? { website } : {}),
    tintColor: TINT_COLOR,
    featuredApps: [bundleIdentifier],
    apps: [
      {
        name: "Eidolon-SC",
        bundleIdentifier,
        developerName: "Eidolon-SC",
        subtitle: "和 283 事务所的偶像说说话",
        localizedDescription:
          "开箱即用的 283 事务所角色对话客户端：默认纯本地独立运行（内置 29 位角色，填入大语言模型 API Key 即可聊天，数据仅存本机），亦可在设置中连接自托管 Eidolon-SC 服务器体验完整语音通话。非官方粉丝作品，与版权方无关；角色由 AI 扮演。",
        ...(iconURL ? { iconURL } : {}),
        tintColor: TINT_COLOR,
        category: "social",
        versions: [
          {
            version: String(version),
            buildVersion: String(buildNumber),
            date,
            localizedDescription: releaseNotes,
            downloadURL,
            size,
            sha256,
            minOSVersion: String(minOSVersion),
          },
        ],
        appPermissions: APP_PERMISSIONS,
      },
    ],
    news: [],
  };

  const resolvedOut = path.resolve(outPath);
  mkdirSync(path.dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, `${JSON.stringify(source, null, 2)}\n`, "utf8");

  console.log(
    JSON.stringify({
      out: resolvedOut,
      version: String(version),
      buildVersion: String(buildNumber),
      minOSVersion: String(minOSVersion),
      size,
      sha256,
    }),
  );
}

main().catch((err) => {
  console.error(`[generate-sidestore-source] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
