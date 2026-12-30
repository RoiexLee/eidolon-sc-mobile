import { copy } from "@/i18n";
import {
  achievementsSeenUpTo,
  OF_ALL,
  unseenStages,
} from "@/lib/achievements";
import {
  getAccount,
  getMomentsUnseen,
  listCharacters,
  listLatestConversations,
  type Account,
  type LatestConversation,
} from "@/lib/api";
import { hasUnseen } from "@/lib/conversationList";
import { getGiftState } from "@/lib/gifts";
import { listPreferences } from "@/lib/listPreferences";
import { currentNavItem, navDots } from "@/lib/navShell";
import { hasNewRewards, rewardsSeenUpTo } from "@/lib/rewards";
import { subscribeAppEvent } from "@mobile/runtime/appEvents";
import { Tabs, usePathname } from "expo-router";
import { Aperture, MessageCircle, Settings, Shapes } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AppState, StyleSheet, useColorScheme, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const POLL_INTERVAL_MS = 60_000;

function normalizeTabPath(pathname: string): string {
  const stripped = pathname.replace(/^\/\(tabs\)(?=\/|$)/, "");
  return stripped || "/conversations";
}

function TabIconPill({
  focused,
  mutedBg,
  dotColor,
  showDot,
  children,
}: {
  focused: boolean;
  mutedBg: string;
  dotColor: string;
  showDot?: boolean;
  children: ReactNode;
}) {
  return (
    <View style={[styles.iconPill, focused ? { backgroundColor: mutedBg } : null]}>
      {children}
      {showDot ? (
        <View style={[styles.dot, { backgroundColor: dotColor }]} />
      ) : null}
    </View>
  );
}

export default function TabsLayout() {
  const isDark = useColorScheme() === "dark";
  const insets = useSafeAreaInsets();
  const pathname = usePathname();

  const [account, setAccount] = useState<Account | null>(null);
  const [conversationsUnseen, setConversationsUnseen] = useState(false);
  const [momentsUnseen, setMomentsUnseen] = useState(false);
  const [playBadgeUnseen, setPlayBadgeUnseen] = useState(false);

  const mountedRef = useRef(true);

  const refreshNavState = useCallback(async () => {
    try {
      const acc = await getAccount().catch(() => null);
      if (!mountedRef.current || !acc) return;
      setAccount(acc);

      const [chars, latestList, giftState, unseenMoment] = await Promise.all([
        listCharacters().catch(() => null),
        listLatestConversations().catch(() => null),
        getGiftState().catch(() => null),
        acc.moments === true ? getMomentsUnseen().catch(() => false) : Promise.resolve(false),
      ]);
      if (!mountedRef.current) return;

      if (chars && latestList) {
        const latestMap: Record<string, LatestConversation> = {};
        for (const item of latestList) {
          latestMap[item.character_id] = item;
        }
        const prefs = listPreferences(
          acc.id,
          chars.map((c) => c.id),
        );
        setConversationsUnseen(hasUnseen(chars, latestMap, { preferences: prefs }));
      }

      setMomentsUnseen(acc.moments === true && unseenMoment === true);

      if (giftState && giftState.open) {
        const newDrawRewards = hasNewRewards({
          isOpen: giftState.open,
          rewardedAt: giftState.rewarded_at,
          seenAt: rewardsSeenUpTo(acc.id),
        });
        const newAchievements =
          giftState.achievements !== null &&
          unseenStages(giftState.achievements, achievementsSeenUpTo(acc.id, OF_ALL)) > 0;
        setPlayBadgeUnseen(newDrawRewards || newAchievements);
      } else {
        setPlayBadgeUnseen(false);
      }
    } catch {
      // Keep previous badge state when background refresh fails.
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshNavState();

    const timer = setInterval(() => {
      void refreshNavState();
    }, POLL_INTERVAL_MS);

    const appStateSub = AppState.addEventListener("change", (next) => {
      if (next === "active") {
        void refreshNavState();
      }
    });

    const unsubs = [
      subscribeAppEvent("account", () => void refreshNavState()),
      subscribeAppEvent("conversations", () => void refreshNavState()),
      subscribeAppEvent("rewards", () => void refreshNavState()),
      subscribeAppEvent("achievements", () => void refreshNavState()),
    ];

    return () => {
      mountedRef.current = false;
      clearInterval(timer);
      appStateSub.remove();
      for (const unsub of unsubs) unsub();
    };
  }, [refreshNavState]);

  useEffect(() => {
    void refreshNavState();
  }, [pathname, refreshNavState]);

  const current = useMemo(
    () => currentNavItem(normalizeTabPath(pathname)),
    [pathname],
  );

  const dots = useMemo(
    () =>
      navDots(current, {
        conversations: conversationsUnseen,
        rewards: playBadgeUnseen,
        moments: momentsUnseen,
      }),
    [conversationsUnseen, current, momentsUnseen, playBadgeUnseen],
  );

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const bottomPad = Math.max(insets.bottom, 6);

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: fg,
        tabBarInactiveTintColor: mutedFg,
        tabBarStyle: {
          backgroundColor: bg,
          borderTopColor: border,
          borderTopWidth: StyleSheet.hairlineWidth,
          height: 56 + bottomPad,
          paddingTop: 4,
          paddingBottom: bottomPad,
          elevation: 0,
          shadowOpacity: 0,
        },
        tabBarIconStyle: {
          width: 48,
          height: 32,
          marginBottom: 1,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: "500",
          marginTop: 0,
        },
      }}
    >
      <Tabs.Screen
        name="conversations"
        options={{
          title: copy.nav.conversations,
          tabBarAccessibilityLabel: dots.conversations
            ? copy.nav.conversationsUnseen
            : copy.nav.conversations,
          tabBarIcon: ({ color, focused }) => (
            <TabIconPill
              focused={focused}
              mutedBg={muted}
              dotColor={fg}
              showDot={dots.conversations}
            >
              <MessageCircle size={20} color={color} />
            </TabIconPill>
          ),
        }}
      />

      <Tabs.Screen
        name="moments"
        options={{
          title: copy.nav.moments,
          href: account?.moments === true ? undefined : null,
          tabBarAccessibilityLabel: dots.moments
            ? copy.nav.momentsUnseen
            : copy.nav.moments,
          tabBarIcon: ({ color, focused }) => (
            <TabIconPill
              focused={focused}
              mutedBg={muted}
              dotColor={fg}
              showDot={dots.moments}
            >
              <Aperture size={20} color={color} />
            </TabIconPill>
          ),
        }}
      />

      <Tabs.Screen
        name="play"
        options={{
          title: copy.nav.play,
          tabBarAccessibilityLabel: dots.play
            ? copy.nav.playRewarded
            : copy.nav.play,
          tabBarIcon: ({ color, focused }) => (
            <TabIconPill
              focused={focused}
              mutedBg={muted}
              dotColor={fg}
              showDot={dots.play}
            >
              <Shapes size={20} color={color} />
            </TabIconPill>
          ),
        }}
      />

      <Tabs.Screen
        name="settings"
        options={{
          title: copy.nav.settings,
          tabBarAccessibilityLabel: copy.nav.settings,
          tabBarIcon: ({ color, focused }) => (
            <TabIconPill focused={focused} mutedBg={muted} dotColor={fg}>
              <Settings size={20} color={color} />
            </TabIconPill>
          ),
        }}
      />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  iconPill: {
    width: 48,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  dot: {
    position: "absolute",
    top: 4,
    right: 10,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
});
