// Lazy runtime container for the on-device Local engine (SQLite store + conversation engine + router)
// and runtime epoch lifecycle coordination across Local <-> Remote mode switches.

import { localOwnKeys, type LocalOwnKeys } from "@/lib/localOwnKeys";
import {
  cancelAllScheduledLocalNotifications,
  cancelLocalNotificationsForCharacter,
  ensureLocalNotificationPermission,
  syncScheduledLocalNotifications,
} from "@mobile/adapters/localNotifications.native";
import {
  createNativeLocalPackStore,
  type NativeLocalPackStore,
} from "@mobile/adapters/localPacks.native";
import type {
  LocalPackImportResult,
  LocalPackKind,
} from "@mobile/engine/localPacks/packTypes";
import { LocalConversationEngine } from "@mobile/engine/conversation/engine";
import { openExpoSqlite } from "@mobile/engine/db/expoSqliteAdapter";
import { LocalStore } from "@mobile/engine/db/store";
import {
  planLocalNotificationTriggers,
  pregenerateAndPlanLocalNotifications,
} from "@mobile/engine/notifications/localScheduler";
import { failStaleGeneratingPhotos } from "@mobile/engine/photos/photos";
import { isReachOutsEnabled } from "@mobile/engine/reachOuts/reachOuts";
import {
  LocalRouter,
  type AssetUrlMapper,
  type LocalNotificationChangeEvent,
} from "@mobile/engine/router/localRouter";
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

const BACKGROUND_PREGENERATE_TIMEOUT_MS = 6_000;

let store: LocalStore | null = null;
let engine: LocalConversationEngine | null = null;
let router: LocalRouter | null = null;
let packStore: NativeLocalPackStore | null = null;
let pendingDispose: Promise<void> | null = null;
let assetUrlMapper: AssetUrlMapper | null = null;
let notificationSyncSeq = 0;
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

function abortAllActiveControllers(): void {
  const controllers = Array.from(activeAborts);
  activeAborts.clear();
  for (const controller of controllers) {
    try {
      controller.abort();
    } catch {
      // Ignore abort errors on already-settled controllers.
    }
  }
}

