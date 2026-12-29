import path from "node:path";
import { defineConfig } from "vitest/config";

const repoRoot = path.resolve(__dirname, "..");

// Runs pure upstream `frontend/src/lib/*.test.ts` directly inside the mobile environment to
// verify shared domain logic stays green after every upstream merge.
export default defineConfig({
  resolve: {
    alias: {
      "@mobile": path.resolve(__dirname, "src"),
      "@/lib/call": path.resolve(__dirname, "src/adapters/callTypes.ts"),
      "@/lib/readAloud": path.resolve(__dirname, "src/adapters/readAloud.native.ts"),
      "@": path.resolve(repoRoot, "frontend/src"),
    },
  },
  test: {
    environment: "node",
    include: [
      "../frontend/src/lib/imageColor.test.ts",
      "../frontend/src/lib/characterSearch.test.ts",
      "../frontend/src/lib/conversationLog.test.ts",
      "../frontend/src/lib/linePacing.test.ts",
      "../frontend/src/lib/standDirection.test.ts",
      "../frontend/src/lib/standAnimations.test.ts",
      "../frontend/src/lib/standFrames.test.ts",
      "../frontend/src/lib/letter.test.ts",
      "../frontend/src/lib/stats.test.ts",
      "../frontend/src/lib/shareCard.test.ts",
      "../frontend/src/lib/barMixer.test.ts",
      "../frontend/src/lib/barScene.test.ts",
      "../frontend/src/lib/barText.test.ts",
      "../frontend/src/lib/messageLines.test.ts",
      "../frontend/src/lib/cycleGuide.test.ts",
      "../frontend/src/lib/producerProfile.test.ts",
      "../frontend/src/lib/reasoningEffort.test.ts",
      "../frontend/src/lib/llmProviders.test.ts",
      "../frontend/src/i18n/index.test.ts",
      "../frontend/src/i18n/interpolate.test.ts",
    ],
  },
});
