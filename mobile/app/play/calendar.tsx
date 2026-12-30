import { copy } from "@/i18n";
import {
  getAccount,
  getProfile,
  listCharacters,
  type Character,
  type SavedProfile,
} from "@/lib/api";
import { loadAppearance, withAppearance } from "@/lib/appearance";
import {
  addDays,
  calendarKinds,
  calendarMode,
  eventsOn,
  keepCalendarMode,
  monthCells,
  monthOf,
  partsOf,
  shiftMonth,
  todayIn,
  type CalendarEvent,
  type CalendarKind,
  type CalendarMode,
  type CalendarMonth,
  type Holiday,
} from "@/lib/calendar";
import { keepShownKinds, shownKinds } from "@/lib/calendarFilter";
import { getHolidays } from "@/lib/holidays";
import { imageColorScale } from "@/lib/imageColor";
import {
  afterSave,
  awaitsPast,
  calendarWeeks,
  cellText,
  confirmRows,
  dayJobs,
  draftsOf,
  expiry,
  freeSlots,
  getPastWeeks,
  getSchedule,
  hasSavedShown,
  jobNote,
  keepDrafts,
  localNow,
  pastWeeksIn,
  pendingJobs,
  readDrafts,
  returnedNote,
  saveSchedule,
  shortName,
  startedNote,
  startsFor,
  toSave,
  weekGrid,
  weekPage,
  whenText,
  type Board,
  type Job,
  type OpenSchedule,
  type Placement,
  type Schedule,
  type Week,
} from "@/lib/schedule";
import { detectTimezone, producerTimezone } from "@/lib/timezone";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { LOCAL_USER_ID } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  Cake,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

