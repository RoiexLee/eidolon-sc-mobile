import { copy } from "@/i18n";
import {
  getAccount,
  getBar,
  getProfile,
  listCharacters,
  type BarState,
  type Character,
  type SavedProfile,
} from "@/lib/api";
import { achievementsSeenUpTo, OF_ALL } from "@/lib/achievements";
import { todayIn, type Holiday } from "@/lib/calendar";
import { shownKinds } from "@/lib/calendarFilter";
import { getCycles, type CyclesView } from "@/lib/cycles";
import { getGiftState, type GiftState } from "@/lib/gifts";
import { getHolidays } from "@/lib/holidays";
import { playCards, type PlayCard, type PlayContext } from "@/lib/playCards";
import type { PlaySubpage } from "@/lib/playRoute";
import { hasNewRewards, rewardsSeenUpTo } from "@/lib/rewards";
import {
  getSchedule,
  localNow,
  pendingJobs,
  readDrafts,
  shortName,
  type Schedule,
} from "@/lib/schedule";
import { detectTimezone, producerTimezone } from "@/lib/timezone";
import { subscribeAppEvent } from "@mobile/runtime/appEvents";
import {
  getActiveServerOrigin,
  getAppMode,
  LOCAL_USER_ID,
} from "@mobile/runtime/storage";
import { useFocusEffect, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import {
  CalendarDays,
  CalendarHeart,
  ChevronRight,
  Gift,
  Martini,
  Trophy,
} from "lucide-react-native";
import type { ComponentType } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type IconComponent = ComponentType<{ size?: number; color?: string }>;

const CARD_ICONS: Record<PlaySubpage, IconComponent> = {
  gifts: Gift,
  achievements: Trophy,
  calendar: CalendarDays,
  cycles: CalendarHeart,
  bar: Martini,
};

export default function PlayScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const appMode = getAppMode();

  const [userId, setUserId] = useState<string>(LOCAL_USER_ID);
  const [giftState, setGiftState] = useState<GiftState | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [profile, setProfile] = useState<SavedProfile | null>(null);
  const [holidays, setHolidays] = useState<Holiday[]>([]);
  const [schedule, setSchedule] = useState<Schedule | null>(null);
  const [cycles, setCycles] = useState<CyclesView | null>(null);
  const [bar, setBar] = useState<BarState | null>(null);
  const [seenVersion, setSeenVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";

  const loadPlay = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      try {
        const nowYear = new Date().getFullYear();
        const [
          accRes,
          giftRes,
          charsRes,
          profileRes,
          holCurrRes,
          holNextRes,
          schedRes,
          cyclesRes,
          barRes,
        ] = await Promise.allSettled([
          getAccount(),
          getGiftState(),
          listCharacters(),
          getProfile(),
          getHolidays(nowYear),
          getHolidays(nowYear + 1),
          getSchedule(),
          getCycles(),
          getBar(),
        ]);

        if (accRes.status === "fulfilled") {
          setUserId(accRes.value.id);
        } else if (appMode === "local") {
          setUserId(LOCAL_USER_ID);
        }

        if (giftRes.status === "fulfilled") {
          setGiftState(giftRes.value);
        } else {
          setGiftState((prev) =>
            prev ?? {
              open: false,
              draws: 0,
              max_draws: 7,
              backpack: [],
              reset_cards: 0,
              next_draw_at: null,
              resettable: [],
              characters: [],
              achievements: null,
              rewarded_at: null,
            },
          );
        }

        if (charsRes.status === "fulfilled") {
          setCharacters(charsRes.value);
        }
        if (profileRes.status === "fulfilled") {
          setProfile(profileRes.value);
        }

        const mergedHolidays: Holiday[] = [];
        if (holCurrRes.status === "fulfilled") mergedHolidays.push(...holCurrRes.value);
        if (holNextRes.status === "fulfilled") mergedHolidays.push(...holNextRes.value);
        setHolidays(mergedHolidays);

        if (schedRes.status === "fulfilled") {
          setSchedule(schedRes.value);
        } else {
          setSchedule({ enabled: false });
        }

        if (cyclesRes.status === "fulfilled") {
          setCycles(cyclesRes.value);
        } else {
          setCycles({ enabled: false });
        }

        if (barRes.status === "fulfilled") {
          setBar(barRes.value);
        } else {
          setBar({ enabled: false });
        }

        setSeenVersion((v) => v + 1);
      } finally {
        if (isRefresh) setRefreshing(false);
      }
    },
    [appMode],
  );

  useFocusEffect(
    useCallback(() => {
      void loadPlay(false);
    }, [loadPlay]),
  );

  useEffect(() => {
    const unsubs = [
      subscribeAppEvent("rewards", () => void loadPlay(false)),
      subscribeAppEvent("achievements", () => setSeenVersion((v) => v + 1)),
      subscribeAppEvent("profile", () => void loadPlay(false)),
      subscribeAppEvent("account", () => void loadPlay(false)),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [loadPlay]);

  const cards = useMemo<PlayCard[]>(() => {
    void seenVersion;
    const tz = producerTimezone(profile?.timezone ?? null, detectTimezone());
    const now = new Date();
    const today = todayIn(tz, now);

    const charById = new Map(characters.map((c) => [c.id, c]));
    const nameOf = (id: string) => {
      const c = charById.get(id);
      return c ? shortName(c) : id;
    };

    const calendarKindsShown = shownKinds(userId).filter((k) => k !== "schedule");
    const calendarCtx =
      characters.length > 0
        ? {
            today,
            data: {
              characters,
              producerBirthday: profile?.birthday ?? null,
              holidays,
            },
            shown: calendarKindsShown,
          }
        : null;

    let schedulePending = 0;
    if (schedule?.enabled && schedule.this_week.published) {
      const drafts = readDrafts(userId, [schedule.this_week.id]).get(schedule.this_week.id) ?? [];
      schedulePending = pendingJobs({
        week: schedule.this_week,
        drafts,
        now: localNow(schedule.timezone, now),
      }).length;
    }

    const cyclesCtx =
      cycles?.enabled
        ? {
            today: cycles.today,
            hers: cycles.characters,
            nameOf,
          }
        : null;

    const barCtx = bar?.enabled ? { rewardToday: bar.reward_today } : null;

    const ctx: PlayContext = {
      state: giftState,
      newRewards: hasNewRewards({
        isOpen: giftState?.open ?? false,
        rewardedAt: giftState?.rewarded_at ?? null,
        seenAt: rewardsSeenUpTo(userId),
      }),
      achievementsSeenAt: achievementsSeenUpTo(userId, OF_ALL),
      calendar: calendarCtx,
      schedulePending,
      cycles: cyclesCtx,
      bar: barCtx,
    };

    return playCards(ctx);
  }, [bar, characters, cycles, giftState, holidays, profile, schedule, seenVersion, userId]);

  const handlePressCard = useCallback(
    (card: PlayCard) => {
      if (card.id === "gifts") {
        router.push("/play/gifts");
        return;
      }
      if (card.id === "achievements") {
        router.push("/play/achievements");
        return;
      }
      if (card.id === "calendar") {
        router.push("/play/calendar");
        return;
      }
      if (card.id === "cycles") {
        router.push("/play/cycles");
        return;
      }
      if (card.id === "bar") {
        const origin = getActiveServerOrigin();
        if (appMode === "remote" && origin) {
          void WebBrowser.openBrowserAsync(`${origin}/play/bar`).catch(() => {
            Alert.alert("无法打开 VA-283", "请在浏览器中访问自托管服务器的 /play/bar 页面。");
          });
        } else {
          Alert.alert("VA-283 酒吧", "当前模式下请通过已连接的自托管服务器网页端体验酒吧玩法。");
        }
      }
    },
    [appMode, router],
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.play.title}</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadPlay(true)}
            tintColor={mutedFg}
          />
        }
      >
        {cards.map((card, index) => {
          const Icon = CARD_ICONS[card.id];
          const isPrimary = index === 0;
          return (
            <Pressable
              key={card.id}
              onPress={() => handlePressCard(card)}
              accessibilityRole="button"
              accessibilityLabel={
                card.hasDot
                  ? `${card.name}，${card.dotLabel}${card.status ? `，${card.status}` : ""}`
                  : card.status
                    ? `${card.name}，${card.status}`
                    : card.name
              }
              style={({ pressed }) => [
                styles.card,
                isPrimary
                  ? {
                      backgroundColor: muted,
                      opacity: pressed ? 0.78 : 1,
                    }
                  : {
                      backgroundColor: pressed ? muted : bg,
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: border,
                    },
              ]}
            >
              <View
                style={[
                  styles.iconBadge,
                  { backgroundColor: isPrimary ? bg : muted },
                ]}
              >
                <Icon size={20} color={fg} />
              </View>

              <View style={styles.cardBody}>
                <View style={styles.titleRow}>
                  <Text style={[styles.cardTitle, { color: fg }]} numberOfLines={1}>
                    {card.name}
                  </Text>
                  {card.hasDot ? (
                    <View
                      style={[styles.dot, { backgroundColor: fg }]}
                      accessibilityLabel={card.dotLabel}
                    />
                  ) : null}
                </View>
                <Text
                  style={[styles.cardStatus, { color: mutedFg }]}
                  numberOfLines={1}
                >
                  {card.status || " "}
                </Text>
              </View>

              <ChevronRight size={16} color={mutedFg} />
            </Pressable>
          );
        })}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 22,
    fontWeight: "700",
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 20,
    paddingBottom: 32,
    gap: 12,
  },
  card: {
    minHeight: 72,
    borderRadius: 16,
    padding: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  iconBadge: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  cardBody: {
    flex: 1,
    gap: 3,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  cardTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  cardStatus: {
    fontSize: 12,
    lineHeight: 16,
    minHeight: 16,
  },
});
