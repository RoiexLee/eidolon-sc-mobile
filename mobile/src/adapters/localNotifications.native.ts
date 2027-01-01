// Native local trigger notification adapter built on `@notifee/react-native`.
//
// Uses pure on-device OS scheduled triggers (`TriggerType.TIMESTAMP`) with ZERO APNs
// entitlements so SideStore free Apple ID builds work seamlessly on iOS and Android alike.

import notifee, {
  AndroidImportance,
  AuthorizationStatus,
  EventType,
  TriggerType,
  type DisplayedNotification,
  type TimestampTrigger,
  type TriggerNotification,
} from "@notifee/react-native";
import { Platform } from "react-native";

import {
  LOCAL_NOTIFICATION_ID_PREFIX,
  type LocalNotificationKind,
  type ScheduledLocalNotification,
} from "@mobile/engine/notifications/localScheduler";

const CHANNEL_ID = "eidolon-local-reminders";
let channelReady = false;
let permissionAsked = false;

/** Resets module-level adapter caches (for unit tests only). */
export function resetLocalNotificationAdapterStateForTest(): void {
  channelReady = false;
  permissionAsked = false;
}

async function ensureChannel(): Promise<string> {
  if (Platform.OS !== "android" || channelReady) return CHANNEL_ID;
  await notifee.createChannel({
    id: CHANNEL_ID,
    name: "角色消息与来信提醒",
    description: "纯本地模式下来自 283 事务所角色的搭话与来信定时提醒",
    importance: AndroidImportance.DEFAULT,
  });
  channelReady = true;
  return CHANNEL_ID;
}

