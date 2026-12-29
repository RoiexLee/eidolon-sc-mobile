import { copy } from "@/i18n";
import {
  listCharacters,
  listLatestConversations,
  type Character,
  type LatestConversation,
} from "@/lib/api";
import { matchesSearch } from "@/lib/characterSearch";
import { eventText } from "@/lib/conversationEvents";
import { dayOf, previewOf, type Preview } from "@/lib/conversationList";
import { imageColorScale } from "@/lib/imageColor";
import { getActiveBearerToken, getActiveServerOrigin } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import { Camera, Search, X } from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type RowItem = {
  character: Character;
  latest: LatestConversation | undefined;
  preview: Preview | null;
  isUnseen: boolean;
};

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

function resolveMediaSource(
  url: string | null | undefined,
): { uri: string; headers?: Record<string, string> } | undefined {
  if (!url) return undefined;
  const origin = getActiveServerOrigin();
  const token = getActiveBearerToken();
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url);
      if (origin && parsed.origin === origin && parsed.pathname.startsWith("/api/") && token) {
        return { uri: url, headers: { Authorization: `Bearer ${token}` } };
      }
    } catch {
      return undefined;
    }
    return { uri: url };
  }
  if (!origin) return undefined;
  const path = url.startsWith("/") ? url : `/${url}`;
  const uri = `${origin}${path}`;
  if (path.startsWith("/api/") && token) {
    return { uri, headers: { Authorization: `Bearer ${token}` } };
  }
  return { uri };
}

