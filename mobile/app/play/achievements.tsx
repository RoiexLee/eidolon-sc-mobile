import { copy } from "@/i18n";
import { getAccount } from "@/lib/api";
import {
  achievementRow,
  achievementsSeenUpTo,
  keepAchievementsSeenUpTo,
  latestUnlock,
  OF_ALL,
  unseenRows,
  type Achievement,
} from "@/lib/achievements";
import { getGiftState, type GiftState } from "@/lib/gifts";
import { emitAppEvent } from "@mobile/runtime/appEvents";
import { LOCAL_USER_ID } from "@mobile/runtime/storage";
import { useFocusEffect, useRouter } from "expo-router";
import { ChevronLeft, Trophy } from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export default function AchievementsScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();

  const [userId, setUserId] = useState<string>(LOCAL_USER_ID);
  const [state, setState] = useState<GiftState | null>(null);
  const [seenAtOnEnter, setSeenAtOnEnter] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latestRef = useRef<{ userId: string; at: string | null }>({
    userId: LOCAL_USER_ID,
    at: null,
  });

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const loadData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    setError(null);
    try {
      const [accRes, stateRes] = await Promise.allSettled([getAccount(), getGiftState()]);
      const uid = accRes.status === "fulfilled" ? accRes.value.id : LOCAL_USER_ID;
      setUserId(uid);
      setSeenAtOnEnter((prev) => prev ?? achievementsSeenUpTo(uid, OF_ALL));

      if (stateRes.status === "fulfilled") {
        setState(stateRes.value);
        const achievements = stateRes.value.achievements ?? [];
        latestRef.current = {
          userId: uid,
          at: latestUnlock({ achievements }),
        };
      } else {
        setError(
          stateRes.reason instanceof Error ? stateRes.reason.message : "读取成就进度失败",
        );
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadData(false);
      return () => {
        const { userId: uid, at } = latestRef.current;
        if (at) {
          keepAchievementsSeenUpTo(uid, OF_ALL, at);
          emitAppEvent("achievements");
        }
      };
    }, [loadData]),
  );

  useEffect(() => {
    return () => {
      const { userId: uid, at } = latestRef.current;
      if (at) {
        keepAchievementsSeenUpTo(uid, OF_ALL, at);
        emitAppEvent("achievements");
      }
    };
  }, []);

  const achievements: Achievement[] = useMemo(
    () => state?.achievements ?? [],
    [state?.achievements],
  );
  const unseenSet = useMemo(
    () => unseenRows({ achievements }, seenAtOnEnter),
    [achievements, seenAtOnEnter],
  );
  const rows = useMemo(() => achievements.map(achievementRow), [achievements]);

  const handleBack = useCallback(() => {
    const { userId: uid, at } = latestRef.current;
    if (at) {
      keepAchievementsSeenUpTo(uid, OF_ALL, at);
      emitAppEvent("achievements");
    }
    router.back();
  }, [router]);

  // Keep userId reference clean if needed for accessibility/state
  void userId;

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Pressable
          onPress={handleBack}
          accessibilityRole="button"
          accessibilityLabel={copy.common.back}
          style={styles.backBtn}
        >
          <ChevronLeft size={22} color={fg} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: fg }]}>
          {copy.play.cards.achievements.name}
        </Text>
        <View style={styles.headerSpacer} />
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : error && !state ? (
        <View style={styles.center}>
          <Text style={[styles.emptySub, { color: danger }]}>{error}</Text>
          <Pressable
            onPress={() => void loadData(true)}
            style={({ pressed }) => [
              styles.outlineBtn,
              { borderColor: border, backgroundColor: pressed ? muted : bg },
            ]}
          >
            <Text style={[styles.outlineBtnText, { color: fg }]}>重试</Text>
          </Pressable>
        </View>
      ) : !state || !state.open || state.achievements === null ? (
        <View style={styles.center}>
          <Trophy size={32} color={mutedFg} />
          <Text style={[styles.emptyTitle, { color: fg }]}>{copy.play.closed.title}</Text>
          <Text style={[styles.emptySub, { color: mutedFg }]}>
            {copy.play.closed.description}
          </Text>
        </View>
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadData(true)}
              tintColor={mutedFg}
            />
          }
        >
          {rows.map((row, idx) => {
            const isUnseen = unseenSet.has(row.id);
            const unlockedCount = row.stages.filter(Boolean).length;
            return (
              <View
                key={row.id}
                style={[
                  styles.row,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: border,
                  },
                ]}
              >
                <View style={styles.topLine}>
                  <View style={styles.nameWrap}>
                    <Text style={[styles.name, { color: fg }]}>{row.name}</Text>
                    {isUnseen ? (
                      <View
                        style={[styles.unseenDot, { backgroundColor: fg }]}
                        accessibilityLabel={copy.achievements.unseen}
                      />
                    ) : null}
                  </View>

                  <View
                    style={styles.stagesRow}
                    accessibilityLabel={copy.achievements.stagesLabel(
                      unlockedCount,
                      row.stages.length,
                    )}
                  >
                    {row.stages.map((unlocked, stageIdx) => (
                      <View
                        key={stageIdx}
                        style={[
                          styles.stageDot,
                          unlocked
                            ? { backgroundColor: fg, borderColor: fg }
                            : { backgroundColor: "transparent", borderColor: mutedFg },
                        ]}
                      />
                    ))}
                  </View>
                </View>

                <View style={styles.bottomLine}>
                  <Text
                    style={[
                      styles.progressText,
                      { color: row.isAllUnlocked ? fg : mutedFg },
                    ]}
                  >
                    {row.progress}
                  </Text>
                  {row.reward ? (
                    <Text style={[styles.rewardText, { color: mutedFg }]}>{row.reward}</Text>
                  ) : null}
                </View>
              </View>
            );
          })}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  header: {
    height: 52,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  headerSpacer: {
    width: 44,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  emptySub: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
  },
  outlineBtn: {
    marginTop: 6,
    minHeight: 44,
    paddingHorizontal: 18,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingVertical: 8,
    paddingBottom: 36,
  },
  row: {
    paddingVertical: 16,
    gap: 8,
  },
  topLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  nameWrap: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
  },
  name: {
    fontSize: 15,
    fontWeight: "600",
  },
  unseenDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  stagesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  stageDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  bottomLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  progressText: {
    fontSize: 13,
    fontVariant: ["tabular-nums"],
  },
  rewardText: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
});
