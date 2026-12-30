import { copy } from "@/i18n";
import { getAccount, listCharacters, type Character } from "@/lib/api";
import { loadAppearance, withAppearance } from "@/lib/appearance";
import {
  addDays,
  monthOf,
  partsOf,
  shiftMonth,
  type CalendarMonth,
} from "@/lib/calendar";
import {
  CYCLE_GUIDE,
  diagramDays,
  IRREGULAR_BLOCK_ID,
} from "@/lib/cycleGuide";
import {
  addCycleRecord,
  changeCycleRecord,
  clampDays,
  CYCLE_FILTERS,
  cyclesWho,
  dayBar,
  defaultDays,
  deleteCycleRecord,
  FEWEST_DAYS,
  filterCounts,
  fullDate,
  getCycles,
  herLine,
  isPickable,
  monthMarks,
  MOST_DAYS,
  shownRecords,
  stripOf,
  withHer,
  type CycleFilter,
  type CycleRecord,
  type CyclesView,
  type Her,
} from "@/lib/cycles";
import { imageColorScale } from "@/lib/imageColor";
import { shortName } from "@/lib/schedule";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { LOCAL_USER_ID } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  CalendarHeart,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Minus,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Linking,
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

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(value: string): boolean {
  return ISO_DATE_RE.test(value);
}

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

