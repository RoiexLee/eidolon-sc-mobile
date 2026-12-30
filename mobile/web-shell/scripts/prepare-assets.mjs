import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const shellRoot = path.resolve(__dirname, "..");
const frontendPublic = path.resolve(shellRoot, "../../frontend/public");
const targetPublic = path.resolve(shellRoot, "public");

// Keep every upstream public directory except landing/.
const INCLUDED_DIRS = ["bar", "gifts", "reset-card", "sounds", "vendor"];

fs.mkdirSync(targetPublic, { recursive: true });

// Ensure landing/ is never present in web-shell/public.
const strayLanding = path.join(targetPublic, "landing");
if (fs.existsSync(strayLanding)) {
  fs.rmSync(strayLanding, { recursive: true, force: true });
}

for (const dir of INCLUDED_DIRS) {
  const srcDir = path.join(frontendPublic, dir);
  const dstDir = path.join(targetPublic, dir);
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing upstream public directory: ${srcDir}`);
  }
  fs.cpSync(srcDir, dstDir, { recursive: true, force: true });
}

// Provide connect.mp3 for iOS WKWebView & offline fallback:
// Prefer the git-tracked static copy under `mobile/assets/static/sounds/connect.mp3` so CI
// runners without ffmpeg build deterministically; fall back to ffmpeg conversion if missing.
const connectOgg = path.join(frontendPublic, "sounds", "connect.ogg");
const staticConnectMp3 = path.resolve(shellRoot, "../assets/static/sounds/connect.mp3");
const connectMp3 = path.join(targetPublic, "sounds", "connect.mp3");

if (!fs.existsSync(connectOgg)) {
  throw new Error(`Missing upstream sound file: ${connectOgg}`);
}

if (fs.existsSync(staticConnectMp3) && fs.statSync(staticConnectMp3).size > 0) {
  fs.copyFileSync(staticConnectMp3, connectMp3);
  console.log("[prepare-assets] copied static assets/static/sounds/connect.mp3 -> sounds/connect.mp3");
} else {
  const needsConvert =
    !fs.existsSync(connectMp3) ||
    fs.statSync(connectMp3).mtimeMs < fs.statSync(connectOgg).mtimeMs ||
    fs.statSync(connectMp3).size === 0;

  if (needsConvert) {
    const preferredFfmpeg = "D:\\soft\\ffmpeg-9.0-full_build\\bin\\ffmpeg.exe";
    const ffmpegBin = fs.existsSync(preferredFfmpeg) ? preferredFfmpeg : "ffmpeg";
    execFileSync(
      ffmpegBin,
      ["-y", "-loglevel", "error", "-i", connectOgg, "-codec:a", "libmp3lame", "-qscale:a", "3", connectMp3],
      { stdio: "inherit" },
    );
    console.log(`[prepare-assets] converted ${path.basename(connectOgg)} -> sounds/connect.mp3`);
  } else {
    console.log("[prepare-assets] sounds/connect.mp3 up to date");
  }
}

console.log(`[prepare-assets] synced ${INCLUDED_DIRS.join(", ")} -> ${targetPublic}`);
