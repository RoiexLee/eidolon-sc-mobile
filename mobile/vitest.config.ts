import path from "node:path";
import { defineConfig } from "vitest/config";

const repoRoot = path.resolve(__dirname, "..");

export default defineConfig({
  resolve: {
    alias: {
      "@mobile": path.resolve(__dirname, "src"),
      "@/lib/apiTransport": path.resolve(__dirname, "src/adapters/apiTransport.native.ts"),
      "@/lib/call": path.resolve(__dirname, "src/adapters/call.native.ts"),
      "@/lib/readAloud": path.resolve(__dirname, "src/adapters/readAloud.native.ts"),
      "lodash/cloneDeep": path.resolve(__dirname, "node_modules/lodash/cloneDeep.js"),
      "@": path.resolve(repoRoot, "frontend/src"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    server: {
      deps: {
        inline: ["@pipecat-ai/react-native-small-webrtc-transport"],
      },
    },
  },
});
