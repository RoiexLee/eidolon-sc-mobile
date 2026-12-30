// Lazy runtime container for the on-device Local engine (SQLite store + conversation engine + router)
// and runtime epoch lifecycle coordination across Local <-> Remote mode switches.

import { localOwnKeys, type LocalOwnKeys } from "@/lib/localOwnKeys";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openExpoSqlite } from "@mobile/engine/db/expoSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import { failStaleGeneratingPhotos } from "@mobile/engine/photos/photos";
import { LocalRouter, type AssetUrlMapper } from "@mobile/engine/router/localRouter";
import type { LocalTransportResponse } from "@mobile/engine/router/sseSymbol";
import {
  createServiceStatusTracker,
  type ServiceStatusTracker,
} from "@mobile/engine/serviceStatus";
import {
  getLocalAssetSourceUrl,
  getLocalEnhancementKeys,
  getLocalLlmSettings,
  LOCAL_USER_ID,
  setAppMode,
  setLocalAssetSourceUrl,
  setLocalEnhancementKeys,
  type AppMode,
} from "@mobile/runtime/storage";

let store: LocalStore | null = null;
let engine: LocalConversationEngine | null = null;
let router: LocalRouter | null = null;
let pendingDispose: Promise<void> | null = null;
let assetUrlMapper: AssetUrlMapper | null = null;
const activeAborts = new Set<AbortController>();
const serviceStatusTracker = createServiceStatusTracker();

/** Returns the shared sliding-window service status tracker for standalone local mode. */
export function getLocalServiceStatusTracker(): ServiceStatusTracker {
  return serviceStatusTracker;
}

let runtimeEpoch = 0;
const epochListeners = new Set<(epoch: number) => void>();

function registerAbort(controller: AbortController): () => void {
  activeAborts.add(controller);
  return () => {
    activeAborts.delete(controller);
  };
}

function readLocalOwnKeysSafe(): LocalOwnKeys | null {
  try {
    return localOwnKeys(LOCAL_USER_ID);
  } catch {
    return null;
  }
}

function ensureRouter(): LocalRouter {
  if (router) return router;

  const db = openExpoSqlite("eidolon_user.db");
  try {
    const nextStore = new LocalStore(db);
    void failStaleGeneratingPhotos(nextStore).catch(() => {});
    const nextEngine = new LocalConversationEngine({
      store: nextStore,
      getSettings: getLocalLlmSettings,
      getEnhancementKeys: getLocalEnhancementKeys,
      statusTracker: serviceStatusTracker,
      enableMemoryExtraction: true,
      registerAbort,
    });
    const nextRouter = new LocalRouter({
      store: nextStore,
      engine: nextEngine,
      getSettings: getLocalLlmSettings,
      statusTracker: serviceStatusTracker,
      getEnhancementKeys: getLocalEnhancementKeys,
      setEnhancementKeys: setLocalEnhancementKeys,
      getOwnKeys: readLocalOwnKeysSafe,
      getAssetSourceUrl: getLocalAssetSourceUrl,
      setAssetSourceUrl: setLocalAssetSourceUrl,
      registerAbort,
      assetUrlMapper: (bundleUrl) =>
        assetUrlMapper ? assetUrlMapper(bundleUrl) : bundleUrl,
    });

    store = nextStore;
    engine = nextEngine;
    router = nextRouter;
    return nextRouter;
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore cleanup errors after failed DB migration/init.
    }
    throw err;
  }
}

/** Registers an optional character asset URL mapper (e.g. bundled URI -> data URI / `/bundled/...`). */
export function setLocalAssetUrlMapper(mapper: AssetUrlMapper | null): void {
  assetUrlMapper = mapper;
}

/** Registers an AbortController with the local engine lifecycle so mode switches abort it cleanly. */
export function registerLocalAbort(controller: AbortController): () => void {
  return registerAbort(controller);
}

/** Returns the shared LocalConversationEngine instance, sharing SQLite with chat and local calls. */
export async function getOrCreateLocalEngine(): Promise<LocalConversationEngine> {
  if (pendingDispose) {
    await pendingDispose;
  }
  ensureRouter();
  return engine!;
}

/** Returns the shared LocalStore instance, sharing SQLite with chat and local calls. */
export async function getOrCreateLocalStore(): Promise<LocalStore> {
  if (pendingDispose) {
    await pendingDispose;
  }
  ensureRouter();
  return store!;
}

/** Dispatches an in-process `/api/*` request to the lazy-initialized LocalRouter. */
export async function handleLocalApiRequest(
  path: string,
  init?: RequestInit,
): Promise<LocalTransportResponse> {
  if (pendingDispose) {
    await pendingDispose;
  }
  return ensureRouter().handle(path, init);
}

/** Aborts all in-flight local LLM/title streams, drains pending background work, and closes SQLite cleanly. */
export async function disposeLocalEngine(): Promise<void> {
  if (pendingDispose) {
    await pendingDispose;
    return;
  }

  const runDispose = async () => {
    const controllers = Array.from(activeAborts);
    activeAborts.clear();
    for (const controller of controllers) {
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on already-settled controllers.
      }
    }

    const currentEngine = engine;
    const currentStore = store;
    engine = null;
    store = null;
    router = null;

    if (currentEngine) {
      await currentEngine.waitForPendingBackground().catch(() => {});
    }

    if (currentStore) {
      await currentStore.close().catch(() => {});
    }
  };

  pendingDispose = runDispose();
  try {
    await pendingDispose;
  } finally {
    pendingDispose = null;
  }
}

export function getRuntimeEpoch(): number {
  return runtimeEpoch;
}

export function subscribeRuntimeEpoch(listener: (epoch: number) => void): () => void {
  epochListeners.add(listener);
  return () => {
    epochListeners.delete(listener);
  };
}

export function bumpRuntimeEpoch(): void {
  runtimeEpoch += 1;
  for (const listener of Array.from(epochListeners)) {
    try {
      listener(runtimeEpoch);
    } catch {
      // Isolate individual listener errors during reset broadcast.
    }
  }
}

/**
 * Switches between Local and Remote modes cleanly: tears down any active local engine/streams,
 * persists the new mode, and bumps the runtime epoch so the navigation tree remounts fresh.
 */
export async function switchAppModeWithReset(nextMode: AppMode): Promise<void> {
  await disposeLocalEngine();
  setAppMode(nextMode);
  bumpRuntimeEpoch();
}
