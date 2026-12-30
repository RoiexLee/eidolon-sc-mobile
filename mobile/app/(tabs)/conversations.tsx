import { copy } from "@/i18n";
import {
  keepReadUpTo,
  listAnnouncements,
  newestPublished,
  readUpTo,
  unread as unreadAnnouncementsOf,
  type Announcement,
} from "@/lib/announcements";
import {
  deleteLetter,
  getAccount,
  getLetter,
  listCharacters,
  listLatestConversations,
  listLetters,
  markLetterRead,
  type Account,
  type Character,
  type EventKind,
  type LatestConversation,
} from "@/lib/api";
import { loadAppearance, withAppearance, type Appearance } from "@/lib/appearance";
import { eventText } from "@/lib/conversationEvents";
import {
  arrange,
  dayOf,
  previewOf,
  unitsOf,
  type ListRow,
  type Preview,
} from "@/lib/conversationList";
import { imageColorScale } from "@/lib/imageColor";
import {
  groupLetters,
  hasUnread as hasUnreadLetters,
  letterDay,
  letterMonth,
  showsLetterButton,
  unreadFrom,
  type Letter,
  type LetterSummary,
} from "@/lib/letter";
import {
  keepListPreferences,
  listPreferences,
  NO_PREFERENCES,
  pin,
  setShown,
  showAll,
  unpin,
  type ListPreferences,
} from "@/lib/listPreferences";
import {
  getServiceStatus,
  STATUS_REFRESH_MS,
  worst,
  type ServiceStatus,
} from "@/lib/serviceStatus";
import { CharacterAvatar } from "@mobile/components/CharacterAvatar";
import { emitAppEvent, subscribeAppEvent } from "@mobile/runtime/appEvents";
import * as Haptics from "expo-haptics";
import { useFocusEffect, useRouter } from "expo-router";
import {
  Activity,
  Bell,
  Camera,
  Check,
  CloudDrizzle,
  Eye,
  EyeOff,
  Gift,
  ListFilter,
  Mail,
  MessageCircleOff,
  Minus,
  PhoneOff,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

const t = copy.conversationList;
const letterCopy = copy.letter;

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

function formatListTime(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  switch (dayOf(at, now)) {
    case "today":
      return `${at.getHours()}:${String(at.getMinutes()).padStart(2, "0")}`;
    case "yesterday":
      return t.yesterday;
    case "thisYear":
      return t.monthDay(String(at.getMonth() + 1), String(at.getDate()));
    case "earlier":
      return t.fullDate(
        String(at.getFullYear()),
        String(at.getMonth() + 1),
        String(at.getDate()),
      );
  }
}

function formatPublishedDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return t.fullDate(String(d.getFullYear()), String(d.getMonth() + 1), String(d.getDate()));
}

