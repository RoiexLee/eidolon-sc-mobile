import { copy } from "@/i18n";
import {
  COMMENT_LENGTH,
  commentOnMoment,
  deleteMomentComment,
  getAccount,
  getMoments,
  likeMoment,
  listCharacters,
  type Account,
  type Character,
  type Moment,
  type WeatherKind,
} from "@/lib/api";
import { loadAppearance, withAppearance } from "@/lib/appearance";
import { subscribeAppEvent } from "@mobile/runtime/appEvents";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { getAppMode, LOCAL_USER_ID } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import {
  Aperture,
  Cloud,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Heart,
  MapPin,
  MessageCircle,
  SendHorizontal,
  Sun,
  Trash2,
  X,
} from "lucide-react-native";
import type { ComponentType } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type WeatherIcon = ComponentType<{ size?: number; color?: string }>;

const WEATHER_ICONS: Record<WeatherKind, WeatherIcon> = {
  clear: Sun,
  cloudy: CloudSun,
  overcast: Cloud,
  fog: CloudFog,
  rain: CloudRain,
  snow: CloudSnow,
  thunder: CloudLightning,
};

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

function formatPostedTime(postedAt: string, now: Date): string {
  const t = copy.moments;
  const at = new Date(postedAt);
  if (Number.isNaN(at.getTime())) return "";
  const elapsed = now.getTime() - at.getTime();
  if (elapsed < MINUTE_MS) return t.justNow;
  if (elapsed < HOUR_MS) return t.minutesAgo(Math.floor(elapsed / MINUTE_MS));
  if (elapsed < 24 * HOUR_MS) return t.hoursAgo(Math.floor(elapsed / HOUR_MS));
  const dayOf = (d: Date) =>
    Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / (24 * HOUR_MS);
  const days = dayOf(now) - dayOf(at);
  return days <= 1 ? t.yesterday : t.daysAgo(days);
}

function codePointLen(text: string): number {
  return Array.from(text.trim()).length;
}

