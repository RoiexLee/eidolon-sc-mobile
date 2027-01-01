import path from "node:path";
import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const frontendRoot = path.resolve(repoRoot, "frontend");
const frontendSrc = path.resolve(frontendRoot, "src");
const frontendNodeModules = path.resolve(frontendRoot, "node_modules");
const mobileRoot = path.resolve(repoRoot, "mobile");
const mobileSrc = path.resolve(mobileRoot, "src");

function devLocalEnginePlugin(): Plugin {
  return {
    name: "eidolon-dev-local-engine",
    apply: "serve",
    configureServer(server) {
      let handlersPromise:
        | Promise<{
            handleBundled: (req: any, res: any, next: () => void) => void;
            handleApi: (req: any, res: any, next: () => void) => Promise<void>;
            handleSttUpgrade: (req: any, socket: any, head: any) => boolean;
            handleTtsUpgrade: (req: any, socket: any, head: any) => boolean;
            close: () => Promise<void>;
          }>
        | null = null;

      const getHandlers = () => {
        handlersPromise ??= server
          .ssrLoadModule("/src/dev/localApiMiddleware.ts")
          .then((mod) =>
            mod.createDevLocalHandlers({
              dbPath: path.resolve(__dirname, ".dev-local.sqlite"),
              bundledDir: path.resolve(mobileRoot, "assets/bundled"),
            }),
          );
        return handlersPromise;
      };

      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "";
        if (url.startsWith("/bundled/")) {
          void getHandlers()
            .then((h) => h.handleBundled(req, res, next))
            .catch((err) => next(err));
          return;
        }
        if (url.startsWith("/api/") || url === "/api") {
          void getHandlers()
            .then((h) => h.handleApi(req, res, next))
            .catch((err) => next(err));
          return;
        }
        next();
      });

      server.httpServer?.on("upgrade", (req, socket, head) => {
        const reqUrl = req.url ?? "";
        let pathname = "";
        try {
          pathname = new URL(reqUrl, "http://127.0.0.1").pathname;
        } catch {
          return;
        }
        if (pathname !== "/__local_stt" && pathname !== "/__local_tts_ws") {
          return;
        }
        void getHandlers()
          .then((h) => {
            if (pathname === "/__local_tts_ws") {
              h.handleTtsUpgrade(req, socket, head);
            } else {
              h.handleSttUpgrade(req, socket, head);
            }
          })
          .catch(() => {
            try {
              socket.destroy();
            } catch {
              // Ignore socket teardown failures.
            }
          });
      });

      server.httpServer?.once("close", () => {
        if (handlersPromise) {
          void handlersPromise.then((h) => h.close()).catch(() => {});
        }
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  root: __dirname,
  publicDir: path.resolve(__dirname, "public"),
  plugins: [
    tailwindcss(),
    react(),
    devLocalEnginePlugin(),
    ...(command === "build" ? [viteSingleFile()] : []),
  ],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: [
      // Exact Next.js shims
      { find: "next/link", replacement: path.resolve(__dirname, "src/shims/next-link.tsx") },
      { find: "next/navigation", replacement: path.resolve(__dirname, "src/shims/next-navigation.tsx") },
      { find: "next/font/google", replacement: path.resolve(__dirname, "src/shims/next-font.ts") },

      // Exact upstream transport / call / readAloud / i18n overrides (MUST come before `@/`!)
      {
        find: /^@\/i18n$/,
        replacement: path.resolve(mobileSrc, "i18n/override.ts"),
      },
      {
        find: "@/lib/apiTransport",
        replacement: path.resolve(__dirname, "src/bridge/apiTransport.webview.ts"),
      },
      {
        find: "@/lib/call",
        replacement: path.resolve(__dirname, "src/bridge/call.webview.ts"),
      },
      {
        find: "@/lib/readAloud",
        replacement: path.resolve(__dirname, "src/bridge/readAloud.webview.ts"),
      },

      // Single shared React runtime from `frontend/node_modules`
      { find: /^react$/, replacement: path.resolve(frontendNodeModules, "react") },
      { find: /^react\/(.+)$/, replacement: path.resolve(frontendNodeModules, "react/$1") },
      { find: /^react-dom$/, replacement: path.resolve(frontendNodeModules, "react-dom") },
      { find: /^react-dom\/(.+)$/, replacement: path.resolve(frontendNodeModules, "react-dom/$1") },

      // Shared upstream & mobile source aliases
      { find: /^@\/(.*)$/, replacement: `${frontendSrc}/$1` },
      { find: /^@mobile\/(.*)$/, replacement: `${mobileSrc}/$1` },
    ],
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    fs: {
      allow: [repoRoot],
    },
  },
  build: {
    target: "es2022",
    outDir: path.resolve(__dirname, "dist"),
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
  },
}));
