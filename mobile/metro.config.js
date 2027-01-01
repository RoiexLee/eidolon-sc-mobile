// Metro bundler configuration for Fork Monorepo shared imports (`../frontend/src/*`).
//
// Redirects only the narrow transport/call/icon seams to mobile native adapters while keeping
// `../frontend/src/lib/*` and `../frontend/src/i18n/*` directly imported with zero file copying.

const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const repoRoot = path.resolve(projectRoot, "..");
const frontendSrc = path.resolve(repoRoot, "frontend/src");

const config = getDefaultConfig(projectRoot);

config.watchFolders = [repoRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, "node_modules")];

const ADAPTER_OVERRIDES = {
  "@/i18n": path.resolve(projectRoot, "src/i18n/override.ts"),
  "@/lib/apiTransport": path.resolve(projectRoot, "src/adapters/apiTransport.native.ts"),
  "@/lib/call": path.resolve(projectRoot, "src/adapters/call.native.ts"),
  "@/lib/readAloud": path.resolve(projectRoot, "src/adapters/readAloud.native.ts"),
  "lucide-react": "lucide-react-native",
};

const originalResolveRequest = config.resolver.resolveRequest;

config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (Object.prototype.hasOwnProperty.call(ADAPTER_OVERRIDES, moduleName)) {
    const target = ADAPTER_OVERRIDES[moduleName];
    if (path.isAbsolute(target)) {
      return { type: "sourceFile", filePath: target };
    }
    return context.resolveRequest(context, target, platform);
  }

  if (moduleName.startsWith("@mobile/")) {
    const mapped = path.resolve(projectRoot, "src", moduleName.slice("@mobile/".length));
    return context.resolveRequest(context, mapped, platform);
  }

  if (moduleName.startsWith("@/")) {
    const mapped = path.resolve(frontendSrc, moduleName.slice(2));
    return context.resolveRequest(context, mapped, platform);
  }

  if (originalResolveRequest) {
    return originalResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