export default function MomentsScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const appMode = getAppMode();

  const [account, setAccount] = useState<Account | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [moments, setMoments] = useState<Moment[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<"local" | "off_by_deployer" | "off_by_user" | null>(
    appMode === "local" ? "local" : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [commentingId, setCommentingId] = useState<number | null>(null);
  const [commentText, setCommentText] = useState("");
  const [submittingId, setSubmittingId] = useState<number | null>(null);
  const [viewerImageUrl, setViewerImageUrl] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const loadData = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      setError(null);

      if (appMode === "local") {
        setUnavailableReason("local");
        setMoments([]);
        setLoading(false);
        setRefreshing(false);
        return;
      }

      try {
        const [acc, chars] = await Promise.all([getAccount(), listCharacters()]);
        setAccount(acc);
        const app = loadAppearance(acc.id);
        setCharacters(withAppearance(chars, app));

        if (acc.moments === null) {
          setUnavailableReason("off_by_deployer");
          setMoments([]);
          return;
        }
        if (acc.moments === false) {
          setUnavailableReason("off_by_user");
          setMoments([]);
          return;
        }

        setUnavailableReason(null);
        const list = await getMoments();
        setMoments(list);
      } catch (e) {
        setError(e instanceof Error ? e.message : "读取朋友圈失败");
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [appMode],
  );

  useFocusEffect(
    useCallback(() => {
      void loadData(false);
    }, [loadData]),
  );

  useEffect(() => {
    const unsubs = [
      subscribeAppEvent("appearance", () => {
        const uid = account?.id ?? LOCAL_USER_ID;
        setCharacters((prev) => withAppearance(prev, loadAppearance(uid)));
      }),
      subscribeAppEvent("account", () => void loadData(false)),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [account?.id, loadData]);

  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);
  const nameOf = useCallback((id: string) => charById.get(id)?.name ?? id, [charById]);

  const handleToggleLike = useCallback(async (moment: Moment) => {
    const nextLiked = !moment.producer_liked;
    setMoments((prev) =>
      prev.map((m) => (m.id === moment.id ? { ...m, producer_liked: nextLiked } : m)),
    );
    try {
      await likeMoment(moment.id, nextLiked);
    } catch (e) {
      setMoments((prev) =>
        prev.map((m) => (m.id === moment.id ? { ...m, producer_liked: !nextLiked } : m)),
      );
      Alert.alert("操作失败", e instanceof Error ? e.message : "点赞失败，请重试");
    }
  }, []);

  const handleSendComment = useCallback(
    async (moment: Moment) => {
      const trimmed = commentText.trim();
      const len = codePointLen(trimmed);
      if (len < 1 || len > COMMENT_LENGTH || submittingId !== null) return;
      setSubmittingId(moment.id);
      try {
        const saved = await commentOnMoment(moment.id, trimmed);
        setMoments((prev) =>
          prev.map((m) => (m.id === moment.id ? { ...m, producer_comment: saved } : m)),
        );
        setCommentingId(null);
        setCommentText("");
      } catch (e) {
        Alert.alert("评论失败", e instanceof Error ? e.message : "请稍后再试");
      } finally {
        setSubmittingId(null);
      }
    },
    [commentText, submittingId],
  );

  const handleDeleteComment = useCallback((moment: Moment) => {
    Alert.alert(copy.moments.uncomment.title, copy.moments.uncomment.description, [
      { text: copy.common.cancel, style: "cancel" },
      {
        text: copy.moments.uncomment.confirm,
        style: "destructive",
        onPress: () => {
          void (async () => {
            try {
              await deleteMomentComment(moment.id);
              setMoments((prev) =>
                prev.map((m) =>
                  m.id === moment.id ? { ...m, producer_comment: null, reply: null } : m,
                ),
              );
            } catch (e) {
              Alert.alert("删除失败", e instanceof Error ? e.message : "请稍后再试");
            }
          })();
        },
      },
    ]);
  }, []);

  const viewerSource = useMemo(
    () => (viewerImageUrl ? resolveMediaSource(viewerImageUrl) : undefined),
    [viewerImageUrl],
  );

  const renderMoment = useCallback(
    ({ item }: { item: Moment }) => {
      const character = charById.get(item.character_id);
      const herName = character?.name ?? item.character_id;
      const avatarSource = resolveMediaSource(character?.avatar_url);
      const photoSource = resolveMediaSource(item.image);
      const now = new Date();
      const WeatherComp = item.weather ? WEATHER_ICONS[item.weather.kind] : null;
      const likers = [
        ...(item.producer_liked ? [copy.moments.producer] : []),
        ...item.likes.map(nameOf),
      ];
      const hasReactions =
        likers.length > 0 ||
        item.comments.length > 0 ||
        item.producer_comment !== null;
      const isCommenting = commentingId === item.id;
      const commentLen = codePointLen(commentText);
      const canSend = commentLen >= 1 && commentLen <= COMMENT_LENGTH;

      return (
        <View style={[styles.postRow, { borderBottomColor: border }]}>
          {avatarSource ? (
            <Image
              source={avatarSource}
              cachePolicy={mediaCachePolicy(avatarSource)}
              contentFit="cover"
              style={[styles.avatar, { backgroundColor: muted }]}
            />
          ) : (
            <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: muted }]}>
              <Text style={[styles.avatarInitial, { color: fg }]}>{herName.slice(0, 1)}</Text>
            </View>
          )}

          <View style={styles.postBody}>
            <Text style={[styles.herName, { color: fg }]}>{herName}</Text>

            <View style={styles.textBlock}>
              <Text style={[styles.jaText, { color: fg }]}>{item.ja}</Text>
              <Text style={[styles.zhText, { color: mutedFg }]}>{item.zh}</Text>
            </View>

            {photoSource && item.image ? (
              <Pressable
                onPress={() => setViewerImageUrl(item.image)}
                accessibilityRole="button"
                accessibilityLabel={copy.moments.picture.open}
                style={styles.photoWrap}
              >
                <Image
                  source={photoSource}
                  cachePolicy={mediaCachePolicy(photoSource)}
                  contentFit="cover"
                  style={[styles.photo, { backgroundColor: muted }]}
                />
              </Pressable>
            ) : null}

            <View style={styles.metaBar}>
              <View style={styles.metaLeft}>
                <Text style={[styles.metaText, { color: mutedFg }]}>
                  {formatPostedTime(item.posted_at, now)}
                </Text>
                {item.place ? (
                  <Pressable
                    onPress={() => void Linking.openURL(item.place!.map).catch(() => {})}
                    style={styles.metaChip}
                  >
                    <MapPin size={11} color={mutedFg} />
                    <Text style={[styles.metaText, { color: mutedFg }]} numberOfLines={1}>
                      {item.place.name}
                    </Text>
                  </Pressable>
                ) : null}
                {item.weather && WeatherComp ? (
                  <View style={styles.metaChip}>
                    <WeatherComp size={12} color={mutedFg} />
                    <Text style={[styles.metaText, { color: mutedFg }]}>
                      {item.weather.temperature}°
                    </Text>
                  </View>
                ) : null}
              </View>

              <View style={styles.actionBtns}>
                <Pressable
                  onPress={() => void handleToggleLike(item)}
                  accessibilityRole="button"
                  accessibilityLabel={
                    item.producer_liked ? copy.moments.actions.unlike : copy.moments.actions.like
                  }
                  style={({ pressed }) => [
                    styles.iconBtn,
                    { backgroundColor: pressed ? muted : "transparent" },
                  ]}
                >
                  <Heart
                    size={17}
                    color={item.producer_liked ? danger : mutedFg}
                    fill={item.producer_liked ? danger : "none"}
                  />
                </Pressable>

                {item.producer_comment ? (
                  <Pressable
                    onPress={() => handleDeleteComment(item)}
                    accessibilityRole="button"
                    accessibilityLabel={copy.moments.actions.uncomment}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      { backgroundColor: pressed ? muted : "transparent" },
                    ]}
                  >
                    <Trash2 size={16} color={mutedFg} />
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={() => {
                      if (isCommenting) {
                        setCommentingId(null);
                        setCommentText("");
                      } else {
                        setCommentingId(item.id);
                        setCommentText("");
                      }
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={copy.moments.actions.comment}
                    style={({ pressed }) => [
                      styles.iconBtn,
                      { backgroundColor: pressed ? muted : "transparent" },
                    ]}
                  >
                    <MessageCircle size={17} color={isCommenting ? fg : mutedFg} />
                  </Pressable>
                )}
              </View>
            </View>

            {hasReactions ? (
              <View style={[styles.reactionsBox, { backgroundColor: muted }]}>
                {likers.length > 0 ? (
                  <View
                    style={[
                      styles.likersRow,
                      (item.comments.length > 0 || item.producer_comment) && {
                        borderBottomWidth: StyleSheet.hairlineWidth,
                        borderBottomColor: border,
                        paddingBottom: 6,
                        marginBottom: 6,
                      },
                    ]}
                  >
                    <Heart size={12} color={mutedFg} style={styles.likersIcon} />
                    <Text style={[styles.likersText, { color: mutedFg }]}>
                      {likers.join(copy.moments.likersSeparator)}
                    </Text>
                  </View>
                ) : null}

                <View style={styles.commentsStack}>
                  {item.comments.map((c, idx) => (
                    <View key={`${c.character_id}-${idx}`} style={styles.commentLine}>
                      <Text style={[styles.commentJa, { color: fg }]}>
                        <Text style={styles.commentBy}>
                          {copy.moments.commentedBy(nameOf(c.character_id))}
                        </Text>
                        {c.ja}
                      </Text>
                      <Text style={[styles.commentZh, { color: mutedFg }]}>{c.zh}</Text>
                    </View>
                  ))}

                  {item.producer_comment ? (
                    <View style={styles.commentLine}>
                      <Text style={[styles.commentJa, { color: fg }]}>
                        <Text style={styles.commentBy}>
                          {copy.moments.commentedBy(copy.moments.producer)}
                        </Text>
                        {item.producer_comment.text}
                      </Text>
                    </View>
                  ) : null}

                  {item.producer_comment && item.reply ? (
                    <View style={styles.commentLine}>
                      <Text style={[styles.commentJa, { color: fg }]}>
                        <Text style={styles.commentBy}>
                          {copy.moments.repliedBy(herName)}
                        </Text>
                        {item.reply.ja}
                      </Text>
                      <Text style={[styles.commentZh, { color: mutedFg }]}>
                        {item.reply.zh}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            ) : null}

            {isCommenting ? (
              <View style={styles.commentInputRow}>
                <TextInput
                  value={commentText}
                  onChangeText={setCommentText}
                  placeholder={copy.moments.commentBox.placeholder(herName)}
                  placeholderTextColor={mutedFg}
                  maxLength={COMMENT_LENGTH + 20}
                  autoFocus
                  style={[
                    styles.commentInput,
                    { backgroundColor: muted, color: fg, borderColor: border },
                  ]}
                />
                <Pressable
                  disabled={!canSend || submittingId === item.id}
                  onPress={() => void handleSendComment(item)}
                  accessibilityRole="button"
                  accessibilityLabel={copy.moments.commentBox.send}
                  style={({ pressed }) => [
                    styles.sendBtn,
                    {
                      backgroundColor: canSend ? fg : muted,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  {submittingId === item.id ? (
                    <ActivityIndicator size="small" color={bg} />
                  ) : (
                    <SendHorizontal size={16} color={canSend ? bg : mutedFg} />
                  )}
                </Pressable>
              </View>
            ) : null}
          </View>
        </View>
      );
    },
    [
      bg,
      border,
      charById,
      commentText,
      commentingId,
      danger,
      fg,
      handleDeleteComment,
      handleSendComment,
      handleToggleLike,
      muted,
      mutedFg,
      nameOf,
      submittingId,
    ],
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.moments.title}</Text>
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : unavailableReason ? (
        <View style={styles.center}>
          <Aperture size={32} color={mutedFg} />
          <Text style={[styles.emptyTitle, { color: fg }]}>
            {unavailableReason === "local"
              ? "纯本地模式未开启朋友圈"
              : unavailableReason === "off_by_user"
                ? "朋友圈已关闭"
                : "服务器未开启朋友圈"}
          </Text>
          <Text style={[styles.emptySub, { color: mutedFg }]}>
            {unavailableReason === "local"
              ? "朋友圈由自托管服务器后台定时生成，连接自托管服务器后即可查看她们的近 30 天动态。"
              : unavailableReason === "off_by_user"
                ? "你已关闭朋友圈开关，重新开启后她们会继续在这里发动态。"
                : "当前服务器部署者尚未启用朋友圈功能。"}
          </Text>
          {unavailableReason === "off_by_user" ? (
            <Pressable
              onPress={() => router.push("/settings/moments")}
              style={({ pressed }) => [
                styles.outlineBtn,
                { borderColor: border, backgroundColor: pressed ? muted : bg },
              ]}
            >
              <Text style={[styles.outlineBtnText, { color: fg }]}>前往设置开启</Text>
            </Pressable>
          ) : null}
        </View>
      ) : error ? (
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
      ) : (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === "ios" ? "padding" : undefined}
        >
          <FlatList
            data={moments}
            keyExtractor={(item) => String(item.id)}
            renderItem={renderMoment}
            keyboardShouldPersistTaps="handled"
            refreshControl={
              <RefreshControl
                refreshing={refreshing}
                onRefresh={() => void loadData(true)}
                tintColor={mutedFg}
              />
            }
            ListEmptyComponent={
              <View style={styles.emptyWrap}>
                <Text style={[styles.emptySub, { color: mutedFg }]}>{copy.moments.empty}</Text>
              </View>
            }
            contentContainerStyle={moments.length === 0 ? styles.emptyContainer : styles.listContent}
          />
        </KeyboardAvoidingView>
      )}

      <Modal
        visible={viewerImageUrl !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setViewerImageUrl(null)}
      >
        <Pressable
          style={styles.viewerBackdrop}
          onPress={() => setViewerImageUrl(null)}
        >
          <Pressable
            onPress={() => setViewerImageUrl(null)}
            accessibilityRole="button"
            accessibilityLabel={copy.common.close}
            style={styles.viewerClose}
          >
            <X size={24} color="#ffffff" />
          </Pressable>
          {viewerSource ? (
            <Image
              source={viewerSource}
              cachePolicy={mediaCachePolicy(viewerSource)}
              contentFit="contain"
              style={styles.viewerImage}
            />
          ) : null}
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  flex: {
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
    lineHeight: 20,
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
  listContent: {
    paddingBottom: 32,
  },
  emptyContainer: {
    flexGrow: 1,
  },
  emptyWrap: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 64,
  },
  postRow: {
    flexDirection: "row",
    paddingHorizontal: 16,
    paddingVertical: 16,
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  avatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
  },
  avatarFallback: {
    alignItems: "center",
    justifyContent: "center",
  },
  avatarInitial: {
    fontSize: 16,
    fontWeight: "600",
  },
  postBody: {
    flex: 1,
    gap: 8,
  },
  herName: {
    fontSize: 15,
    fontWeight: "600",
  },
  textBlock: {
    gap: 3,
  },
  jaText: {
    fontSize: 16,
    lineHeight: 23,
  },
  zhText: {
    fontSize: 12,
    lineHeight: 18,
  },
  photoWrap: {
    alignSelf: "flex-start",
    borderRadius: 12,
    overflow: "hidden",
  },
  photo: {
    width: 220,
    height: 220,
    borderRadius: 12,
  },
  metaBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  metaLeft: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 10,
  },
  metaChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  metaText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  actionBtns: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  iconBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
  },
  reactionsBox: {
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  likersRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  likersIcon: {
    marginTop: 3,
  },
  likersText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
  },
  commentsStack: {
    gap: 8,
  },
  commentLine: {
    gap: 2,
  },
  commentBy: {
    fontWeight: "600",
  },
  commentJa: {
    fontSize: 14,
    lineHeight: 20,
  },
  commentZh: {
    fontSize: 12,
    lineHeight: 17,
  },
  commentInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 2,
  },
  commentInput: {
    flex: 1,
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  sendBtn: {
    width: 44,
    height: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  viewerBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.94)",
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  viewerClose: {
    position: "absolute",
    top: 52,
    right: 20,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255, 255, 255, 0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  viewerImage: {
    width: "100%",
    height: "80%",
  },
});