export default function CalendarScreen() {
  const isDark = useColorScheme() === "dark";
  const colorMode = isDark ? "dark" : "light";
  const router = useRouter();
  const params = useLocalSearchParams<{ who?: string | string[] }>();
  const initialWho = typeof params.who === "string" && params.who ? params.who : null;

  const [userId, setUserId] = useState<string>(LOCAL_USER_ID);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [profile, setProfile] = useState<SavedProfile | null>(null);
  const [holidaysByYear, setHolidaysByYear] = useState<Record<number, Holiday[]>>({});
  const [schedule, setSchedule] = useState<Schedule>({ enabled: false });
  const [pastWeeks, setPastWeeks] = useState<Map<string, Week>>(() => new Map());
  const [draftsByWeek, setDraftsByWeek] = useState<Map<string, Placement[]>>(() => new Map());

  const [whoFilter, setWhoFilter] = useState<string | null>(initialWho);
  const [viewMode, setViewMode] = useState<CalendarMode>("month");
  const [shown, setShown] = useState<CalendarKind[]>(() => shownKinds(LOCAL_USER_ID));
  const [shownMonth, setShownMonth] = useState<CalendarMonth>(() =>
    monthOf(todayIn(detectTimezone(), new Date())),
  );
  const [selectedDate, setSelectedDate] = useState<string>(() =>
    todayIn(detectTimezone(), new Date()),
  );
  const [chosenWeek, setChosenWeek] = useState<string | null>(null);

  const [pickingJob, setPickingJob] = useState<Job | null>(null);
  const [confirmSaveOpen, setConfirmSaveOpen] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [scheduleNotice, setScheduleNotice] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const ensureHolidayYear = useCallback(async (year: number) => {
    try {
      const list = await getHolidays(year);
      setHolidaysByYear((prev) => ({ ...prev, [year]: list }));
    } catch {
      // Optional in offline/local environments without holidays endpoint.
    }
  }, []);

  const loadData = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      try {
        const [accRes, charsRes, profRes, schedRes] = await Promise.allSettled([
          getAccount(),
          listCharacters(),
          getProfile(),
          getSchedule(),
        ]);

        const uid = accRes.status === "fulfilled" ? accRes.value.id : LOCAL_USER_ID;
        setUserId(uid);
        setShown(shownKinds(uid));

        const tz = producerTimezone(
          profRes.status === "fulfilled" ? profRes.value.timezone : null,
          detectTimezone(),
        );
        const today = todayIn(tz, new Date());
        if (!isRefresh) {
          setSelectedDate(today);
          setShownMonth(monthOf(today));
        }

        if (profRes.status === "fulfilled") setProfile(profRes.value);
        if (charsRes.status === "fulfilled") {
          setCharacters(withAppearance(charsRes.value, loadAppearance(uid)));
        }

        const currentYear = partsOf(today).year;
        void ensureHolidayYear(currentYear);
        void ensureHolidayYear(currentYear + 1);

        if (schedRes.status === "fulfilled" && schedRes.value.enabled) {
          const openSched = schedRes.value;
          setSchedule(openSched);
          setViewMode(calendarMode(uid));
          const activeWeekIds = [
            openSched.this_week.id,
            ...(openSched.next_week ? [openSched.next_week.id] : []),
          ];
          const stored = readDrafts(uid, activeWeekIds);
          const cleaned = new Map<string, Placement[]>();
          cleaned.set(
            openSched.this_week.id,
            draftsOf(openSched.this_week, stored.get(openSched.this_week.id) ?? []),
          );
          if (openSched.next_week) {
            cleaned.set(
              openSched.next_week.id,
              draftsOf(openSched.next_week, stored.get(openSched.next_week.id) ?? []),
            );
          }
          setDraftsByWeek(cleaned);
        } else {
          setSchedule({ enabled: false });
          setViewMode("month");
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [ensureHolidayYear],
  );

  useEffect(() => {
    setWhoFilter(initialWho);
  }, [initialWho]);

  useFocusEffect(
    useCallback(() => {
      void loadData(false);
    }, [loadData]),
  );

  useEffect(() => {
    if (!(shownMonth.year in holidaysByYear)) {
      void ensureHolidayYear(shownMonth.year);
    }
  }, [ensureHolidayYear, holidaysByYear, shownMonth.year]);

  const timeZone = useMemo(
    () => producerTimezone(profile?.timezone ?? null, detectTimezone()),
    [profile?.timezone],
  );
  const today = useMemo(() => todayIn(timeZone, new Date()), [timeZone]);
  const cells = useMemo(() => monthCells(shownMonth, today), [shownMonth, today]);

  // Fetch past schedule weeks on demand when viewing earlier months or weeks.
  useEffect(() => {
    if (!schedule.enabled || cells.length === 0) return;
    const from = cells[0].date;
    const to = cells[cells.length - 1].date;
    const needed = pastWeeksIn(from, to, schedule).filter((id) => !pastWeeks.has(id));
    if (needed.length === 0) return;
    let cancelled = false;
    void getPastWeeks(needed[0], needed[needed.length - 1])
      .then((weeks) => {
        if (cancelled) return;
        setPastWeeks((prev) => {
          const next = new Map(prev);
          for (const w of weeks) next.set(w.id, w);
          return next;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cells, pastWeeks, schedule]);

  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);
  const whoChar = whoFilter ? (charById.get(whoFilter) ?? null) : null;

  const allHolidays = useMemo(() => Object.values(holidaysByYear).flat(), [holidaysByYear]);

  const monthJobs = useMemo(() => {
    if (!schedule.enabled) return [];
    const weeks = calendarWeeks(schedule, pastWeeks).map((week) => ({
      week,
      drafts: draftsByWeek.get(week.id) ?? [],
    }));
    return dayJobs(
      weeks,
      (id) =>
        charById.get(id) ?? {
          id,
          name: id,
          intro: "",
          avatar_url: null,
          scsp_avatar_url: null,
          color: "#1c2a4a",
          birthday: "01-01",
          background_url: null,
          stand: null,
          idol_id: null,
          short_name: null,
          name_zh: null,
          name_kana: null,
          name_romaji: null,
          unit: null,
          unit_reading: null,
          unit_order: null,
          greeting: null,
          call_opener: null,
          call_poster_url: null,
          voxels_url: null,
        },
      whoChar?.id ?? null,
    );
  }, [charById, draftsByWeek, pastWeeks, schedule, whoChar?.id]);

  const availableKinds = useMemo(
    () => calendarKinds(profile?.birthday ?? null, schedule.enabled),
    [profile?.birthday, schedule.enabled],
  );

  const calendarData = useMemo(
    () => ({
      characters,
      producerBirthday: profile?.birthday ?? null,
      holidays: allHolidays,
      jobs: monthJobs,
    }),
    [allHolidays, characters, monthJobs, profile?.birthday],
  );

  const toggleKind = useCallback(
    (kind: CalendarKind) => {
      setShown((prev) => {
        const next = prev.includes(kind) ? prev.filter((k) => k !== kind) : [...prev, kind];
        keepShownKinds(userId, next);
        return next;
      });
    },
    [userId],
  );

  const handleSwitchMode = useCallback(
    (nextMode: CalendarMode) => {
      setViewMode(nextMode);
      keepCalendarMode(userId, nextMode);
    },
    [userId],
  );

  const selectedEvents = useMemo(
    () => eventsOn(selectedDate, calendarData, shown),
    [calendarData, selectedDate, shown],
  );

  const isCurrentMonth =
    shownMonth.year === partsOf(today).year && shownMonth.month === partsOf(today).month;

  // Week view state
  const openSchedule: OpenSchedule | null = schedule.enabled ? schedule : null;
  const activeWeekPage = useMemo(() => {
    if (!openSchedule) return null;
    return weekPage(chosenWeek, openSchedule, pastWeeks);
  }, [chosenWeek, openSchedule, pastWeeks]);

  useEffect(() => {
    if (!openSchedule || !activeWeekPage || !activeWeekPage.isPast || activeWeekPage.week) return;
    let cancelled = false;
    void getPastWeeks(activeWeekPage.id, activeWeekPage.id)
      .then((weeks) => {
        if (cancelled) return;
        setPastWeeks((prev) => {
          const next = new Map(prev);
          for (const w of weeks) next.set(w.id, w);
          return next;
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeWeekPage, openSchedule]);

  const activeBoard: Board | null = useMemo(() => {
    if (!openSchedule || !activeWeekPage?.week) return null;
    return {
      week: activeWeekPage.week,
      drafts: draftsByWeek.get(activeWeekPage.week.id) ?? [],
      now: localNow(openSchedule.timezone, new Date()),
    };
  }, [activeWeekPage?.week, draftsByWeek, openSchedule]);

  const updateWeekDrafts = useCallback(
    (weekId: string, updater: (prev: Placement[]) => Placement[]) => {
      setDraftsByWeek((prev) => {
        const next = new Map(prev);
        const updated = updater(prev.get(weekId) ?? []);
        next.set(weekId, updated);
        keepDrafts(userId, weekId, updated);
        return next;
      });
    },
    [userId],
  );

  const handlePlaceDraft = useCallback(
    (job: Job, day: number, slot: number) => {
      if (!activeBoard) return;
      updateWeekDrafts(activeBoard.week.id, (prev) => [
        ...prev.filter((p) => p.job_id !== job.id),
        { job_id: job.id, day, slot },
      ]);
      setPickingJob(null);
    },
    [activeBoard, updateWeekDrafts],
  );

  const handleRemoveDraft = useCallback(
    (jobId: string) => {
      if (!activeBoard) return;
      updateWeekDrafts(activeBoard.week.id, (prev) => prev.filter((p) => p.job_id !== jobId));
    },
    [activeBoard, updateWeekDrafts],
  );

  const handleSaveSchedule = useCallback(async () => {
    if (!activeBoard || savingSchedule) return;
    const { saving, started } = toSave(activeBoard);
    const nameOf = (id: string) => charById.get(id)?.name ?? id;

    if (saving.length === 0) {
      updateWeekDrafts(activeBoard.week.id, (prev) => afterSave(prev, started));
      setConfirmSaveOpen(false);
      const note = startedNote(activeBoard, started, nameOf);
      if (note) setScheduleNotice(note);
      return;
    }

    setSavingSchedule(true);
    try {
      const res = await saveSchedule(activeBoard.week.id, saving);
      const attempted = [...saving, ...started];
      updateWeekDrafts(activeBoard.week.id, (prev) => afterSave(prev, attempted));
      setConfirmSaveOpen(false);
      const notes = [
        startedNote(activeBoard, started, nameOf),
        returnedNote(activeBoard, res.returned, nameOf),
      ].filter((x): x is string => Boolean(x));
      setScheduleNotice(notes.length > 0 ? notes.join(" ") : null);
      await loadData(false);
    } catch (e) {
      Alert.alert("保存日程失败", e instanceof Error ? e.message : "请稍后再试");
    } finally {
      setSavingSchedule(false);
    }
  }, [activeBoard, charById, loadData, savingSchedule, updateWeekDrafts]);

  const selectedParts = partsOf(selectedDate);
  const selectedLabel = `${copy.play.calendar.date(selectedParts.month, selectedParts.day)} ${
    copy.play.calendar.weekdays[selectedParts.weekday]
  }`;

  const renderEventRow = (ev: CalendarEvent<Character>, idx: number) => {
    if (ev.kind === "character") {
      const scale = safeScale(ev.character.color);
      const avatarSrc = resolveMediaSource(ev.character.avatar_url);
      return (
        <Pressable
          key={`char-${ev.character.id}-${idx}`}
          onPress={() => router.push(`/conversation/${encodeURIComponent(ev.character.id)}`)}
          style={({ pressed }) => [
            styles.eventRow,
            { backgroundColor: pressed ? muted : bg, borderColor: border },
          ]}
        >
          {avatarSrc ? (
            <Image
              source={avatarSrc}
              cachePolicy={mediaCachePolicy(avatarSrc)}
              contentFit="cover"
              style={[styles.eventAvatar, { backgroundColor: muted }]}
            />
          ) : (
            <View style={[styles.eventAvatar, { backgroundColor: muted }]} />
          )}
          <Cake size={16} color={scale.mark[colorMode]} />
          <View style={styles.eventBody}>
            <Text style={[styles.eventTitle, { color: fg }]} numberOfLines={1}>
              {ev.character.name}
            </Text>
            <Text style={[styles.eventSub, { color: mutedFg }]}>
              {copy.play.calendar.birthday}
            </Text>
          </View>
          <ChevronRight size={16} color={mutedFg} />
        </Pressable>
      );
    }
    if (ev.kind === "producer") {
      return (
        <View
          key={`producer-${idx}`}
          style={[styles.eventRow, { backgroundColor: bg, borderColor: border }]}
        >
          <View style={[styles.eventIconCircle, { backgroundColor: muted }]}>
            <Cake size={16} color={fg} />
          </View>
          <View style={styles.eventBody}>
            <Text style={[styles.eventTitle, { color: fg }]}>{copy.play.calendar.mine}</Text>
          </View>
        </View>
      );
    }
    if (ev.kind === "holiday") {
      return (
        <View
          key={`holiday-${ev.name}-${idx}`}
          style={[styles.eventRow, { backgroundColor: bg, borderColor: border }]}
        >
          <View style={[styles.eventIconCircle, { backgroundColor: muted }]}>
            <CalendarDays size={16} color={mutedFg} />
          </View>
          <View style={styles.eventBody}>
            <Text style={[styles.eventTitle, { color: fg }]}>{ev.name}</Text>
            <Text style={[styles.eventSub, { color: mutedFg }]}>
              {copy.play.calendar.filters.holiday}
            </Text>
          </View>
        </View>
      );
    }
    const scale = safeScale(ev.job.character.color);
    return (
      <View
        key={`job-${ev.job.jobId}-${idx}`}
        style={[
          styles.eventRow,
          {
            backgroundColor: ev.job.isSaved ? scale.wall[colorMode] : bg,
            borderColor: ev.job.isSaved ? border : scale.mark[colorMode],
            borderStyle: ev.job.isSaved ? "solid" : "dashed",
          },
        ]}
      >
        <View style={[styles.jobColorDot, { backgroundColor: scale.mark[colorMode] }]} />
        <View style={styles.eventBody}>
          <Text style={[styles.eventTitle, { color: fg }]} numberOfLines={1}>
            {shortName(ev.job.character)} · {ev.job.name}
          </Text>
          <Text style={[styles.eventSub, { color: mutedFg }]}>
            {ev.job.slotsText} ·{" "}
            {ev.job.isSaved ? copy.play.schedule.states.saved : copy.play.schedule.states.draft}
          </Text>
        </View>
      </View>
    );
  };

  const pendingList = useMemo(() => {
    if (!activeBoard) return [];
    const list = pendingJobs(activeBoard);
    return whoChar ? list.filter((j) => j.character_id === whoChar.id) : list;
  }, [activeBoard, whoChar]);

  const toSaveSummary = useMemo(() => {
    if (!activeBoard) return { saving: [], started: [] };
    return toSave(activeBoard);
  }, [activeBoard]);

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
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.play.cards.calendar.name}</Text>

        {schedule.enabled ? (
          <View style={[styles.modeSwitch, { backgroundColor: muted }]}>
            {(["month", "week"] as const).map((m) => {
              const active = viewMode === m;
              return (
                <Pressable
                  key={m}
                  onPress={() => handleSwitchMode(m)}
                  style={[
                    styles.modeBtn,
                    active && { backgroundColor: bg },
                  ]}
                >
                  <Text
                    style={[
                      styles.modeBtnText,
                      { color: active ? fg : mutedFg, fontWeight: active ? "600" : "400" },
                    ]}
                  >
                    {copy.play.calendar.views[m]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : (
          <View style={styles.headerSpacer} />
        )}
      </View>

      {whoChar ? (
        <View
          style={[
            styles.whoBar,
            { backgroundColor: muted, borderBottomColor: border },
          ]}
        >
          <Text style={[styles.whoText, { color: fg }]} numberOfLines={1}>
            {copy.play.calendar.onlyHer(whoChar.name)}
          </Text>
          <Pressable
            onPress={() => setWhoFilter(null)}
            accessibilityRole="button"
            accessibilityLabel={copy.play.calendar.showAll}
            style={styles.whoClose}
          >
            <X size={16} color={mutedFg} />
          </Pressable>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      ) : viewMode === "month" || !openSchedule ? (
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
          {/* Month navigation */}
          <View style={styles.monthNav}>
            <Pressable
              onPress={() => setShownMonth((m) => shiftMonth(m, -1))}
              accessibilityRole="button"
              accessibilityLabel={copy.play.calendar.previousMonth}
              style={styles.navIconBtn}
            >
              <ChevronLeft size={20} color={fg} />
            </Pressable>

            <View style={styles.monthTitleGroup}>
              <Text style={[styles.monthTitle, { color: fg }]}>
                {copy.play.calendar.month(shownMonth.year, shownMonth.month)}
              </Text>
              {!isCurrentMonth ? (
                <Pressable
                  onPress={() => {
                    setShownMonth(monthOf(today));
                    setSelectedDate(today);
                  }}
                  style={[styles.todayPill, { borderColor: border }]}
                >
                  <Text style={[styles.todayPillText, { color: fg }]}>
                    {copy.play.calendar.today}
                  </Text>
                </Pressable>
              ) : null}
            </View>

            <Pressable
              onPress={() => setShownMonth((m) => shiftMonth(m, 1))}
              accessibilityRole="button"
              accessibilityLabel={copy.play.calendar.nextMonth}
              style={styles.navIconBtn}
            >
              <ChevronRight size={20} color={fg} />
            </Pressable>
          </View>

          {/* Filter chips */}
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterRow}
          >
            {availableKinds.map((kind) => {
              const active = shown.includes(kind);
              return (
                <Pressable
                  key={kind}
                  onPress={() => toggleKind(kind)}
                  style={[
                    styles.filterChip,
                    {
                      backgroundColor: active ? fg : muted,
                      borderColor: active ? fg : border,
                    },
                  ]}
                >
                  <Text style={[styles.filterChipText, { color: active ? bg : fg }]}>
                    {copy.play.calendar.filters[kind]}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>

          {/* Weekday header */}
          <View style={styles.weekHeadRow}>
            {copy.play.calendar.weekHeads.map((label) => (
              <Text key={label} style={[styles.weekHeadCell, { color: mutedFg }]}>
                {label}
              </Text>
            ))}
          </View>

          {/* 7-column Month Grid */}
          <View style={styles.monthGrid}>
            {cells.map((cell) => {
              const evs = eventsOn(cell.date, calendarData, shown);
              const isSelected = cell.date === selectedDate;
              const dayNum = partsOf(cell.date).day;

              const dotColors = evs.slice(0, 4).map((ev) => {
                if (ev.kind === "character") return safeScale(ev.character.color).mark[colorMode];
                if (ev.kind === "schedule") return safeScale(ev.job.character.color).mark[colorMode];
                if (ev.kind === "producer") return fg;
                return mutedFg;
              });

              return (
                <Pressable
                  key={cell.date}
                  onPress={() => {
                    setSelectedDate(cell.date);
                    if (!cell.isInMonth) setShownMonth(monthOf(cell.date));
                  }}
                  style={[
                    styles.dayCell,
                    isSelected && { backgroundColor: muted, borderRadius: 10 },
                  ]}
                >
                  <View
                    style={[
                      styles.dayNumWrap,
                      cell.isToday && { backgroundColor: fg },
                    ]}
                  >
                    <Text
                      style={[
                        styles.dayNum,
                        {
                          color: cell.isToday
                            ? bg
                            : cell.isInMonth
                              ? fg
                              : mutedFg,
                          opacity: cell.isInMonth || cell.isToday ? 1 : 0.4,
                        },
                      ]}
                    >
                      {dayNum}
                    </Text>
                  </View>
                  <View style={styles.cellDots}>
                    {dotColors.map((dotColor, i) => (
                      <View
                        key={i}
                        style={[styles.cellDot, { backgroundColor: dotColor }]}
                      />
                    ))}
                  </View>
                </Pressable>
              );
            })}
          </View>

          {/* Selected day details */}
          <View style={[styles.detailSection, { borderTopColor: border }]}>
            <Text style={[styles.detailDateTitle, { color: fg }]}>{selectedLabel}</Text>

            {shown.length === 0 ? (
              <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                {copy.play.calendar.nothingShown}
              </Text>
            ) : openSchedule && awaitsPast(selectedDate, openSchedule, pastWeeks) ? (
              <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                {copy.play.loading}
              </Text>
            ) : selectedEvents.length === 0 ? (
              <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                {copy.play.calendar.noEvents}
              </Text>
            ) : (
              <View style={styles.eventList}>
                {selectedEvents.map(renderEventRow)}
              </View>
            )}
          </View>
        </ScrollView>
      ) : (
        /* Week View (Schedule) */
        <View style={styles.flex}>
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
            {activeWeekPage ? (
              <>
                <View style={styles.monthNav}>
                  <Pressable
                    disabled={!activeWeekPage.hasPrevious}
                    onPress={() => setChosenWeek(activeWeekPage.previous)}
                    style={[
                      styles.navIconBtn,
                      { opacity: activeWeekPage.hasPrevious ? 1 : 0.3 },
                    ]}
                  >
                    <ChevronLeft size={20} color={fg} />
                  </Pressable>

                  <View style={styles.monthTitleGroup}>
                    <Text style={[styles.monthTitle, { color: fg }]}>
                      {activeWeekPage.title ? `${activeWeekPage.title} · ` : ""}
                      {copy.play.calendar.date(
                        partsOf(activeWeekPage.id).month,
                        partsOf(activeWeekPage.id).day,
                      )}{" "}
                      –{" "}
                      {copy.play.calendar.date(
                        partsOf(addDays(activeWeekPage.id, 6)).month,
                        partsOf(addDays(activeWeekPage.id, 6)).day,
                      )}
                    </Text>
                    {activeWeekPage.hasBackToThisWeek ? (
                      <Pressable
                        onPress={() => setChosenWeek(null)}
                        style={[styles.todayPill, { borderColor: border }]}
                      >
                        <Text style={[styles.todayPillText, { color: fg }]}>
                          {copy.play.schedule.backToThisWeek}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>

                  <Pressable
                    disabled={!activeWeekPage.hasNext}
                    onPress={() => setChosenWeek(activeWeekPage.next)}
                    style={[
                      styles.navIconBtn,
                      { opacity: activeWeekPage.hasNext ? 1 : 0.3 },
                    ]}
                  >
                    <ChevronRight size={20} color={fg} />
                  </Pressable>
                </View>

                {scheduleNotice ? (
                  <View style={[styles.noticeBox, { backgroundColor: muted }]}>
                    <Text style={[styles.noticeText, { color: fg }]}>{scheduleNotice}</Text>
                  </View>
                ) : null}

                {!activeWeekPage.week ? (
                  <View style={styles.centerBlock}>
                    <ActivityIndicator size="small" color={fg} />
                  </View>
                ) : !activeWeekPage.week.published ? (
                  <View style={styles.centerBlock}>
                    <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                      {copy.play.schedule.unpublished}
                    </Text>
                  </View>
                ) : activeWeekPage.isPast &&
                  !hasSavedShown(activeWeekPage.week, whoChar?.id ?? null) ? (
                  <View style={styles.centerBlock}>
                    <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                      {whoChar
                        ? copy.play.schedule.emptyWeekHers
                        : copy.play.schedule.emptyWeek}
                    </Text>
                  </View>
                ) : activeBoard ? (
                  <>
                    {/* 7 days x 3 slots */}
                    <View style={styles.slotHeadsRow}>
                      <View style={styles.dayLabelCol} />
                      {copy.play.schedule.slots.map((slotLabel) => (
                        <Text
                          key={slotLabel}
                          style={[styles.slotHeadText, { color: mutedFg }]}
                        >
                          {slotLabel}
                        </Text>
                      ))}
                    </View>

                    <View style={styles.weekRows}>
                      {weekGrid(activeBoard, whoChar?.id ?? null).map((rowItems, dayIdx) => {
                        const dateStr = addDays(activeBoard.week.id, dayIdx);
                        const dParts = partsOf(dateStr);
                        return (
                          <View key={dayIdx} style={styles.weekRow}>
                            <View style={styles.dayLabelCol}>
                              <Text style={[styles.weekDayText, { color: fg }]}>
                                {copy.play.schedule.weekdays[dayIdx]}
                              </Text>
                              <Text style={[styles.weekDateSub, { color: mutedFg }]}>
                                {dParts.month}/{dParts.day}
                              </Text>
                            </View>

                            <View style={styles.weekSlotsContainer}>
                              {rowItems.map((item, idx) => {
                                if (item.kind === "empty") {
                                  return (
                                    <View
                                      key={`empty-${dayIdx}-${idx}`}
                                      style={[
                                        styles.slotCell,
                                        {
                                          flex: 1,
                                          borderColor: border,
                                          backgroundColor:
                                            item.when === "past" ? muted : bg,
                                          opacity: item.when === "past" ? 0.45 : 1,
                                        },
                                      ]}
                                    >
                                      {item.when === "now" ? (
                                        <Text style={[styles.slotHint, { color: mutedFg }]}>
                                          {copy.play.schedule.underWay}
                                        </Text>
                                      ) : null}
                                    </View>
                                  );
                                }
                                if (item.kind === "hidden") {
                                  return (
                                    <View
                                      key={`hidden-${dayIdx}-${idx}`}
                                      style={[
                                        styles.slotCell,
                                        {
                                          flex: 1,
                                          borderColor: border,
                                          backgroundColor: muted,
                                          opacity: 0.35,
                                        },
                                      ]}
                                    />
                                  );
                                }
                                const { occupant, state: blockSt } = item;
                                const her = charById.get(occupant.job.character_id);
                                const scale = safeScale(her?.color ?? "#1c2a4a");
                                const isDraft = !occupant.isSaved;
                                return (
                                  <Pressable
                                    key={`blk-${occupant.job.id}`}
                                    disabled={!isDraft}
                                    onPress={() => {
                                      if (!isDraft) return;
                                      Alert.alert(
                                        `${her ? shortName(her) : occupant.job.character_id} · ${occupant.job.name}`,
                                        whenText(occupant.placement, occupant.job),
                                        [
                                          { text: copy.common.cancel, style: "cancel" },
                                          {
                                            text: copy.play.schedule.takeBack,
                                            style: "destructive",
                                            onPress: () => handleRemoveDraft(occupant.job.id),
                                          },
                                        ],
                                      );
                                    }}
                                    style={[
                                      styles.slotCell,
                                      {
                                        flex: occupant.job.length,
                                        backgroundColor: isDraft
                                          ? bg
                                          : scale.wall[colorMode],
                                        borderColor:
                                          blockSt === "started"
                                            ? danger
                                            : blockSt === "now" || isDraft
                                              ? scale.mark[colorMode]
                                              : border,
                                        borderWidth:
                                          blockSt === "now" || blockSt === "started" ? 1.5 : 1,
                                        borderStyle: isDraft ? "dashed" : "solid",
                                      },
                                    ]}
                                  >
                                    <Text
                                      style={[styles.blockWho, { color: fg }]}
                                      numberOfLines={1}
                                    >
                                      {her ? shortName(her) : occupant.job.character_id}
                                    </Text>
                                    <Text
                                      style={[styles.blockName, { color: mutedFg }]}
                                      numberOfLines={1}
                                    >
                                      {occupant.job.name}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </View>
                        );
                      })}
                    </View>

                    {/* Pending jobs section */}
                    {!activeWeekPage.isPast ? (
                      <View style={[styles.pendingSection, { borderTopColor: border }]}>
                        <View style={styles.pendingHeader}>
                          <Text style={[styles.detailDateTitle, { color: fg }]}>
                            {copy.play.schedule.pending.title(pendingList.length)}
                          </Text>
                          <Text style={[styles.eventSub, { color: mutedFg }]}>
                            {copy.play.schedule.pending.left(freeSlots(activeBoard))} ·{" "}
                            {expiry(activeBoard).text}
                          </Text>
                        </View>

                        {pendingList.length === 0 ? (
                          <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                            {copy.play.schedule.pending.allPlaced}
                          </Text>
                        ) : (
                          <View style={styles.eventList}>
                            {pendingList.map((job) => {
                              const her = charById.get(job.character_id);
                              const scale = safeScale(her?.color ?? "#1c2a4a");
                              return (
                                <Pressable
                                  key={job.id}
                                  onPress={() => setPickingJob(job)}
                                  style={({ pressed }) => [
                                    styles.eventRow,
                                    {
                                      borderColor: border,
                                      backgroundColor: pressed ? muted : bg,
                                    },
                                  ]}
                                >
                                  <View
                                    style={[
                                      styles.jobColorDot,
                                      { backgroundColor: scale.mark[colorMode] },
                                    ]}
                                  />
                                  <View style={styles.eventBody}>
                                    <Text style={[styles.eventTitle, { color: fg }]}>
                                      {her ? shortName(her) : job.character_id} · {job.name}
                                    </Text>
                                    <Text style={[styles.eventSub, { color: mutedFg }]}>
                                      {jobNote(job)}
                                      {job.note ? ` · ${job.note}` : ""}
                                    </Text>
                                  </View>
                                  <ChevronRight size={16} color={mutedFg} />
                                </Pressable>
                              );
                            })}
                          </View>
                        )}
                      </View>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
          </ScrollView>

          {activeBoard && activeBoard.drafts.length > 0 ? (
            <SafeAreaView
              edges={["bottom"]}
              style={[
                styles.draftSaveBar,
                { backgroundColor: bg, borderTopColor: border },
              ]}
            >
              <View style={styles.draftSaveInner}>
                <View style={styles.eventBody}>
                  <Text style={[styles.eventTitle, { color: fg }]}>
                    {copy.play.schedule.drafts(activeBoard.drafts.length)}
                  </Text>
                  <Text style={[styles.eventSub, { color: mutedFg }]}>
                    {copy.play.schedule.draftsNote}
                  </Text>
                </View>
                <Pressable
                  onPress={() => setConfirmSaveOpen(true)}
                  style={({ pressed }) => [
                    styles.savePillBtn,
                    { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
                  ]}
                >
                  <Text style={[styles.savePillBtnText, { color: bg }]}>
                    {copy.play.schedule.save}
                  </Text>
                </Pressable>
              </View>
            </SafeAreaView>
          ) : null}
        </View>
      )}

      {/* Pick slot modal for pending job */}
      <Modal
        visible={pickingJob !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPickingJob(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: bg, borderColor: border }]}>
            <View style={styles.modalTop}>
              <Text style={[styles.modalTitle, { color: fg }]} numberOfLines={1}>
                {pickingJob ? copy.play.schedule.placeAt(pickingJob.name) : ""}
              </Text>
              <Pressable onPress={() => setPickingJob(null)} style={styles.whoClose}>
                <X size={18} color={mutedFg} />
              </Pressable>
            </View>
            {pickingJob && activeBoard ? (
              (() => {
                const options = startsFor(activeBoard, pickingJob);
                if (options.length === 0) {
                  return (
                    <Text style={[styles.emptyDetail, { color: mutedFg }]}>
                      {copy.play.schedule.nowhere}
                    </Text>
                  );
                }
                return (
                  <ScrollView style={styles.slotOptionsList}>
                    {options.map((cell) => (
                      <Pressable
                        key={`${cell.day}-${cell.slot}`}
                        onPress={() => handlePlaceDraft(pickingJob, cell.day, cell.slot)}
                        style={({ pressed }) => [
                          styles.slotOptionRow,
                          {
                            borderBottomColor: border,
                            backgroundColor: pressed ? muted : bg,
                          },
                        ]}
                      >
                        <Text style={[styles.eventTitle, { color: fg }]}>
                          {cellText(cell)}
                        </Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                );
              })()
            ) : null}
          </View>
        </View>
      </Modal>

      {/* Confirm schedule save modal */}
      <Modal
        visible={confirmSaveOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setConfirmSaveOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: bg, borderColor: border }]}>
            <Text style={[styles.modalTitle, { color: fg }]}>
              {copy.play.schedule.confirm.title(toSaveSummary.saving.length)}
            </Text>
            <Text style={[styles.eventSub, { color: mutedFg }]}>
              {copy.play.schedule.confirm.description}
            </Text>
            {activeBoard ? (
              <ScrollView style={styles.slotOptionsList}>
                {confirmRows(activeBoard, toSaveSummary.saving).map(({ placement, job, when }) => {
                  const her = charById.get(job.character_id);
                  return (
                    <View
                      key={placement.job_id}
                      style={[styles.slotOptionRow, { borderBottomColor: border }]}
                    >
                      <Text style={[styles.eventTitle, { color: fg }]}>
                        {her ? shortName(her) : job.character_id} · {job.name}
                      </Text>
                      <Text style={[styles.eventSub, { color: mutedFg }]}>{when}</Text>
                    </View>
                  );
                })}
              </ScrollView>
            ) : null}
            <View style={styles.modalBtns}>
              <Pressable
                disabled={savingSchedule}
                onPress={() => setConfirmSaveOpen(false)}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  styles.flex,
                  { borderColor: border, backgroundColor: pressed ? muted : bg },
                ]}
              >
                <Text style={[styles.outlineBtnText, { color: fg }]}>
                  {copy.play.schedule.confirm.cancel}
                </Text>
              </Pressable>
              <Pressable
                disabled={savingSchedule}
                onPress={() => void handleSaveSchedule()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  styles.flex,
                  { backgroundColor: fg, opacity: savingSchedule ? 0.5 : pressed ? 0.85 : 1 },
                ]}
              >
                {savingSchedule ? (
                  <ActivityIndicator size="small" color={bg} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: bg }]}>
                    {copy.play.schedule.confirm.save}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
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
  modeSwitch: {
    flexDirection: "row",
    borderRadius: 8,
    padding: 2,
    marginRight: 8,
  },
  modeBtn: {
    minWidth: 44,
    height: 36,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
  },
  modeBtnText: {
    fontSize: 13,
  },
  whoBar: {
    minHeight: 44,
    paddingLeft: 16,
    paddingRight: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  whoText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "500",
  },
  whoClose: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  centerBlock: {
    paddingVertical: 40,
    alignItems: "center",
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 36,
    gap: 14,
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
    fontSize: 16,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  todayPill: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  todayPillText: {
    fontSize: 12,
    fontWeight: "500",
  },
  filterRow: {
    gap: 8,
  },
  filterChip: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  filterChipText: {
    fontSize: 13,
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
  dayCell: {
    width: "14.285%",
    minHeight: 50,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 4,
    gap: 4,
  },
  dayNumWrap: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  dayNum: {
    fontSize: 14,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  cellDots: {
    flexDirection: "row",
    gap: 3,
    minHeight: 6,
    alignItems: "center",
  },
  cellDot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  detailSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    gap: 10,
  },
  detailDateTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyDetail: {
    fontSize: 13,
    lineHeight: 19,
  },
  eventList: {
    gap: 8,
  },
  eventRow: {
    minHeight: 54,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  eventAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
  },
  eventIconCircle: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  jobColorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
  },
  eventBody: {
    flex: 1,
    gap: 2,
  },
  eventTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  eventSub: {
    fontSize: 12,
    lineHeight: 17,
  },
  noticeBox: {
    borderRadius: 10,
    padding: 12,
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 18,
  },
  slotHeadsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dayLabelCol: {
    width: 44,
    alignItems: "center",
  },
  slotHeadText: {
    flex: 1,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "500",
  },
  weekRows: {
    gap: 6,
  },
  weekRow: {
    flexDirection: "row",
    alignItems: "stretch",
    gap: 6,
  },
  weekDayText: {
    fontSize: 12,
    fontWeight: "600",
  },
  weekDateSub: {
    fontSize: 10,
    fontVariant: ["tabular-nums"],
  },
  weekSlotsContainer: {
    flex: 1,
    flexDirection: "row",
    gap: 6,
  },
  slotCell: {
    minHeight: 50,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 6,
    paddingVertical: 5,
    justifyContent: "center",
  },
  slotHint: {
    fontSize: 10,
    textAlign: "center",
  },
  blockWho: {
    fontSize: 11,
    fontWeight: "600",
  },
  blockName: {
    fontSize: 11,
  },
  pendingSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
    gap: 10,
  },
  pendingHeader: {
    gap: 2,
  },
  draftSaveBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  draftSaveInner: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 12,
  },
  savePillBtn: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  savePillBtnText: {
    fontSize: 14,
    fontWeight: "600",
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
    padding: 16,
    gap: 12,
    maxHeight: "78%",
  },
  modalTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  modalTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: "700",
  },
  slotOptionsList: {
    maxHeight: 280,
  },
  slotOptionRow: {
    minHeight: 48,
    justifyContent: "center",
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  modalBtns: {
    flexDirection: "row",
    gap: 10,
  },
  primaryBtn: {
    minHeight: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  outlineBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
});