function handleRouterLocalNotificationsChanged(event?: LocalNotificationChangeEvent): void {
  if (!store || store.isClosed) return;
  const seq = ++notificationSyncSeq;

  if (event?.reason === "account_delete") {
    void cancelAllScheduledLocalNotifications().catch(() => {});
    return;
  }

  const allowPrompt = event?.allowPrompt === true;
  void (async () => {
    if (
      event?.characterId &&
      (event.reason === "reach_out_seen" ||
        event.reason === "letter_read" ||
        event.reason === "letter_deleted")
    ) {
      await cancelLocalNotificationsForCharacter(event.characterId, event.kind).catch(() => {});
    }
    if (seq !== notificationSyncSeq || !store || store.isClosed) return;

    const plans = planLocalNotificationTriggers(store);
    if (plans.length === 0) {
      if (allowPrompt) {
        await ensureLocalNotificationPermission(true);
      }
      if (seq !== notificationSyncSeq) return;
      await cancelAllScheduledLocalNotifications();
      return;
    }
    await syncScheduledLocalNotifications(plans, { allowPrompt });
  })().catch(() => {});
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
  let nextPackStore: NativeLocalPackStore | null = null;
  try {
    nextPackStore = createNativeLocalPackStore();
    const nextStore = new LocalStore(db);
    void failStaleGeneratingPhotos(nextStore).catch(() => {});
    const nextEngine = new LocalConversationEngine({
      store: nextStore,
      getSettings: getLocalLlmSettings,
      getEnhancementKeys: getLocalEnhancementKeys,
      getStoryDatabase: () => nextPackStore?.getStoryDatabase() ?? null,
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
      localPackProvider: nextPackStore,
      onNotificationPrefsChanged: handleRouterLocalNotificationsChanged,
      onBeforeAccountDelete: () => {
        abortAllActiveControllers();
      },
      registerAbort,
      assetUrlMapper: (bundleUrl) =>
        assetUrlMapper ? assetUrlMapper(bundleUrl) : bundleUrl,
    });

    store = nextStore;
    engine = nextEngine;
    router = nextRouter;
    packStore = nextPackStore;
    return nextRouter;
  } catch (err) {
    try {
      nextPackStore?.close();
    } catch {
      // Ignore cleanup errors.
    }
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

/** Opens the native OS file picker and installs a local asset pack directly on disk. */
export async function pickAndImportLocalPackNative(opts?: {
  kind?: LocalPackKind;
  onProgress?: (percent: number, phase: "picking" | "installing", detail?: string) => void;
}): Promise<{ canceled: true } | { canceled: false; result: LocalPackImportResult }> {
  if (pendingDispose) {
    await pendingDispose;
  }
  ensureRouter();
  if (!packStore) {
    throw new Error("本地素材包存储未初始化");
  }
  return packStore.pickAndImportFromDevice(opts);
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
    abortAllActiveControllers();

    const currentEngine = engine;
    const currentRouter = router;
    const currentStore = store;
    const currentPackStore = packStore;
    engine = null;
    store = null;
    router = null;
    packStore = null;

    await Promise.allSettled([
      currentEngine ? currentEngine.waitForPendingBackground() : Promise.resolve(),
      currentRouter ? currentRouter.waitForPendingBackground() : Promise.resolve(),
    ]);

    if (currentPackStore) {
      try {
        currentPackStore.close();
      } catch {
        // Ignore pack store close errors.
      }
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
 * Reconciles scheduled and already-displayed local notifications when returning to the foreground:
 * - Always revokes stale/already-read notifications first without invoking background LLM calls.
 * - When `allowPrompt` is explicitly `true` and local reminders are enabled (reach-outs switch
 *   on or pending unread letters), safely requests OS permission in the foreground at most once
 *   per session.
 */
export async function syncLocalNotificationsOnForeground(opts?: {
  allowPrompt?: boolean;
}): Promise<void> {
  if (pendingDispose) return;
  try {
    ensureRouter();
    if (!store || store.isClosed) return;
    const activeStore = store;
    const plans = planLocalNotificationTriggers(activeStore);
    const allowPrompt = opts?.allowPrompt === true;
    const shouldPrompt = allowPrompt && (isReachOutsEnabled(activeStore) || plans.length > 0);

    if (plans.length === 0) {
      await cancelAllScheduledLocalNotifications();
      if (shouldPrompt && !activeStore.isClosed && !pendingDispose) {
        await ensureLocalNotificationPermission(true);
      }
      return;
    }

    await syncScheduledLocalNotifications(plans, {
      allowPrompt: shouldPrompt,
    });
  } catch {
    // Best-effort foreground notification sync.
  }
}

/**
 * Pre-generates at most one due standalone reach-out/letter (bounded by a short timeout) and
 * syncs respectful local OS trigger notifications (`@notifee/react-native`).
 * Defaults `allowPrompt` to `false` so app backgrounding never triggers a swallowed OS dialog.
 */
export async function syncLocalNotificationsOnBackground(opts?: {
  pregenerate?: boolean;
  allowPrompt?: boolean;
  pregenerateTimeoutMs?: number;
}): Promise<void> {
  if (pendingDispose) return;
  try {
    ensureRouter();
    if (!store || store.isClosed) return;
    const activeStore = store;
    const allowPrompt = opts?.allowPrompt ?? false;

    let plans;
    if (opts?.pregenerate === false) {
      plans = planLocalNotificationTriggers(activeStore);
    } else {
      const controller = new AbortController();
      const unregister = registerAbort(controller);
      const timeoutMs = Math.max(
        500,
        opts?.pregenerateTimeoutMs ?? BACKGROUND_PREGENERATE_TIMEOUT_MS,
      );
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const pregenPromise = pregenerateAndPlanLocalNotifications({
        store: activeStore,
        settings: getLocalLlmSettings(),
        signal: controller.signal,
      }).catch(() => null);

      try {
        const raced = await Promise.race([
          pregenPromise,
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort();
              resolve("timeout");
            }, timeoutMs);
          }),
        ]);
        if (activeStore.isClosed || pendingDispose) return;
        if (!timedOut && controller.signal.aborted) {
          // Externally aborted (e.g. account deletion or mode switch); skip re-scheduling.
          return;
        }
        plans =
          raced === "timeout" || raced === null
            ? planLocalNotificationTriggers(activeStore)
            : raced;
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        unregister();
      }
    }

    if (activeStore.isClosed || pendingDispose) return;
    await syncScheduledLocalNotifications(plans, { allowPrompt });
  } catch {
    // Best-effort background reminder sync.
  }
}

/**
 * Switches between Local and Remote modes cleanly: tears down any active local engine/streams,
 * persists the new mode, and bumps the runtime epoch so the navigation tree remounts fresh.
 */
export async function switchAppModeWithReset(nextMode: AppMode): Promise<void> {
  if (nextMode !== "local") {
    void cancelAllScheduledLocalNotifications().catch(() => {});
  }
  await disposeLocalEngine();
  setAppMode(nextMode);
  bumpRuntimeEpoch();
}