export default function CyclesScreen() {
  const isDark = useColorScheme() === "dark";
  const colorMode = isDark ? "dark" : "light";
  const router = useRouter();
  const params = useLocalSearchParams<{ who?: string | string[] }>();
  const initialWho = typeof params.who === "string" && params.who ? params.who : null;

  const [characters, setCharacters] = useState<Character[]>([]);
  const [view, setView] = useState<CyclesView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pickedId, setPickedId] = useState<string | null>(initialWho);
  const [filter, setFilter] = useState<CycleFilter>("all");
  const [query, setQuery] = useState("");
  const [shownMonth, setShownMonth] = useState<CalendarMonth | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [recordsExpanded, setRecordsExpanded] = useState(false);

  // Add/Edit dialog state
  const [dialogMode, setDialogMode] = useState<
    { kind: "add" } | { kind: "edit"; record: CycleRecord } | null
  >(null);
  const [draftFirstDay, setDraftFirstDay] = useState("");
  const [draftDays, setDraftDays] = useState(5);
  const [submitting, setSubmitting] = useState(false);

  // Guide accordion state
  const [openGuides, setOpenGuides] = useState<Record<string, boolean>>({});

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
      try {
        const [accRes, charsRes, cyclesRes] = await Promise.allSettled([
          getAccount(),
          listCharacters(),
          getCycles(),
        ]);

        const uid = accRes.status === "fulfilled" ? accRes.value.id : LOCAL_USER_ID;
        let nextChars: Character[] = [];
        if (charsRes.status === "fulfilled") {
          nextChars = withAppearance(charsRes.value, loadAppearance(uid));
          setCharacters(nextChars);
        }

        if (cyclesRes.status === "fulfilled") {
          const nextView = cyclesRes.value;
          setView(nextView);
          if (nextView.enabled) {
            setShownMonth((prev) => prev ?? monthOf(nextView.today));
            const ids = nextChars.length > 0
              ? nextChars.map((c) => c.id)
              : nextView.characters.map((h) => h.character_id);
            setPickedId((prev) => cyclesWho(prev ?? initialWho, ids));
          }
        } else {
          setError(
            cyclesRes.reason instanceof Error ? cyclesRes.reason.message : "读取周期数据失败",
          );
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [initialWho],
  );

  useEffect(() => {
    if (initialWho) {
      setPickedId(initialWho);
      setSelectedDate(null);
      setRecordsExpanded(false);
    }
  }, [initialWho]);

  useFocusEffect(
    useCallback(() => {
      void loadData(false);
    }, [loadData]),
  );

  const hers: Her[] = useMemo(() => (view?.enabled ? view.characters : []), [view]);
  const herById = useMemo(() => new Map(hers.map((h) => [h.character_id, h])), [hers]);
  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);

  const counts = useMemo(() => filterCounts(hers), [hers]);
  const visibleStrip = useMemo(
    () => stripOf(characters, hers, { filter, query, picked: pickedId }),
    [characters, filter, hers, pickedId, query],
  );

  const activeChar = pickedId ? (charById.get(pickedId) ?? null) : null;
  const activeHer: Her | null = useMemo(() => {
    if (!pickedId) return null;
    return herById.get(pickedId) ?? { character_id: pickedId, records: [], estimate: null };
  }, [herById, pickedId]);

  const scale = useMemo(
    () => safeScale(activeChar?.color ?? "#1c2a4a"),
    [activeChar?.color],
  );

  const currentMonth = useMemo(() => {
    if (shownMonth) return shownMonth;
    if (view?.enabled) return monthOf(view.today);
    return { year: new Date().getFullYear(), month: new Date().getMonth() + 1 };
  }, [shownMonth, view]);

  const gridCells = useMemo(() => {
    if (!view?.enabled || !activeHer) return [];
    return monthMarks(currentMonth, view.today, activeHer);
  }, [activeHer, currentMonth, view]);

  const bar = useMemo(() => {
    if (!view?.enabled || !activeHer) return null;
    return dayBar(selectedDate, activeHer, view.today);
  }, [activeHer, selectedDate, view]);

  const recordSection = useMemo(() => {
    if (!activeHer) return { rows: [], toggle: null };
    return shownRecords(activeHer.records, recordsExpanded);
  }, [activeHer, recordsExpanded]);

  const openAddDialog = useCallback(
    (date: string) => {
      setDraftFirstDay(date);
      setDraftDays(defaultDays(activeHer?.estimate ?? null));
      setDialogMode({ kind: "add" });
    },
    [activeHer?.estimate],
  );

  const openEditDialog = useCallback((record: CycleRecord) => {
    setDraftFirstDay(record.first_day);
    setDraftDays(record.days);
    setDialogMode({ kind: "edit", record });
  }, []);

  const handleSaveRecord = useCallback(async () => {
    if (!dialogMode || !activeHer || submitting || !isIsoDate(draftFirstDay)) return;
    setSubmitting(true);
    try {
      const payload = { first_day: draftFirstDay, days: clampDays(draftDays) };
      const updatedHer =
        dialogMode.kind === "add"
          ? await addCycleRecord(activeHer.character_id, payload)
          : await changeCycleRecord(dialogMode.record.id, payload);
      setView((prev) => (prev ? withHer(prev, updatedHer) : prev));
      setDialogMode(null);
    } catch (e) {
      Alert.alert("保存失败", e instanceof Error ? e.message : "请稍后再试");
    } finally {
      setSubmitting(false);
    }
  }, [activeHer, dialogMode, draftDays, draftFirstDay, submitting]);

  const handleDeleteRecord = useCallback(() => {
    if (dialogMode?.kind !== "edit" || submitting) return;
    const recordId = dialogMode.record.id;
    Alert.alert("删除这次经期记录？", "删除后会重新推算她的周期。", [
      { text: copy.common.cancel, style: "cancel" },
      {
        text: copy.play.cycles.dialog.delete,
        style: "destructive",
        onPress: () => {
          void (async () => {
            setSubmitting(true);
            try {
              const updatedHer = await deleteCycleRecord(recordId);
              setView((prev) => (prev ? withHer(prev, updatedHer) : prev));
              setDialogMode(null);
            } catch (e) {
              Alert.alert("删除失败", e instanceof Error ? e.message : "请稍后再试");
            } finally {
              setSubmitting(false);
            }
          })();
        },
      },
    ]);
  }, [dialogMode, submitting]);

  const exampleDiagram = useMemo(() => diagramDays(), []);

  const toggleGuideBlock = useCallback((id: string) => {
    setOpenGuides((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Pressable
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel={copy.common.back}
          style={styles.backBtn}
        >
          <ChevronLeft size={22} color={fg} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.play.cards.cycles.name}</Text>
        <View style={styles.headerSpacer} />
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : error && !view ? (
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
      ) : !view || !view.enabled ? (
        <View style={styles.center}>
          <CalendarHeart size={32} color={mutedFg} />
          <Text style={[styles.emptyTitle, { color: fg }]}>周期功能未开启</Text>
          <Text style={[styles.emptySub, { color: mutedFg }]}>
            {copy.play.cycles.lead}
          </Text>
        </View>
      ) : (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadData(true)}
              tintColor={mutedFg}
            />
          }
        >
          {/* Search + Filter strip */}
          <View style={styles.stripControls}>
            <View style={[styles.searchBox, { backgroundColor: muted }]}>
              <Search size={15} color={mutedFg} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={copy.conversationList.search}
                placeholderTextColor={mutedFg}
                style={[styles.searchInput, { color: fg }]}
              />
              {query ? (
                <Pressable onPress={() => setQuery("")} hitSlop={8}>
                  <X size={15} color={mutedFg} />
                </Pressable>
              ) : null}
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterChips}
            >
              {CYCLE_FILTERS.map((key) => {
                const active = filter === key && !query.trim();
                return (
                  <Pressable
                    key={key}
                    onPress={() => {
                      setQuery("");
                      setFilter(key);
                    }}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: active ? fg : muted,
                        borderColor: active ? fg : border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        { color: active ? bg : fg },
                      ]}
                    >
                      {copy.play.cycles.filter[key]} ({counts[key]})
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>

          {/* Horizontal character avatar strip */}
          <FlatList
            data={visibleStrip}
            horizontal
            showsHorizontalScrollIndicator={false}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.avatarStrip}
            renderItem={({ item }) => {
              const selected = item.id === pickedId;
              const herData = herById.get(item.id);
              const hasRecords = (herData?.records.length ?? 0) > 0;
              const avatarSrc = resolveMediaSource(item.avatar_url);
              const itemScale = safeScale(item.color);
              return (
                <Pressable
                  onPress={() => {
                    setPickedId(item.id);
                    setSelectedDate(null);
                    setRecordsExpanded(false);
                  }}
                  style={[
                    styles.stripItem,
                    selected && { backgroundColor: muted, borderRadius: 12 },
                  ]}
                >
                  <View style={styles.stripAvatarWrap}>
                    {avatarSrc ? (
                      <Image
                        source={avatarSrc}
                        cachePolicy={mediaCachePolicy(avatarSrc)}
                        contentFit="cover"
                        style={[
                          styles.stripAvatar,
                          {
                            backgroundColor: muted,
                            borderColor: hasRecords ? itemScale.mark[colorMode] : "transparent",
                            borderWidth: hasRecords ? 2 : 0,
                          },
                        ]}
                      />
                    ) : (
                      <View style={[styles.stripAvatar, { backgroundColor: muted }]} />
                    )}
                  </View>
                  <Text
                    style={[
                      styles.stripName,
                      { color: selected ? fg : mutedFg, fontWeight: selected ? "600" : "400" },
                    ]}
                    numberOfLines={1}
                  >
                    {shortName(item)}
                  </Text>
                </Pressable>
              );
            }}
          />

          {/* Selected character summary */}
          {activeHer && activeChar ? (
            <>
              <View style={styles.summarySection}>
                <Text style={[styles.herLineTitle, { color: fg }]}>
                  {activeChar.name}
                </Text>
                <Text style={[styles.herLineText, { color: fg }]}>
                  {herLine(activeHer, view.today)}
                </Text>

                {activeHer.estimate ? (
                  <View style={styles.metricsRow}>
                    <View style={styles.metricCol}>
                      <Text style={[styles.metricLabel, { color: mutedFg }]}>
                        {copy.play.cycles.stats.cycle}
                      </Text>
                      <Text style={[styles.metricVal, { color: fg }]}>
                        {copy.play.cycles.stats.days(activeHer.estimate.cycle)}
                      </Text>
                    </View>
                    <View style={styles.metricCol}>
                      <Text style={[styles.metricLabel, { color: mutedFg }]}>
                        {copy.play.cycles.stats.period}
                      </Text>
                      <Text style={[styles.metricVal, { color: fg }]}>
                        {copy.play.cycles.stats.days(activeHer.estimate.period)}
                      </Text>
                    </View>
                    <View style={styles.metricCol}>
                      <Text style={[styles.metricLabel, { color: mutedFg }]}>
                        {copy.play.cycles.stats.offBy}
                      </Text>
                      <Text style={[styles.metricVal, { color: fg }]}>
                        {activeHer.estimate.off_by !== null
                          ? copy.play.cycles.stats.days(activeHer.estimate.off_by.toFixed(1))
                          : copy.play.cycles.stats.compareLater}
                      </Text>
                    </View>
                  </View>
                ) : null}

                {activeHer.estimate && activeHer.estimate.reasons.length > 0 ? (
                  <View style={styles.reasonsStack}>
                    {activeHer.estimate.reasons.map((reason) => (
                      <View key={reason} style={styles.reasonRow}>
                        <Text style={[styles.reasonText, { color: mutedFg }]}>
                          {copy.play.cycles.reasons[reason]}
                        </Text>
                        {reason === "irregular" ? (
                          <Pressable
                            onPress={() =>
                              setOpenGuides((prev) => ({ ...prev, [IRREGULAR_BLOCK_ID]: true }))
                            }
                          >
                            <Text style={[styles.reasonLink, { color: fg }]}>
                              {copy.play.cycles.reasons.irregularLink}
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    ))}
                  </View>
                ) : null}
              </View>

              {/* Month Calendar */}
              <View style={[styles.calendarBox, { borderColor: border }]}>
                <View style={styles.monthNav}>
                  <Pressable
                    onPress={() => setShownMonth(shiftMonth(currentMonth, -1))}
                    accessibilityLabel={copy.play.calendar.previousMonth}
                    style={styles.navIconBtn}
                  >
                    <ChevronLeft size={20} color={fg} />
                  </Pressable>

                  <View style={styles.monthTitleGroup}>
                    <Text style={[styles.monthTitle, { color: fg }]}>
                      {copy.play.calendar.month(currentMonth.year, currentMonth.month)}
                    </Text>
                    <Pressable
                      onPress={() => {
                        setShownMonth(monthOf(view.today));
                        setSelectedDate(view.today);
                      }}
                      style={[styles.todayPill, { borderColor: border }]}
                    >
                      <Text style={[styles.todayPillText, { color: fg }]}>
                        {copy.play.calendar.today}
                      </Text>
                    </Pressable>
                  </View>

                  <Pressable
                    onPress={() => setShownMonth(shiftMonth(currentMonth, 1))}
                    accessibilityLabel={copy.play.calendar.nextMonth}
                    style={styles.navIconBtn}
                  >
                    <ChevronRight size={20} color={fg} />
                  </Pressable>
                </View>

                <View style={styles.weekHeadRow}>
                  {copy.play.calendar.weekHeads.map((label) => (
                    <Text key={label} style={[styles.weekHeadCell, { color: mutedFg }]}>
                      {label}
                    </Text>
                  ))}
                </View>

                <View style={styles.monthGrid}>
                  {gridCells.map((cell) => {
                    const isSelected = cell.date === selectedDate;
                    const dayNum = partsOf(cell.date).day;
                    const { kind, isFaded } = cell.mark;
                    const cellBg =
                      kind === "recorded"
                        ? scale.wall[colorMode]
                        : kind === "premenstrual"
                          ? muted
                          : "transparent";

                    return (
                      <Pressable
                        key={cell.date}
                        onPress={() => setSelectedDate(cell.date)}
                        style={[
                          styles.cycleCell,
                          {
                            backgroundColor: cellBg,
                            opacity: kind === "premenstrual" && isFaded ? 0.55 : 1,
                            borderColor: isSelected ? scale.mark[colorMode] : "transparent",
                            borderWidth: isSelected ? 1.5 : 0,
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.cycleCircle,
                            kind === "recorded" && {
                              borderWidth: 2,
                              borderColor: scale.mark[colorMode],
                            },
                            kind === "estimated" && {
                              borderWidth: 1.5,
                              borderStyle: "dashed",
                              borderColor: scale.mark[colorMode],
                              opacity: isFaded ? 0.55 : 1,
                            },
                            cell.isToday &&
                              kind === null && {
                                backgroundColor: fg,
                              },
                          ]}
                        >
                          <Text
                            style={[
                              styles.cycleDayNum,
                              {
                                color:
                                  cell.isToday && kind === null
                                    ? bg
                                    : cell.isInMonth
                                      ? fg
                                      : mutedFg,
                                opacity: cell.isInMonth || cell.isToday ? 1 : 0.35,
                                fontWeight: cell.isToday ? "700" : "500",
                              },
                            ]}
                          >
                            {dayNum}
                          </Text>
                        </View>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Legend */}
                <View style={[styles.legendRow, { borderTopColor: border }]}>
                  <View style={styles.legendItem}>
                    <View
                      style={[
                        styles.legendCircle,
                        {
                          borderWidth: 2,
                          borderColor: scale.mark[colorMode],
                          backgroundColor: scale.wall[colorMode],
                        },
                      ]}
                    />
                    <Text style={[styles.legendText, { color: mutedFg }]}>
                      {copy.play.cycles.kinds.recorded}
                    </Text>
                  </View>
                  <View style={styles.legendItem}>
                    <View
                      style={[
                        styles.legendCircle,
                        {
                          borderWidth: 1.5,
                          borderStyle: "dashed",
                          borderColor: scale.mark[colorMode],
                        },
                      ]}
                    />
                    <Text style={[styles.legendText, { color: mutedFg }]}>
                      {copy.play.cycles.kinds.estimated}
                    </Text>
                  </View>
                  <View style={styles.legendItem}>
                    <View style={[styles.legendSquare, { backgroundColor: muted }]} />
                    <Text style={[styles.legendText, { color: mutedFg }]}>
                      {copy.play.cycles.kinds.premenstrual}
                    </Text>
                  </View>
                </View>
              </View>

              {/* Selected Day Action Bar */}
              {bar ? (
                <View style={[styles.dayActionBar, { backgroundColor: muted }]}>
                  <Text style={[styles.dayActionText, { color: fg }]}>{bar.text}</Text>
                  {bar.action?.kind === "first" && selectedDate ? (
                    <Pressable
                      onPress={() => openAddDialog(selectedDate)}
                      style={({ pressed }) => [
                        styles.dayActionBtn,
                        { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
                      ]}
                    >
                      <Text style={[styles.dayActionBtnText, { color: bg }]}>
                        {copy.play.cycles.day.first}
                      </Text>
                    </Pressable>
                  ) : bar.action?.kind === "edit" ? (
                    <Pressable
                      onPress={() => openEditDialog(bar.action!.kind === "edit" ? bar.action!.record : activeHer.records[0])}
                      style={({ pressed }) => [
                        styles.dayActionBtn,
                        { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
                      ]}
                    >
                      <Text style={[styles.dayActionBtnText, { color: bg }]}>
                        {copy.play.cycles.day.edit}
                      </Text>
                    </Pressable>
                  ) : bar.action?.kind === "future" ? (
                    <Text style={[styles.futureLabel, { color: mutedFg }]}>
                      {copy.play.cycles.day.future}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              {/* Recorded periods list */}
              {recordSection.rows.length > 0 ? (
                <View style={styles.recordsSection}>
                  <Text style={[styles.sectionTitle, { color: fg }]}>
                    {copy.play.cycles.records.title}
                  </Text>
                  <View style={[styles.recordsCard, { borderColor: border }]}>
                    {recordSection.rows.map(({ record, text }, idx) => (
                      <Pressable
                        key={record.id}
                        onPress={() => openEditDialog(record)}
                        style={({ pressed }) => [
                          styles.recordRow,
                          idx > 0 && {
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: border,
                          },
                          { backgroundColor: pressed ? muted : bg },
                        ]}
                      >
                        <Text style={[styles.recordDate, { color: fg }]}>
                          {fullDate(record.first_day)}
                        </Text>
                        <Text style={[styles.recordMeta, { color: mutedFg }]}>{text}</Text>
                      </Pressable>
                    ))}
                  </View>
                  {recordSection.toggle ? (
                    <Pressable
                      onPress={() => setRecordsExpanded((v) => !v)}
                      style={styles.toggleRecordsBtn}
                    >
                      <Text style={[styles.toggleRecordsText, { color: mutedFg }]}>
                        {recordSection.toggle}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
            </>
          ) : null}

          {/* 7-block Medical Guide */}
          <View style={[styles.guideSection, { borderTopColor: border }]}>
            <Text style={[styles.sectionTitle, { color: fg }]}>
              {copy.play.cycles.guide.title}
            </Text>

            <View style={[styles.guideList, { borderColor: border }]}>
              {CYCLE_GUIDE.map((block, idx) => {
                const isOpen = Boolean(openGuides[block.id]);
                return (
                  <View
                    key={block.id}
                    style={
                      idx > 0
                        ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: border }
                        : undefined
                    }
                  >
                    <Pressable
                      onPress={() => toggleGuideBlock(block.id)}
                      style={({ pressed }) => [
                        styles.guideHeader,
                        { backgroundColor: pressed ? muted : bg },
                      ]}
                    >
                      <View style={styles.guideHeaderBody}>
                        <Text style={[styles.guideTitle, { color: fg }]}>{block.title}</Text>
                        <Text style={[styles.guideLead, { color: mutedFg }]}>{block.lead}</Text>
                      </View>
                      {isOpen ? (
                        <ChevronUp size={18} color={mutedFg} />
                      ) : (
                        <ChevronDown size={18} color={mutedFg} />
                      )}
                    </Pressable>

                    {isOpen ? (
                      <View style={[styles.guideBody, { borderTopColor: border }]}>
                        {block.hasDiagram ? (
                          <View style={[styles.diagramBox, { backgroundColor: muted }]}>
                            <View style={styles.diagramStrip}>
                              {exampleDiagram.map((cell) => {
                                const cellColor =
                                  cell.kind === "period"
                                    ? fg
                                    : cell.kind === "ovulation"
                                      ? danger
                                      : cell.kind === "fertile"
                                        ? mutedFg
                                        : border;
                                return (
                                  <View
                                    key={cell.day}
                                    style={[
                                      styles.diagramBar,
                                      { backgroundColor: cellColor },
                                    ]}
                                  />
                                );
                              })}
                            </View>
                            <View style={styles.diagramLegend}>
                              <Text style={[styles.diagramText, { color: fg }]}>
                                {copy.play.cycles.guide.diagram.period}
                              </Text>
                              <Text style={[styles.diagramText, { color: mutedFg }]}>
                                {copy.play.cycles.guide.diagram.fertile}
                              </Text>
                              <Text style={[styles.diagramText, { color: danger }]}>
                                {copy.play.cycles.guide.diagram.ovulation}
                              </Text>
                            </View>
                          </View>
                        ) : null}

                        {block.parts.map((part, pIdx) => (
                          <View key={pIdx} style={styles.guidePart}>
                            {part.heading ? (
                              <Text style={[styles.guidePartHeading, { color: fg }]}>
                                {part.heading}
                              </Text>
                            ) : null}
                            {part.sentences.map((s, sIdx) => (
                              <View key={sIdx} style={styles.guideSentenceWrap}>
                                <Text style={[styles.guideSentence, { color: fg }]}>
                                  {s.text}
                                </Text>
                                {s.sources.length > 0 ? (
                                  <View style={styles.sourcesRow}>
                                    {s.sources.map((src) => (
                                      <Pressable
                                        key={`${src.label}-${src.href}`}
                                        onPress={() =>
                                          void Linking.openURL(src.href).catch(() => {})
                                        }
                                        style={[
                                          styles.sourceTag,
                                          { borderColor: border, backgroundColor: muted },
                                        ]}
                                      >
                                        <Text style={[styles.sourceTagText, { color: mutedFg }]}>
                                          {src.label}
                                        </Text>
                                      </Pressable>
                                    ))}
                                  </View>
                                ) : null}
                              </View>
                            ))}
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>

            <Text style={[styles.disclaimer, { color: mutedFg }]}>
              {copy.play.cycles.disclaimer}
            </Text>
          </View>
        </ScrollView>
      )}

      {/* Add / Edit Cycle Record Modal */}
      <Modal
        visible={dialogMode !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDialogMode(null)}
      >
        {dialogMode !== null && isIsoDate(draftFirstDay) ? (
          <View style={styles.modalBackdrop}>
            <View style={[styles.modalCard, { backgroundColor: bg, borderColor: border }]}>
              <Text style={[styles.modalTitle, { color: fg }]}>
                {activeChar ? copy.play.cycles.dialog.title(activeChar.name) : ""}
              </Text>

              <View style={styles.dialogField}>
                <Text style={[styles.dialogLabel, { color: mutedFg }]}>
                  {copy.play.cycles.dialog.firstDay}
                </Text>
                {(() => {
                  const hasValidDraftDay = isIsoDate(draftFirstDay);
                  const canStepForward =
                    hasValidDraftDay &&
                    Boolean(view?.enabled && isPickable(addDays(draftFirstDay, 1), view.today));
                  return (
                    <View style={[styles.stepperRow, { backgroundColor: muted }]}>
                      <Pressable
                        disabled={!hasValidDraftDay}
                        onPress={() =>
                          setDraftFirstDay((d) => (isIsoDate(d) ? addDays(d, -1) : d))
                        }
                        style={[styles.stepBtn, { opacity: hasValidDraftDay ? 1 : 0.3 }]}
                      >
                        <ChevronLeft size={18} color={fg} />
                      </Pressable>
                      <Text style={[styles.stepValText, { color: fg }]}>
                        {hasValidDraftDay ? fullDate(draftFirstDay) : ""}
                      </Text>
                      <Pressable
                        disabled={!canStepForward}
                        onPress={() => {
                          if (!view?.enabled) return;
                          setDraftFirstDay((d) => {
                            if (!isIsoDate(d)) return d;
                            const next = addDays(d, 1);
                            return isPickable(next, view.today) ? next : d;
                          });
                        }}
                        style={[
                          styles.stepBtn,
                          { opacity: canStepForward ? 1 : 0.3 },
                        ]}
                      >
                        <ChevronRight size={18} color={fg} />
                      </Pressable>
                    </View>
                  );
                })()}
              </View>

              <View style={styles.dialogField}>
                <Text style={[styles.dialogLabel, { color: mutedFg }]}>
                  {copy.play.cycles.dialog.days}
                </Text>
                <View style={[styles.stepperRow, { backgroundColor: muted }]}>
                  <Pressable
                    disabled={draftDays <= FEWEST_DAYS}
                    onPress={() => setDraftDays((d) => clampDays(d - 1))}
                    accessibilityLabel={copy.play.cycles.dialog.fewer}
                    style={[styles.stepBtn, { opacity: draftDays <= FEWEST_DAYS ? 0.3 : 1 }]}
                  >
                    <Minus size={18} color={fg} />
                  </Pressable>
                  <Text style={[styles.stepValText, { color: fg }]}>
                    {copy.play.cycles.stats.days(draftDays)}
                  </Text>
                  <Pressable
                    disabled={draftDays >= MOST_DAYS}
                    onPress={() => setDraftDays((d) => clampDays(d + 1))}
                    accessibilityLabel={copy.play.cycles.dialog.more}
                    style={[styles.stepBtn, { opacity: draftDays >= MOST_DAYS ? 0.3 : 1 }]}
                  >
                    <Plus size={18} color={fg} />
                  </Pressable>
                </View>
              </View>

              <View style={styles.modalActions}>
                <Pressable
                  disabled={submitting}
                  onPress={() => setDialogMode(null)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flexBtn,
                    { borderColor: border, backgroundColor: pressed ? muted : bg },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: fg }]}>
                    {copy.play.cycles.dialog.cancel}
                  </Text>
                </Pressable>
                <Pressable
                  disabled={submitting}
                  onPress={() => void handleSaveRecord()}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flexBtn,
                    { backgroundColor: fg, opacity: submitting ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  {submitting ? (
                    <ActivityIndicator size="small" color={bg} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: bg }]}>
                      {dialogMode.kind === "edit"
                        ? copy.play.cycles.dialog.save
                        : copy.play.cycles.dialog.add}
                    </Text>
                  )}
                </Pressable>
              </View>

              {dialogMode.kind === "edit" ? (
                <Pressable
                  disabled={submitting}
                  onPress={handleDeleteRecord}
                  style={({ pressed }) => [
                    styles.deleteBtn,
                    { borderColor: border, opacity: pressed ? 0.7 : 1 },
                  ]}
                >
                  <Trash2 size={15} color={danger} />
                  <Text style={[styles.deleteBtnText, { color: danger }]}>
                    {copy.play.cycles.dialog.delete}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </Modal>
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
  },
  emptySub: {
    fontSize: 13,
    lineHeight: 19,
    textAlign: "center",
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 40,
    gap: 16,
  },
  stripControls: {
    gap: 10,
  },
  searchBox: {
    height: 40,
    borderRadius: 10,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
  },
  filterChips: {
    gap: 8,
  },
  filterChip: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  filterChipText: {
    fontSize: 12,
    fontWeight: "500",
  },
  avatarStrip: {
    gap: 6,
  },
  stripItem: {
    width: 62,
    paddingVertical: 8,
    paddingHorizontal: 4,
    alignItems: "center",
    gap: 5,
  },
  stripAvatarWrap: {
    position: "relative",
  },
  stripAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
  },
  stripName: {
    fontSize: 11,
  },
  summarySection: {
    gap: 8,
  },
  herLineTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  herLineText: {
    fontSize: 14,
    lineHeight: 20,
  },
  metricsRow: {
    flexDirection: "row",
    gap: 12,
    marginTop: 4,
  },
  metricCol: {
    flex: 1,
    gap: 2,
  },
  metricLabel: {
    fontSize: 11,
  },
  metricVal: {
    fontSize: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  reasonsStack: {
    gap: 4,
    marginTop: 2,
  },
  reasonRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  reasonText: {
    fontSize: 12,
    lineHeight: 17,
  },
  reasonLink: {
    fontSize: 12,
    fontWeight: "600",
    textDecorationLine: "underline",
  },
  calendarBox: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  monthNav: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  navIconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  monthTitleGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  monthTitle: {
    fontSize: 15,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  todayPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  todayPillText: {
    fontSize: 12,
    fontWeight: "500",
  },
  weekHeadRow: {
    flexDirection: "row",
  },
  weekHeadCell: {
    width: "14.285%",
    textAlign: "center",
    fontSize: 12,
    fontWeight: "500",
  },
  monthGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
  },
  cycleCell: {
    width: "14.285%",
    height: 46,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  cycleCircle: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  cycleDayNum: {
    fontSize: 13,
    fontVariant: ["tabular-nums"],
  },
  legendRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 14,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  legendItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  legendCircle: {
    width: 12,
    height: 12,
    borderRadius: 6,
  },
  legendSquare: {
    width: 12,
    height: 12,
    borderRadius: 3,
  },
  legendText: {
    fontSize: 11,
  },
  dayActionBar: {
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  dayActionText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  dayActionBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  dayActionBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  futureLabel: {
    fontSize: 12,
  },
  recordsSection: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  recordsCard: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  recordRow: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  recordDate: {
    fontSize: 14,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  recordMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  toggleRecordsBtn: {
    minHeight: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  toggleRecordsText: {
    fontSize: 13,
  },
  guideSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 16,
    gap: 12,
  },
  guideList: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  guideHeader: {
    paddingHorizontal: 14,
    paddingVertical: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  guideHeaderBody: {
    flex: 1,
    gap: 3,
  },
  guideTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  guideLead: {
    fontSize: 12,
    lineHeight: 17,
  },
  guideBody: {
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  diagramBox: {
    borderRadius: 10,
    padding: 12,
    gap: 8,
  },
  diagramStrip: {
    flexDirection: "row",
    gap: 2,
    height: 14,
  },
  diagramBar: {
    flex: 1,
    borderRadius: 2,
  },
  diagramLegend: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  diagramText: {
    fontSize: 11,
    fontWeight: "500",
  },
  guidePart: {
    gap: 6,
  },
  guidePartHeading: {
    fontSize: 14,
    fontWeight: "600",
  },
  guideSentenceWrap: {
    gap: 4,
  },
  guideSentence: {
    fontSize: 13,
    lineHeight: 20,
  },
  sourcesRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  sourceTag: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  sourceTagText: {
    fontSize: 11,
  },
  disclaimer: {
    fontSize: 11,
    lineHeight: 17,
    textAlign: "center",
    paddingTop: 4,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
  },
  modalTitle: {
    fontSize: 17,
    fontWeight: "700",
  },
  dialogField: {
    gap: 6,
  },
  dialogLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  stepperRow: {
    minHeight: 48,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 4,
  },
  stepBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  stepValText: {
    fontSize: 14,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  modalActions: {
    flexDirection: "row",
    gap: 10,
    marginTop: 4,
  },
  flexBtn: {
    flex: 1,
  },
  primaryBtn: {
    minHeight: 46,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  outlineBtn: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  deleteBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  deleteBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
});