function extractDisplayedId(item: DisplayedNotification): string | null {
  const id = item.id || item.notification?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

async function safeGetTriggerNotifications(): Promise<TriggerNotification[]> {
  try {
    const items = await notifee.getTriggerNotifications();
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

async function safeGetDisplayedNotifications(): Promise<DisplayedNotification[]> {
  try {
    const items = await notifee.getDisplayedNotifications();
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function extractNotificationKind(
  id: string,
  data?: Record<string, unknown>,
): LocalNotificationKind | null {
  const rawKind = data?.kind;
  if (rawKind === "reach_out" || rawKind === "letter" || rawKind === "moment") {
    return rawKind;
  }
  if (id.startsWith(`${LOCAL_NOTIFICATION_ID_PREFIX}reachout-`)) return "reach_out";
  if (id.startsWith(`${LOCAL_NOTIFICATION_ID_PREFIX}letter-`)) return "letter";
  if (id.startsWith(`${LOCAL_NOTIFICATION_ID_PREFIX}moment-`)) return "moment";
  return null;
}

function matchesCharacterNotification(
  id: string,
  data: Record<string, unknown> | undefined,
  characterId: string,
  kind?: "reach_out" | "letter",
): boolean {
  if (!id.startsWith(LOCAL_NOTIFICATION_ID_PREFIX)) return false;
  if (kind && extractNotificationKind(id, data) !== kind) {
    return false;
  }
  if (typeof data?.characterId === "string" && data.characterId === characterId) {
    return true;
  }
  if (id.startsWith(`${LOCAL_NOTIFICATION_ID_PREFIX}reachout-${characterId}-`)) {
    return true;
  }
  const expectedRoute = `/conversation/${encodeURIComponent(characterId)}`;
  if (typeof data?.route === "string" && data.route === expectedRoute) {
    return true;
  }
  return false;
}

async function cancelStaleLocalNotifications(desiredIds: ReadonlySet<string>): Promise<void> {
  const [triggers, displayed] = await Promise.all([
    safeGetTriggerNotifications(),
    safeGetDisplayedNotifications(),
  ]);
  const staleTriggerIds = triggers
    .map((item) => item.notification.id)
    .filter(
      (id): id is string =>
        Boolean(id && id.startsWith(LOCAL_NOTIFICATION_ID_PREFIX) && !desiredIds.has(id)),
    );
  const staleDisplayedIds = displayed
    .map((item) => extractDisplayedId(item))
    .filter(
      (id): id is string =>
        Boolean(id && id.startsWith(LOCAL_NOTIFICATION_ID_PREFIX) && !desiredIds.has(id)),
    );

  if (staleTriggerIds.length > 0) {
    await notifee.cancelTriggerNotifications(staleTriggerIds);
  }
  const displayedToCancel = Array.from(new Set([...staleTriggerIds, ...staleDisplayedIds]));
  if (displayedToCancel.length > 0) {
    await notifee.cancelDisplayedNotifications(displayedToCancel);
  }
}

/**
 * Checks or (when `allowPrompt` is explicitly `true` in foreground user flows) gently
 * requests local notification permission at most once per app session.
 * Defaults to `allowPrompt = false` so background transitions never trigger swallowed prompts.
 */
export async function ensureLocalNotificationPermission(
  allowPrompt = false,
): Promise<boolean> {
  try {
    const current = await notifee.getNotificationSettings();
    if (
      current.authorizationStatus === AuthorizationStatus.AUTHORIZED ||
      current.authorizationStatus === AuthorizationStatus.PROVISIONAL
    ) {
      return true;
    }
    if (!allowPrompt || permissionAsked) {
      return false;
    }
    permissionAsked = true;
    const requested = await notifee.requestPermission();
    return (
      requested.authorizationStatus === AuthorizationStatus.AUTHORIZED ||
      requested.authorizationStatus === AuthorizationStatus.PROVISIONAL
    );
  } catch {
    return false;
  }
}

/** Cancels specific local notifications from both the pending trigger queue and notification tray. */
export async function cancelLocalNotificationsByIds(ids: readonly string[]): Promise<void> {
  const uniqueIds = Array.from(
    new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0)),
  );
  if (uniqueIds.length === 0) return;
  try {
    await Promise.all([
      notifee.cancelTriggerNotifications(uniqueIds),
      notifee.cancelDisplayedNotifications(uniqueIds),
    ]);
  } catch {
    // Ignore OS notification center failures.
  }
}

/**
 * Cancels both pending trigger notifications and already-displayed tray notifications belonging
 * to `characterId` (optionally narrowed to `"reach_out"` or `"letter"`).
 */
export async function cancelLocalNotificationsForCharacter(
  characterId: string,
  kind?: "reach_out" | "letter",
): Promise<void> {
  const trimmedCharId = characterId.trim();
  if (!trimmedCharId) return;
  try {
    const [triggers, displayed] = await Promise.all([
      safeGetTriggerNotifications(),
      safeGetDisplayedNotifications(),
    ]);
    const triggerIds = triggers
      .filter((item) => {
        const id = item.notification.id;
        return Boolean(
          id &&
            matchesCharacterNotification(
              id,
              item.notification.data as Record<string, unknown> | undefined,
              trimmedCharId,
              kind,
            ),
        );
      })
      .map((item) => item.notification.id as string);

    const displayedIds = displayed
      .filter((item) => {
        const id = extractDisplayedId(item);
        return Boolean(
          id &&
            matchesCharacterNotification(
              id,
              item.notification?.data as Record<string, unknown> | undefined,
              trimmedCharId,
              kind,
            ),
        );
      })
      .map((item) => extractDisplayedId(item) as string);

    if (triggerIds.length > 0) {
      await notifee.cancelTriggerNotifications(triggerIds);
    }
    const displayedToCancel = Array.from(new Set([...triggerIds, ...displayedIds]));
    if (displayedToCancel.length > 0) {
      await notifee.cancelDisplayedNotifications(displayedToCancel);
    }
  } catch {
    // Ignore OS notification center failures.
  }
}

/** Cancels every pending trigger and already-displayed notification owned by Eidolon standalone mode. */
export async function cancelAllScheduledLocalNotifications(): Promise<void> {
  try {
    await cancelStaleLocalNotifications(new Set());
  } catch {
    // Ignore OS notification center failures.
  }
}

/**
 * Reconciles OS scheduled local trigger notifications and displayed tray notifications with `plans`:
 * - Cancels stale `eidolon-local-*` triggers and already-displayed notifications no longer in `plans`
 * - Schedules new timestamp triggers for each item in `plans` when permitted
 * - Defaults `allowPrompt` to `false` (silent sync unless explicitly triggered in foreground)
 */
export async function syncScheduledLocalNotifications(
  plans: readonly ScheduledLocalNotification[],
  opts?: { allowPrompt?: boolean },
): Promise<void> {
  if (plans.length === 0) {
    await cancelAllScheduledLocalNotifications();
    return;
  }

  const desiredIds = new Set(plans.map((p) => p.id));
  try {
    await cancelStaleLocalNotifications(desiredIds);
  } catch {
    // Best-effort cleanup of stale notifications.
  }

  const permitted = await ensureLocalNotificationPermission(opts?.allowPrompt ?? false);
  if (!permitted) return;

  try {
    const channelId = await ensureChannel();
    const nowMs = Date.now();
    for (const plan of plans) {
      const fireAtMs = Math.max(nowMs + 60_000, plan.fireAtMs);
      const trigger: TimestampTrigger = {
        type: TriggerType.TIMESTAMP,
        timestamp: fireAtMs,
      };
      await notifee.createTriggerNotification(
        {
          id: plan.id,
          title: plan.title,
          body: plan.body,
          data: {
            route: plan.route,
            kind: plan.kind,
            characterId: plan.characterId,
          },
          android: {
            channelId,
            pressAction: { id: "default" },
          },
          ios: {
            sound: "default",
          },
        },
        trigger,
      );
    }
  } catch {
    // Scheduling is best-effort and must never disrupt the foreground UX.
  }
}

/** Subscribes to foreground notification tap events and resolves any cold-start tap route. */
export function subscribeLocalNotificationOpen(
  onOpenRoute: (route: string) => void,
): () => void {
  let active = true;

  const extractRoute = (data?: Record<string, unknown>): string | null => {
    const raw = data?.route;
    if (typeof raw === "string" && raw.startsWith("/")) {
      return raw;
    }
    return null;
  };

  void notifee
    .getInitialNotification()
    .then((initial) => {
      if (!active || !initial) return;
      const route = extractRoute(initial.notification.data as Record<string, unknown> | undefined);
      if (route) onOpenRoute(route);
    })
    .catch(() => {});

  const unsubscribe = notifee.onForegroundEvent(({ type, detail }) => {
    if (!active) return;
    if (type === EventType.PRESS) {
      const route = extractRoute(detail.notification?.data as Record<string, unknown> | undefined);
      if (route) onOpenRoute(route);
    }
  });

  return () => {
    active = false;
    unsubscribe();
  };
}