function formatListTime(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const listCopy = copy.conversationList;
  switch (dayOf(at, now)) {
    case "today":
      return `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    case "yesterday":
      return listCopy.yesterday;
    case "thisYear":
      return listCopy.monthDay(String(at.getMonth() + 1), String(at.getDate()));
    case "earlier":
      return listCopy.fullDate(
        String(at.getFullYear()),
        String(at.getMonth() + 1),
        String(at.getDate()),
      );
  }
}

function formatPreviewLine(preview: Preview | null, character: Character): { text: string; photo: boolean } {
  if (!preview) {
    return { text: character.intro || "", photo: false };
  }
  if (preview.from === null) {
    return { text: "", photo: false };
  }
  if (preview.from === "event") {
    return { text: eventText(preview, character.name), photo: false };
  }
  if (preview.from === "you") {
    return { text: `你：${preview.text}`, photo: false };
  }
  return { text: preview.text, photo: "photo" in preview ? Boolean(preview.photo) : false };
}

export default function ConversationsScreen() {
  const isDark = useColorScheme() === "dark";
  const mode = isDark ? "dark" : "light";
  const router = useRouter();

  const [characters, setCharacters] = useState<Character[]>([]);
  const [latestMap, setLatestMap] = useState<Record<string, LatestConversation>>({});
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const fetchData = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    setError(null);
    try {
      const [chars, latestList] = await Promise.all([
        listCharacters(),
        listLatestConversations(),
      ]);
      const byChar: Record<string, LatestConversation> = {};
      for (const item of latestList) {
        byChar[item.character_id] = item;
      }
      setCharacters(chars);
      setLatestMap(byChar);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载对话列表失败");
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void fetchData(false);
    }, [fetchData]),
  );

  const rows = useMemo<RowItem[]>(() => {
    return characters
      .filter((c) => matchesSearch(c, query))
      .map((character, index) => {
        const latest = latestMap[character.id];
        const preview = previewOf(latest);
        const at = preview ? Date.parse(preview.at) : -Infinity;
        return {
          row: {
            character,
            latest,
            preview,
            isUnseen: latest?.unseen_reach_out === true,
          },
          at,
          index,
        };
      })
      .sort((a, b) => (a.at === b.at ? a.index - b.index : b.at > a.at ? 1 : -1))
      .map(({ row }) => row);
  }, [characters, latestMap, query]);

  const now = new Date();

  const renderItem = useCallback(
    ({ item }: { item: RowItem }) => {
      const { character, preview, isUnseen } = item;
      const scale = safeScale(character.color);
      const avatarSource = resolveMediaSource(character.avatar_url);
      const { text: previewText, photo } = formatPreviewLine(preview, character);
      const timeLabel = preview ? formatListTime(preview.at, now) : "";

      return (
        <Pressable
          onPress={() =>
            router.push({
              pathname: "/conversation/[characterId]",
              params: { characterId: character.id },
            })
          }
          style={({ pressed }) => [
            styles.row,
            { backgroundColor: pressed ? muted : bg },
          ]}
        >
          <View style={[styles.avatarWrap, { backgroundColor: scale.wall[mode] }]}>
            {avatarSource ? (
              <Image
                source={avatarSource}
                style={styles.avatarImg}
                contentFit="cover"
                cachePolicy={avatarSource.headers ? "none" : "memory-disk"}
              />
            ) : (
              <Text style={[styles.avatarFallback, { color: fg }]}>
                {character.short_name?.slice(0, 1) || character.name.slice(0, 1)}
              </Text>
            )}
          </View>

          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <Text style={[styles.rowName, { color: fg }]} numberOfLines={1}>
                {character.name}
              </Text>
              <View style={styles.metaRight}>
                {isUnseen ? (
                  <View
                    accessibilityLabel="有没看过的搭话"
                    style={[styles.unseenDot, { backgroundColor: scale.mark[mode] }]}
                  />
                ) : null}
                {timeLabel ? (
                  <Text style={[styles.rowTime, { color: mutedFg }]}>{timeLabel}</Text>
                ) : null}
              </View>
            </View>

            <View style={styles.previewRow}>
              {photo ? <Camera size={13} color={mutedFg} style={styles.photoIcon} /> : null}
              <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
                {previewText || "开始对话"}
              </Text>
            </View>
          </View>
        </Pressable>
      );
    },
    [bg, fg, mode, muted, mutedFg, now, router],
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={styles.header}>
        <Text style={[styles.listTitle, { color: fg }]}>对话</Text>
        <View style={[styles.searchBox, { backgroundColor: muted }]}>
          <Search size={16} color={mutedFg} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索名字或组合"
            placeholderTextColor={mutedFg}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={[styles.searchInput, { color: fg }]}
          />
          {query.length > 0 ? (
            <Pressable
              onPress={() => setQuery("")}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="清除搜索"
            >
              <X size={16} color={mutedFg} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {error ? (
        <View style={[styles.errorBar, { borderBottomColor: border }]}>
          <Text style={[styles.errorText, { color: danger }]}>{error}</Text>
          <Pressable onPress={() => void fetchData(true)}>
            <Text style={[styles.retryLink, { color: fg }]}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {loading && characters.length === 0 ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(item) => item.character.id}
          renderItem={renderItem}
          keyboardDismissMode="on-drag"
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void fetchData(true)}
              tintColor={fg}
            />
          }
          ListEmptyComponent={
            <View style={styles.centerState}>
              <Text style={[styles.emptyText, { color: mutedFg }]}>
                {query.trim() ? "没有找到这位偶像" : "还没有可对话的角色"}
              </Text>
            </View>
          }
          contentContainerStyle={rows.length === 0 ? styles.emptyContainer : styles.listContent}
        />
      )}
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
    paddingBottom: 10,
    gap: 10,
  },
  listTitle: {
    fontSize: 20,
    fontWeight: "700",
  },
  searchBox: {
    height: 38,
    borderRadius: 10,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    paddingVertical: 0,
  },
  errorBar: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
  },
  retryLink: {
    fontSize: 13,
    fontWeight: "600",
  },
  listContent: {
    paddingBottom: 12,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 48,
  },
  emptyText: {
    fontSize: 14,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  avatarWrap: {
    width: 56,
    height: 56,
    borderRadius: 28,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  avatarImg: {
    width: 56,
    height: 56,
  },
  avatarFallback: {
    fontSize: 18,
    fontWeight: "600",
  },
  rowBody: {
    flex: 1,
    gap: 4,
    justifyContent: "center",
  },
  rowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowName: {
    flex: 1,
    fontSize: 15,
    fontWeight: "600",
  },
  metaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  unseenDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  rowTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  photoIcon: {
    marginTop: 1,
  },
  rowPreview: {
    flex: 1,
    fontSize: 13,
  },
});
