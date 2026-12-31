// Native local trigger notification adapter built on `@notifee/react-native`.
//
// Uses pure on-device OS scheduled triggers (`TriggerType.TIMESTAMP`) with ZERO APNs
// entitlements so SideStore free Apple ID builds work seamlessly on iOS and Android alike.

import notifee, {
  AndroidImportance,
  AuthorizationStatus,
  EventType,
  TriggerType,
  type TimestampTrigger,
} from "@notifee/react-native";
import { Platform } from "react-native";

import {
  LOCAL_NOTIFICATION_ID_PREFIX,
  type ScheduledLocalNotification,
} from "@mobile/engine/notifications/localScheduler";

const CHANNEL_ID = "eidolon-local-reminders";
let channelReady = false;
let permissionAsked = false;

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

/** Gently checks or requests local notification permission at most once per app session. */
export async function ensureLocalNotificationPermission(
  allowPrompt = true,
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

/** Cancels every pending local trigger notification owned by Eidolon standalone mode. */
export async function cancelAllScheduledLocalNotifications(): Promise<void> {
  try {
    const triggers = await notifee.getTriggerNotifications();
    const ids = triggers
      .map((item) => item.notification.id)
      .filter((id): id is string => Boolean(id && id.startsWith(LOCAL_NOTIFICATION_ID_PREFIX)));
    if (ids.length > 0) {
      await notifee.cancelTriggerNotifications(ids);
    }
  } catch {
    // Ignore OS notification center failures.
  }
}

/**
 * Reconciles OS scheduled local trigger notifications with `plans`:
 * - Cancels stale `eidolon-local-*` triggers no longer in `plans`
 * - Schedules new timestamp triggers for each item in `plans`
 */
export async function syncScheduledLocalNotifications(
  plans: readonly ScheduledLocalNotification[],
  opts?: { allowPrompt?: boolean },
): Promise<void> {
  if (plans.length === 0) {
    await cancelAllScheduledLocalNotifications();
    return;
  }

  const permitted = await ensureLocalNotificationPermission(opts?.allowPrompt ?? true);
  if (!permitted) return;

  try {
    const channelId = await ensureChannel();
    const existing = await notifee.getTriggerNotifications();
    const desiredIds = new Set(plans.map((p) => p.id));

    const staleIds = existing
      .map((item) => item.notification.id)
      .filter(
        (id): id is string =>
          Boolean(id && id.startsWith(LOCAL_NOTIFICATION_ID_PREFIX) && !desiredIds.has(id)),
      );
    if (staleIds.length > 0) {
      await notifee.cancelTriggerNotifications(staleIds);
    }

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