function cleanAnnouncementBody(body: string): string {
  return body
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function EventPreviewIcon({ kind, color }: { kind: EventKind; color: string }) {
  switch (kind) {
    case "hung_up":
      return <PhoneOff size={13} color={color} style={styles.previewIcon} />;
    case "gift":
      return <Gift size={13} color={color} style={styles.previewIcon} />;
    case "ended":
      return <MessageCircleOff size={13} color={color} style={styles.previewIcon} />;
    case "unwell":
      return <CloudDrizzle size={13} color={color} style={styles.previewIcon} />;
  }
}

function CheckBoxIcon({
  state,
  fg,
  bg,
  border,
}: {
  state: "checked" | "indeterminate" | "unchecked";
  fg: string;
  bg: string;
  border: string;
}) {
  const active = state !== "unchecked";
  return (
    <View
      style={[
        styles.checkbox,
        {
          borderColor: active ? fg : border,
          backgroundColor: active ? fg : "transparent",
        },
      ]}
    >
      {state === "checked" ? (
        <Check size={13} color={bg} strokeWidth={3} />
      ) : state === "indeterminate" ? (
        <Minus size={13} color={bg} strokeWidth={3} />
      ) : null}
    </View>
  );
}

export default function ConversationsScreen() {
  const isDark = useColorScheme() === "dark";
  const mode: "light" | "dark" = isDark ? "dark" : "light";
  const router = useRouter();

  const [account, setAccount] = useState<Account | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [latestMap, setLatestMap] = useState<Record<string, LatestConversation>>({});
  const [appearance, setAppearance] = useState<Appearance>({ scspAvatars: false });
  const [preferences, setPreferences] = useState<ListPreferences>(NO_PREFERENCES);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState<Date>(() => new Date());

  // Header popover / modal states
  const [letters, setLetters] = useState<LetterSummary[]>([]);
  const [lettersOpen, setLettersOpen] = useState(false);
  const [activeLetter, setActiveLetter] = useState<Letter | null>(null);
  const [letterLoading, setLetterLoading] = useState(false);
  const [letterError, setLetterError] = useState<string | null>(null);

  const [serviceStatus, setServiceStatus] = useState<ServiceStatus | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);

  const [announcements, setAnnouncements] = useState<Announcement[] | null>(null);
  const [announcementsFailed, setAnnouncementsFailed] = useState(false);
  const [announcementsOpen, setAnnouncementsOpen] = useState(false);
  const [openedAnnouncements, setOpenedAnnouncements] = useState<Announcement[] | null>(null);
  const [readVersion, setReadVersion] = useState(0);

  // Filter modal & row action sheet
  const [filterOpen, setFilterOpen] = useState(false);
  const [menuRow, setMenuRow] = useState<ListRow<Character> | null>(null);

  const mountedRef = useRef(true);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const cardBg = isDark ? "#141414" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";
  const warning = isDark ? "#fe9a00" : "#e17100";

  const refreshServiceStatus = useCallback(() => {
    getServiceStatus().then(
      (got) => {
        if (mountedRef.current) setServiceStatus(got);
      },
      () => {},
    );
  }, []);

  const refreshAnnouncements = useCallback(() => {
    listAnnouncements().then(
      (list) => {
        if (!mountedRef.current) return;
        setAnnouncements(list);
        setAnnouncementsFailed(false);
      },
      () => {
        if (mountedRef.current) setAnnouncementsFailed(true);
      },
    );
  }, []);

  const fetchData = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      setError(null);
      try {
        const [acc, chars, latestList, letterList] = await Promise.all([
          getAccount(),
          listCharacters(),
          listLatestConversations(),
          listLetters().catch(() => null),
        ]);
        if (!mountedRef.current) return;

        const byChar: Record<string, LatestConversation> = {};
        for (const item of latestList) {
          byChar[item.character_id] = item;
        }
        const knownIds = chars.map((c) => c.id);

        setAccount(acc);
        setCharacters(chars);
        setLatestMap(byChar);
        setAppearance(loadAppearance(acc.id));
        setPreferences(listPreferences(acc.id, knownIds));
        if (letterList !== null) {
          setLetters(letterList);
        }
      } catch (e) {
        if (mountedRef.current) {
          setError(e instanceof Error ? e.message : t.loadFailed);
        }
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
      refreshServiceStatus();
      refreshAnnouncements();
    },
    [refreshAnnouncements, refreshServiceStatus],
  );

  useFocusEffect(
    useCallback(() => {
      setNow(new Date());
      void fetchData(false);
    }, [fetchData]),
  );

  useEffect(() => {
    mountedRef.current = true;
    const minuteTimer = setInterval(() => setNow(new Date()), 60_000);
    const statusTimer = setInterval(refreshServiceStatus, STATUS_REFRESH_MS);

    const unsubAppearance = subscribeAppEvent("appearance", () => {
      setAccount((curr) => {
        if (curr) setAppearance(loadAppearance(curr.id));
        return curr;
      });
    });
    const unsubConversations = subscribeAppEvent("conversations", () => {
      void fetchData(false);
    });
    const unsubAccount = subscribeAppEvent("account", () => {
      void fetchData(false);
    });

    return () => {
      mountedRef.current = false;
      clearInterval(minuteTimer);
      clearInterval(statusTimer);
      unsubAppearance();
      unsubConversations();
      unsubAccount();
    };
  }, [fetchData, refreshServiceStatus]);

  const tidy = useCallback(
    (update: (prev: ListPreferences) => ListPreferences) => {
      setPreferences((prev) => {
        const next = update(prev);
        if (account) {
          keepListPreferences(account.id, next);
          emitAppEvent("conversations");
        }
        return next;
      });
    },
    [account],
  );

  const displayedCharacters = useMemo(
    () => withAppearance(characters, appearance),
    [appearance, characters],
  );

  const characterById = useMemo(
    () => new Map(displayedCharacters.map((c) => [c.id, c])),
    [displayedCharacters],
  );

  const unreadLetterSet = useMemo(() => unreadFrom(letters), [letters]);

  const arranged = useMemo(
    () =>
      arrange(displayedCharacters, latestMap, {
        preferences,
        query,
        unreadLetters: unreadLetterSet,
      }),
    [displayedCharacters, latestMap, preferences, query, unreadLetterSet],
  );

  const unitGroups = useMemo(
    () => unitsOf(displayedCharacters),
    [displayedCharacters],
  );

  const showsLetters = showsLetterButton(account?.letters === true, letters);
  const lettersHaveUnread = hasUnreadLetters(letters);

  const hasServices = Boolean(serviceStatus && serviceStatus.services.length > 0);
  const worstService = serviceStatus ? worst(serviceStatus) : null;

  const shownAnnouncements = announcementsOpen
    ? (openedAnnouncements ?? announcements)
    : announcements;
  const readAt = useMemo(
    () => (account ? readUpTo(account.id) : null),
    [account, readVersion],
  );
  const hasUnreadAnnouncements = useMemo(() => {
    if (!account || !announcements) return false;
    return unreadAnnouncementsOf(announcements, readAt).size > 0;
  }, [account, announcements, readAt]);

  const unreadShownAnnouncements = useMemo(() => {
    if (!account || !shownAnnouncements) return new Set<string>();
    return unreadAnnouncementsOf(shownAnnouncements, readAt);
  }, [account, readAt, shownAnnouncements]);

  const handleOpenAnnouncements = useCallback(() => {
    setOpenedAnnouncements(announcements);
    setAnnouncementsOpen(true);
    refreshAnnouncements();
  }, [announcements, refreshAnnouncements]);

  const handleMarkAllAnnouncementsRead = useCallback(() => {
    const upTo = shownAnnouncements ? newestPublished(shownAnnouncements) : null;
    if (account && upTo) {
      keepReadUpTo(account.id, upTo);
      setReadVersion((v) => v + 1);
    }
    setAnnouncementsOpen(false);
  }, [account, shownAnnouncements]);

  const handleOpenLetter = useCallback(async (summary: LetterSummary) => {
    setLetterLoading(true);
    setLetterError(null);
    try {
      const full = await getLetter(summary.id);
      if (!mountedRef.current) return;
      setActiveLetter(full);
      if (!summary.read) {
        void markLetterRead(summary.id)
          .then(() => {
            if (!mountedRef.current) return;
            setLetters((prev) =>
              prev.map((l) => (l.id === summary.id ? { ...l, read: true } : l)),
            );
          })
          .catch(() => {});
      }
    } catch (e) {
      if (mountedRef.current) {
        setLetterError(e instanceof Error ? e.message : letterCopy.loadFailed);
      }
    } finally {
      if (mountedRef.current) setLetterLoading(false);
    }
  }, []);

  const handleConfirmDeleteLetter = useCallback(
    (summary: LetterSummary) => {
      const writer = characterById.get(summary.character_id);
      const name = writer?.name ?? "";
      Alert.alert(letterCopy.removeTitle(name), letterCopy.removeDescription, [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: letterCopy.removeConfirm,
          style: "destructive",
          onPress: () => {
            void deleteLetter(summary.id)
              .then(() => {
                if (!mountedRef.current) return;
                setLetters((prev) => prev.filter((l) => l.id !== summary.id));
                if (activeLetter?.id === summary.id) setActiveLetter(null);
              })
              .catch(() => {});
          },
        },
      ]);
    },
    [activeLetter?.id, characterById],
  );

  const groupedLetters = useMemo(() => {
    const visible = letters.filter((l) => characterById.has(l.character_id));
    return groupLetters(visible);
  }, [characterById, letters]);

  const renderPreview = useCallback(
    (preview: Preview | null, character: Character) => {
      if (!preview) {
        return (
          <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
            {t.neverTalked}
          </Text>
        );
      }
      if (preview.from === null) {
        return (
          <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
            {t.nothingSaidYet}
          </Text>
        );
      }
      if (preview.from === "event") {
        return (
          <View style={styles.previewRow}>
            <EventPreviewIcon kind={preview.event} color={mutedFg} />
            <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
              {eventText(preview, character.name)}
            </Text>
          </View>
        );
      }
      if (preview.from === "you") {
        return (
          <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
            {t.you(preview.text)}
          </Text>
        );
      }
      if (preview.from === "her") {
        return (
          <View style={styles.previewRow}>
            {preview.photo ? (
              <Camera size={13} color={mutedFg} style={styles.previewIcon} />
            ) : null}
            <Text style={[styles.rowPreview, { color: mutedFg }]} numberOfLines={1}>
              {preview.text}
            </Text>
          </View>
        );
      }
      return null;
    },
    [mutedFg],
  );

  const renderItem = useCallback(
    ({ item }: { item: ListRow<Character> }) => {
      const { character, isPinned, isUnseen, hasUnreadLetter } = item;
      const scale = safeScale(character.color);
      const preview = previewOf(latestMap[character.id]);
      const timeLabel = preview ? formatListTime(preview.at, now) : "";

      return (
        <Pressable
          onPress={() =>
            router.push({
              pathname: "/conversation/[characterId]",
              params: { characterId: character.id },
            })
          }
          onLongPress={() => {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            setMenuRow(item);
          }}
          delayLongPress={320}
          style={({ pressed }) => [
            styles.row,
            { backgroundColor: pressed ? muted : bg },
          ]}
        >
          <CharacterAvatar
            name={character.name}
            shortName={character.short_name}
            avatarUrl={character.avatar_url}
            color={character.color}
            size={56}
          />

          <View style={styles.rowBody}>
            <View style={styles.rowTop}>
              <View style={styles.nameCluster}>
                <Text style={[styles.rowName, { color: fg }]} numberOfLines={1}>
                  {character.name}
                </Text>
                {hasUnreadLetter ? (
                  <Mail
                    size={14}
                    color={mutedFg}
                    accessibilityLabel={letterCopy.unreadMark}
                  />
                ) : null}
              </View>

              {preview || isPinned ? (
                <View style={styles.metaRight}>
                  {isUnseen && preview ? (
                    <View
                      accessibilityLabel={t.unseen}
                      style={[
                        styles.unseenDot,
                        { backgroundColor: scale.mark[mode] },
                      ]}
                    />
                  ) : null}
                  {timeLabel ? (
                    <Text style={[styles.rowTime, { color: mutedFg }]}>
                      {timeLabel}
                    </Text>
                  ) : null}
                  {isPinned ? (
                    <Pin
                      size={12}
                      color={mutedFg}
                      accessibilityLabel={t.pinned}
                    />
                  ) : null}
                </View>
              ) : null}
            </View>

            {renderPreview(preview, character)}
          </View>
        </Pressable>
      );
    },
    [bg, fg, latestMap, mode, muted, mutedFg, now, renderPreview, router],
  );

  const showsHiddenFooter = query.trim() === "" && arranged.hiddenCount > 0;
  const thisYear = now.getFullYear();

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      {/* Top Header: Title + Mail / Service Status / Bell */}
      <View style={styles.headerTop}>
        <Text style={[styles.listTitle, { color: fg }]}>{t.title}</Text>
        <View style={styles.headerActions}>
          {showsLetters ? (
            <Pressable
              onPress={() => {
                setActiveLetter(null);
                setLetterError(null);
                setLettersOpen(true);
              }}
              accessibilityRole="button"
              accessibilityLabel={
                lettersHaveUnread ? letterCopy.boxUnread : letterCopy.box
              }
              style={({ pressed }) => [
                styles.headerIconBtn,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Mail size={20} color={fg} />
              {lettersHaveUnread ? (
                <View style={[styles.headerDot, { backgroundColor: fg }]} />
              ) : null}
            </Pressable>
          ) : null}

          {hasServices ? (
            <Pressable
              onPress={() => {
                refreshServiceStatus();
                setStatusOpen(true);
              }}
              accessibilityRole="button"
              accessibilityLabel={
                worstService ? t.serviceStatusFailing : t.serviceStatus
              }
              style={({ pressed }) => [
                styles.headerIconBtn,
                { opacity: pressed ? 0.6 : 1 },
              ]}
            >
              <Activity size={20} color={fg} />
              {worstService ? (
                <View
                  style={[
                    styles.headerDot,
                    {
                      backgroundColor:
                        worstService === "down" ? danger : warning,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          ) : null}

          <Pressable
            onPress={handleOpenAnnouncements}
            accessibilityRole="button"
            accessibilityLabel={
              hasUnreadAnnouncements ? t.announcementsUnread : t.announcements
            }
            style={({ pressed }) => [
              styles.headerIconBtn,
              { opacity: pressed ? 0.6 : 1 },
            ]}
          >
            <Bell size={20} color={fg} />
            {hasUnreadAnnouncements ? (
              <View style={[styles.headerDot, { backgroundColor: fg }]} />
            ) : null}
          </Pressable>
        </View>
      </View>

      {/* Search Row + Filter Button */}
      <View style={styles.searchRow}>
        <View style={[styles.searchBox, { backgroundColor: muted }]}>
          <Search size={16} color={mutedFg} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t.search}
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

        <Pressable
          onPress={() => setFilterOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={
            arranged.hiddenCount > 0
              ? t.filterHidden(String(arranged.hiddenCount))
              : t.filter
          }
          style={({ pressed }) => [
            styles.headerIconBtn,
            { opacity: pressed ? 0.6 : 1 },
          ]}
        >
          <ListFilter size={20} color={fg} />
          {arranged.hiddenCount > 0 ? (
            <View style={[styles.headerDot, { backgroundColor: mutedFg }]} />
          ) : null}
        </Pressable>
      </View>

      {error ? (
        <View style={[styles.errorBar, { borderBottomColor: border }]}>
          <Text style={[styles.errorText, { color: danger }]}>{error}</Text>
          <Pressable onPress={() => void fetchData(true)}>
            <Text style={[styles.retryLink, { color: fg }]}>{t.retry}</Text>
          </Pressable>
        </View>
      ) : null}

      {loading && characters.length === 0 ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : arranged.rows.length === 0 && showsHiddenFooter ? (
        <View style={styles.centerState}>
          <Text style={[styles.emptyText, { color: mutedFg }]}>
            {t.allHidden}
          </Text>
          <Pressable
            onPress={() => setFilterOpen(true)}
            style={({ pressed }) => [
              styles.outlineBtn,
              {
                borderColor: border,
                backgroundColor: pressed ? muted : bg,
              },
            ]}
          >
            <Text style={[styles.outlineBtnText, { color: fg }]}>
              {t.chooseShown}
            </Text>
          </Pressable>
        </View>
      ) : (
        <FlatList
          data={arranged.rows}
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
                {query.trim() ? t.noMatch : "还没有可对话的角色"}
              </Text>
            </View>
          }
          ListFooterComponent={
            showsHiddenFooter ? (
              <Pressable
                onPress={() => setFilterOpen(true)}
                style={({ pressed }) => [
                  styles.hiddenFooter,
                  { backgroundColor: pressed ? muted : bg },
                ]}
              >
                <Text style={[styles.hiddenFooterText, { color: mutedFg }]}>
                  已隐藏 {arranged.hiddenCount} 位（点此管理）
                </Text>
              </Pressable>
            ) : undefined
          }
          contentContainerStyle={
            arranged.rows.length === 0 ? styles.emptyContainer : styles.listContent
          }
        />
      )}

      {/* Long-press Row Action Menu Modal */}
      <Modal
        visible={menuRow !== null}
        animationType="fade"
        transparent
        onRequestClose={() => setMenuRow(null)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setMenuRow(null)}
          />
          {menuRow ? (
            <SafeAreaView
              edges={["bottom"]}
              style={[
                styles.actionSheet,
                { backgroundColor: cardBg, borderTopColor: border },
              ]}
            >
              <View style={[styles.actionSheetHeader, { borderBottomColor: border }]}>
                <Text style={[styles.actionSheetTitle, { color: fg }]} numberOfLines={1}>
                  {menuRow.character.name}
                </Text>
              </View>

              <Pressable
                onPress={() => {
                  const target = menuRow;
                  setMenuRow(null);
                  tidy((p) =>
                    target.isPinned
                      ? unpin(p, target.character.id)
                      : pin(p, target.character.id),
                  );
                }}
                style={({ pressed }) => [
                  styles.actionItem,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                {menuRow.isPinned ? (
                  <PinOff size={18} color={fg} />
                ) : (
                  <Pin size={18} color={fg} />
                )}
                <Text style={[styles.actionItemText, { color: fg }]}>
                  {menuRow.isPinned ? t.unpin : t.pin}
                </Text>
              </Pressable>

              <Pressable
                onPress={() => {
                  const target = menuRow;
                  setMenuRow(null);
                  tidy((p) => setShown(p, [target.character.id], target.isHidden));
                }}
                style={({ pressed }) => [
                  styles.actionItem,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                {menuRow.isHidden ? (
                  <Eye size={18} color={fg} />
                ) : (
                  <EyeOff size={18} color={fg} />
                )}
                <Text style={[styles.actionItemText, { color: fg }]}>
                  {menuRow.isHidden ? t.show : t.hide}
                </Text>
              </Pressable>

              <View style={[styles.actionDivider, { backgroundColor: border }]} />

              <Pressable
                onPress={() => setMenuRow(null)}
                style={({ pressed }) => [
                  styles.actionCancel,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                <Text style={[styles.actionCancelText, { color: mutedFg }]}>
                  {copy.common.cancel}
                </Text>
              </Pressable>
            </SafeAreaView>
          ) : null}
        </View>
      </Modal>

      {/* Filter Modal: 列表里显示谁 */}
      <Modal
        visible={filterOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setFilterOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setFilterOpen(false)}
          />
          <SafeAreaView
            edges={["bottom"]}
            style={[
              styles.modalSheet,
              { backgroundColor: cardBg, borderTopColor: border },
            ]}
          >
            <View style={[styles.sheetHeader, { borderBottomColor: border }]}>
              <Text style={[styles.sheetTitle, { color: fg }]}>{t.filterTitle}</Text>
              <View style={styles.sheetHeaderRight}>
                <Pressable
                  disabled={arranged.hiddenCount === 0}
                  onPress={() => tidy(showAll)}
                  style={({ pressed }) => [
                    styles.textActionBtn,
                    {
                      opacity:
                        arranged.hiddenCount === 0 ? 0.35 : pressed ? 0.6 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.textActionLabel, { color: fg }]}>
                    {t.showAll}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => setFilterOpen(false)}
                  accessibilityRole="button"
                  accessibilityLabel={copy.common.close}
                  style={styles.headerIconBtn}
                >
                  <X size={20} color={fg} />
                </Pressable>
              </View>
            </View>

            <ScrollView
              contentContainerStyle={styles.filterContent}
              showsVerticalScrollIndicator={false}
            >
              {unitGroups.map(({ unit, members }) => {
                const ids = members.map((c) => c.id);
                const shownCount = ids.filter(
                  (id) => !preferences.hidden.includes(id),
                ).length;
                const groupState =
                  shownCount === ids.length
                    ? "checked"
                    : shownCount > 0
                      ? "indeterminate"
                      : "unchecked";

                return (
                  <View key={unit ?? "__others__"} style={styles.unitSection}>
                    <Pressable
                      onPress={() =>
                        tidy((p) => setShown(p, ids, shownCount < ids.length))
                      }
                      style={({ pressed }) => [
                        styles.unitRow,
                        { backgroundColor: pressed ? muted : "transparent" },
                      ]}
                    >
                      <CheckBoxIcon
                        state={groupState}
                        fg={fg}
                        bg={bg}
                        border={mutedFg}
                      />
                      <Text style={[styles.unitTitle, { color: fg }]}>
                        {unit ?? t.noUnit}
                      </Text>
                    </Pressable>

                    {members.map((member) => {
                      const isShown = !preferences.hidden.includes(member.id);
                      return (
                        <Pressable
                          key={member.id}
                          onPress={() =>
                            tidy((p) => setShown(p, [member.id], !isShown))
                          }
                          style={({ pressed }) => [
                            styles.memberRow,
                            { backgroundColor: pressed ? muted : "transparent" },
                          ]}
                        >
                          <CheckBoxIcon
                            state={isShown ? "checked" : "unchecked"}
                            fg={fg}
                            bg={bg}
                            border={mutedFg}
                          />
                          <CharacterAvatar
                            name={member.name}
                            shortName={member.short_name}
                            avatarUrl={member.avatar_url}
                            color={member.color}
                            size={28}
                          />
                          <Text
                            style={[styles.memberName, { color: fg }]}
                            numberOfLines={1}
                          >
                            {member.name}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                );
              })}
            </ScrollView>
          </SafeAreaView>
        </View>
      </Modal>

      {/* Service Status Modal */}
      <Modal
        visible={statusOpen}
        animationType="fade"
        transparent
        onRequestClose={() => setStatusOpen(false)}
      >
        <View style={styles.dialogBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setStatusOpen(false)}
          />
          <View
            style={[
              styles.dialogCard,
              { backgroundColor: cardBg, borderColor: border },
            ]}
          >
            <View style={styles.dialogHeader}>
              <Text style={[styles.dialogTitle, { color: fg }]}>
                {t.serviceStatus}
              </Text>
              <Pressable
                onPress={() => setStatusOpen(false)}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                hitSlop={8}
              >
                <X size={18} color={mutedFg} />
              </Pressable>
            </View>

            <View style={styles.statusList}>
              {(serviceStatus?.services ?? []).map(({ service, status }) => {
                const failing = status === "down" || status === "unsteady";
                const dotColor = status === "down" ? danger : warning;
                return (
                  <View key={service} style={styles.statusRow}>
                    <Text style={[styles.statusName, { color: fg }]}>
                      {t.serviceStatusNames[service]}
                    </Text>
                    <View style={styles.statusValueRow}>
                      {failing ? (
                        <View
                          style={[
                            styles.inlineDot,
                            { backgroundColor: dotColor },
                          ]}
                        />
                      ) : null}
                      <Text
                        style={[
                          styles.statusValue,
                          {
                            color: failing ? fg : mutedFg,
                            fontWeight: failing ? "600" : "400",
                          },
                        ]}
                      >
                        {t.serviceStatuses[status]}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>

            {serviceStatus ? (
              <Text style={[styles.statusWindow, { color: mutedFg }]}>
                {t.serviceStatusWindow(serviceStatus.window_minutes)}
              </Text>
            ) : null}
          </View>
        </View>
      </Modal>

      {/* Announcements Modal */}
      <Modal
        visible={announcementsOpen}
        animationType="fade"
        transparent
        onRequestClose={() => setAnnouncementsOpen(false)}
      >
        <View style={styles.dialogBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setAnnouncementsOpen(false)}
          />
          <View
            style={[
              styles.dialogCard,
              styles.announcementsCard,
              { backgroundColor: cardBg, borderColor: border },
            ]}
          >
            <View style={styles.dialogHeader}>
              <Text style={[styles.dialogTitle, { color: fg }]}>
                {t.announcements}
              </Text>
            </View>

            {shownAnnouncements && shownAnnouncements.length > 0 ? (
              <ScrollView
                style={styles.announcementsScroll}
                contentContainerStyle={styles.announcementsList}
              >
                {shownAnnouncements.map((a, idx) => (
                  <View
                    key={a.id}
                    style={[
                      styles.announcementItem,
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: border,
                        paddingTop: 14,
                      },
                    ]}
                  >
                    <View style={styles.announcementMeta}>
                      <Text style={[styles.announcementDate, { color: mutedFg }]}>
                        {formatPublishedDate(a.published_at)}
                      </Text>
                      {a.pinned ? (
                        <View
                          style={[styles.metaBadge, { borderColor: border }]}
                        >
                          <Text style={[styles.metaBadgeText, { color: fg }]}>
                            {t.pinnedAnnouncement}
                          </Text>
                        </View>
                      ) : null}
                      {unreadShownAnnouncements.has(a.id) ? (
                        <View
                          style={[
                            styles.metaBadge,
                            { backgroundColor: muted, borderColor: muted },
                          ]}
                        >
                          <Text style={[styles.metaBadgeText, { color: fg }]}>
                            {t.unreadAnnouncement}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text style={[styles.announcementBody, { color: fg }]}>
                      {cleanAnnouncementBody(a.body)}
                    </Text>
                  </View>
                ))}
              </ScrollView>
            ) : (
              <View style={styles.emptyDialogBox}>
                <Text style={[styles.emptyText, { color: mutedFg }]}>
                  {shownAnnouncements
                    ? t.noAnnouncements
                    : announcementsFailed
                      ? t.announcementsLoadFailed
                      : t.announcementsLoading}
                </Text>
              </View>
            )}

            <View style={styles.dialogFooter}>
              <Pressable
                onPress={() => setAnnouncementsOpen(false)}
                style={({ pressed }) => [
                  styles.ghostDialogBtn,
                  { opacity: pressed ? 0.6 : 1 },
                ]}
              >
                <Text style={[styles.ghostDialogBtnText, { color: mutedFg }]}>
                  {copy.common.close}
                </Text>
              </Pressable>
              <Pressable
                disabled={unreadShownAnnouncements.size === 0}
                onPress={handleMarkAllAnnouncementsRead}
                style={({ pressed }) => [
                  styles.primaryDialogBtn,
                  {
                    backgroundColor: fg,
                    opacity:
                      unreadShownAnnouncements.size === 0
                        ? 0.35
                        : pressed
                          ? 0.8
                          : 1,
                  },
                ]}
              >
                <Text style={[styles.primaryDialogBtnText, { color: bg }]}>
                  全部已读
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Letters Modal */}
      <Modal
        visible={lettersOpen}
        animationType="slide"
        transparent
        onRequestClose={() => {
          if (activeLetter) {
            setActiveLetter(null);
          } else {
            setLettersOpen(false);
          }
        }}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => {
              setActiveLetter(null);
              setLettersOpen(false);
            }}
          />
          <SafeAreaView
            edges={["bottom"]}
            style={[
              styles.modalSheet,
              { backgroundColor: cardBg, borderTopColor: border },
            ]}
          >
            <View style={[styles.sheetHeader, { borderBottomColor: border }]}>
              <Text style={[styles.sheetTitle, { color: fg }]}>
                {activeLetter
                  ? letterCopy.title(
                      characterById.get(activeLetter.character_id)?.name ?? "",
                    )
                  : letterCopy.listTitle}
              </Text>
              <Pressable
                onPress={() => {
                  if (activeLetter) {
                    setActiveLetter(null);
                  } else {
                    setLettersOpen(false);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                style={styles.headerIconBtn}
              >
                <X size={20} color={fg} />
              </Pressable>
            </View>

            {letterLoading ? (
              <View style={styles.centerModalBox}>
                <ActivityIndicator size="small" color={fg} />
              </View>
            ) : activeLetter ? (
              <ScrollView contentContainerStyle={styles.letterReaderContent}>
                <Text style={[styles.letterSalutation, { color: fg }]}>
                  {activeLetter.salutation}
                </Text>
                {activeLetter.paragraphs.map((p, idx) => (
                  <View key={idx} style={styles.letterPara}>
                    <Text style={[styles.letterJa, { color: fg }]}>{p.ja}</Text>
                    {p.zh ? (
                      <Text style={[styles.letterZh, { color: mutedFg }]}>
                        {p.zh}
                      </Text>
                    ) : null}
                  </View>
                ))}
                <Text style={[styles.letterSignature, { color: fg }]}>
                  {activeLetter.signature.text}
                </Text>
                <Text style={[styles.letterDateFoot, { color: mutedFg }]}>
                  {letterDay(activeLetter.day, thisYear)}
                </Text>
                <Pressable
                  onPress={() => setActiveLetter(null)}
                  style={({ pressed }) => [
                    styles.primaryDialogBtn,
                    {
                      backgroundColor: fg,
                      alignSelf: "flex-end",
                      marginTop: 8,
                      opacity: pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.primaryDialogBtnText, { color: bg }]}>
                    {letterCopy.done}
                  </Text>
                </Pressable>
              </ScrollView>
            ) : (
              <ScrollView contentContainerStyle={styles.letterListContent}>
                {letterError ? (
                  <Text style={[styles.errorText, { color: danger, marginBottom: 8 }]}>
                    {letterError}
                  </Text>
                ) : null}
                {groupedLetters.unread.length === 0 &&
                groupedLetters.months.length === 0 ? (
                  <View style={styles.centerModalBox}>
                    <Text style={[styles.emptyText, { color: mutedFg }]}>
                      {letterCopy.none}
                    </Text>
                  </View>
                ) : (
                  <>
                    {[
                      ...(groupedLetters.unread.length > 0
                        ? [{ title: letterCopy.unread, items: groupedLetters.unread }]
                        : []),
                      ...groupedLetters.months.map((m) => ({
                        title: letterMonth(m.month, thisYear),
                        items: m.letters,
                      })),
                    ].map((section) => (
                      <View key={section.title} style={styles.letterSection}>
                        <Text
                          style={[styles.letterSectionTitle, { color: mutedFg }]}
                        >
                          {section.title}
                        </Text>
                        {section.items.map((item) => {
                          const writer = characterById.get(item.character_id);
                          if (!writer) return null;
                          const scale = safeScale(writer.color);
                          const occasionText = item.occasions
                            .map((o) => letterCopy.occasions[o])
                            .join("、");
                          return (
                            <View
                              key={item.id}
                              style={[
                                styles.letterCard,
                                {
                                  backgroundColor: muted,
                                  borderColor: border,
                                },
                              ]}
                            >
                              <Pressable
                                onPress={() => void handleOpenLetter(item)}
                                style={styles.letterCardMain}
                              >
                                <View
                                  style={[
                                    styles.letterSeal,
                                    { backgroundColor: scale.button.bg[mode] },
                                  ]}
                                >
                                  <Mail
                                    size={16}
                                    color={scale.button.fg[mode]}
                                  />
                                </View>
                                <View style={styles.letterCardText}>
                                  <Text
                                    style={[
                                      styles.letterWriter,
                                      { color: fg },
                                    ]}
                                    numberOfLines={1}
                                  >
                                    {writer.name}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.letterMeta,
                                      { color: mutedFg },
                                    ]}
                                    numberOfLines={1}
                                  >
                                    {occasionText} ·{" "}
                                    {letterDay(item.day, thisYear)}
                                  </Text>
                                </View>
                                {!item.read ? (
                                  <View
                                    style={[
                                      styles.unreadLetterDot,
                                      { backgroundColor: fg },
                                    ]}
                                  />
                                ) : null}
                              </Pressable>
                              <Pressable
                                onPress={() => handleConfirmDeleteLetter(item)}
                                accessibilityRole="button"
                                accessibilityLabel={letterCopy.remove}
                                style={styles.letterDeleteBtn}
                              >
                                <Trash2 size={16} color={mutedFg} />
                              </Pressable>
                            </View>
                          );
                        })}
                      </View>
                    ))}
                  </>
                )}
              </ScrollView>
            )}
          </SafeAreaView>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  headerTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: 16,
    paddingRight: 8,
    paddingTop: 8,
    paddingBottom: 4,
  },
  listTitle: {
    fontSize: 22,
    fontWeight: "700",
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
  },
  headerIconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  headerDot: {
    position: "absolute",
    top: 10,
    right: 10,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  searchRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 16,
    paddingRight: 8,
    paddingBottom: 8,
    gap: 4,
  },
  searchBox: {
    flex: 1,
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
    gap: 14,
  },
  emptyText: {
    fontSize: 14,
  },
  outlineBtn: {
    height: 40,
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
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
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
  nameCluster: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  rowName: {
    fontSize: 15,
    fontWeight: "600",
    flexShrink: 1,
  },
  metaRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    flexShrink: 0,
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
  previewIcon: {
    marginTop: 1,
  },
  rowPreview: {
    flex: 1,
    fontSize: 13,
  },
  hiddenFooter: {
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  hiddenFooterText: {
    fontSize: 12,
  },
  // Modals & sheets
  sheetBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
  },
  sheetDismiss: {
    flex: 1,
  },
  actionSheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  actionSheetHeader: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  actionSheetTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  actionItem: {
    height: 52,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  actionItemText: {
    fontSize: 15,
  },
  actionDivider: {
    height: StyleSheet.hairlineWidth,
  },
  actionCancel: {
    height: 50,
    alignItems: "center",
    justifyContent: "center",
  },
  actionCancelText: {
    fontSize: 15,
    fontWeight: "500",
  },
  modalSheet: {
    maxHeight: "82%",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetHeader: {
    height: 54,
    paddingLeft: 18,
    paddingRight: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetHeaderRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  textActionBtn: {
    height: 36,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  textActionLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  filterContent: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    paddingBottom: 24,
    gap: 10,
  },
  unitSection: {
    gap: 2,
  },
  unitRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderRadius: 10,
  },
  unitTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  memberRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingLeft: 32,
    paddingRight: 8,
    paddingVertical: 7,
    borderRadius: 10,
  },
  memberName: {
    flex: 1,
    fontSize: 14,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 5,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  dialogBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.48)",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 20,
  },
  dialogCard: {
    width: "100%",
    maxWidth: 380,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
  },
  announcementsCard: {
    maxHeight: "78%",
  },
  dialogHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  dialogTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  statusList: {
    gap: 10,
  },
  statusRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  statusName: {
    fontSize: 14,
  },
  statusValueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  inlineDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  statusValue: {
    fontSize: 14,
  },
  statusWindow: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  announcementsScroll: {
    maxHeight: 360,
  },
  announcementsList: {
    gap: 14,
  },
  announcementItem: {
    gap: 6,
  },
  announcementMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  announcementDate: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  metaBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  metaBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  announcementBody: {
    fontSize: 14,
    lineHeight: 21,
  },
  emptyDialogBox: {
    paddingVertical: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  dialogFooter: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 10,
    marginTop: 2,
  },
  ghostDialogBtn: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostDialogBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  primaryDialogBtn: {
    height: 38,
    paddingHorizontal: 16,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryDialogBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  centerModalBox: {
    paddingVertical: 40,
    alignItems: "center",
    justifyContent: "center",
  },
  letterListContent: {
    padding: 16,
    paddingBottom: 24,
    gap: 16,
  },
  letterSection: {
    gap: 8,
  },
  letterSectionTitle: {
    fontSize: 12,
    fontWeight: "500",
  },
  letterCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  letterCardMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 12,
    paddingLeft: 12,
    paddingRight: 8,
    gap: 12,
  },
  letterSeal: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  letterCardText: {
    flex: 1,
    gap: 2,
  },
  letterWriter: {
    fontSize: 15,
    fontWeight: "600",
  },
  letterMeta: {
    fontSize: 12,
  },
  unreadLetterDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  letterDeleteBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  letterReaderContent: {
    padding: 20,
    paddingBottom: 28,
    gap: 14,
  },
  letterSalutation: {
    fontSize: 17,
    fontWeight: "600",
  },
  letterPara: {
    gap: 4,
  },
  letterJa: {
    fontSize: 16,
    lineHeight: 24,
  },
  letterZh: {
    fontSize: 13,
    lineHeight: 20,
  },
  letterSignature: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "right",
    marginTop: 6,
  },
  letterDateFoot: {
    fontSize: 11,
    textAlign: "right",
    fontVariant: ["tabular-nums"],
  },
});
