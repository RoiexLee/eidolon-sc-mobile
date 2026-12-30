import { copy } from "@/i18n";
import {
  achievementRow,
  achievementsSeenUpTo,
  COMPLETE,
  completeRow,
  getHerAchievements,
  keepAchievementsSeenUpTo,
  latestUnlock,
  unseenRows as unseenAchievementRows,
  type HerAchievements,
} from "@/lib/achievements";
import {
  badgeOf,
  cueText,
  getAffinity,
  TIERS,
  untilText,
  type AffinityStatus,
} from "@/lib/affinity";
import {
  ApiError,
  createConversation,
  deleteConversation,
  getAccount,
  getPhoto,
  getProfile,
  listCharacters,
  listConversations,
  listMessages,
  photoImageUrl,
  sendTurn,
  type Account,
  type CallEvent,
  type Character,
  type EventKind,
  type ListedConversation,
  type Look,
  type Segment,
} from "@/lib/api";
import { loadAppearance, withAppearance, type Appearance } from "@/lib/appearance";
import { keepCalendarMode } from "@/lib/calendar";
import { backendEnd, droppedEnd, endCard, startFailedEnd, type CallEnd } from "@/lib/callEnd";
import { loadCallPreferences, saveCallPreferences } from "@/lib/callPreferences";
import { callTime, showTime } from "@/lib/callTime";
import { eventText } from "@/lib/conversationEvents";
import {
  conversationLog,
  emptyLog,
  pendingPhotos,
  type ConversationLog,
  type Entry,
} from "@/lib/conversationLog";
import { imageColorScale } from "@/lib/imageColor";
import { localOwnKeys } from "@/lib/localOwnKeys";
import { lookingUpText } from "@/lib/lookingUp";
import { linesOf, type Line } from "@/lib/messageLines";
import { pastDay, pastRows, type PastRow } from "@/lib/pastConversations";
import { photoFailureNote, photosUsedUpText } from "@/lib/photoFailure";
import { getSchedule } from "@/lib/schedule";
import { isUnseen } from "@/lib/seenOnDevice";
import {
  findOutfit,
  loadOutfitChoice,
  LOOKS,
  readOutfitList,
  saveOutfitChoice,
  wornOutfit,
  type Look as OutfitLook,
  type OutfitCard,
} from "@/lib/standOutfit";
import { detectTimezone } from "@/lib/timezone";
import {
  getCallSpeakerEnabled,
  setCallSpeakerEnabled,
  startCall,
  type Call,
  type CallHandlers,
} from "@mobile/adapters/call.native";
import {
  createNativeReadAloudController,
  saidOf,
  type Said,
} from "@mobile/adapters/readAloud.native";
import { CharacterAvatar } from "@mobile/components/CharacterAvatar";
import { ReadAloudBar } from "@mobile/components/ReadAloudBar";
import { TierHeart } from "@mobile/components/TierHeart";
import { emitAppEvent, subscribeAppEvent } from "@mobile/runtime/appEvents";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import * as Haptics from "expo-haptics";
import { Image } from "expo-image";
import { useFocusEffect, useLocalSearchParams, useRouter, type Href } from "expo-router";
import { StatusBar } from "expo-status-bar";
import {
  ArrowDown,
  ArrowUp,
  CalendarDays,
  Camera,
  CameraOff,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleCheck,
  CloudDrizzle,
  Copy,
  Ellipsis,
  Gift,
  History,
  Hourglass,
  ImageOff,
  Keyboard,
  MessageCircleOff,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Share2,
  Shirt,
  SquarePen,
  Trash2,
  Trophy,
  Volume1,
  Volume2,
  X,
} from "lucide-react-native";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  NativeModules,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

const t = copy.conversation;
const achCopy = copy.achievements;

type CallPhase = "idle" | "dialing" | "connected" | "ended";

type ViewingPast = {
  id: string;
  at: string;
  ended: boolean;
  loading: boolean;
  error: string | null;
  log: ConversationLog;
};

type BubbleActionTarget = {
  said: Said | null;
  copyText: string;
};

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

function formatBubbleTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function resolveStartFailure(e: unknown): CallEnd {
  if (e instanceof ApiError) {
    if (e.code === "own_key") {
      return { reason: "own_key", detail: e.message, counts: false };
    }
    if (e.cooldownUntil) {
      return {
        reason: "cooldown",
        detail: null,
        counts: false,
        cooldownUntil: e.cooldownUntil,
      };
    }
  }
  return startFailedEnd(e);
}

async function copyTextToDevice(text: string): Promise<boolean> {
  const nativeClipboard = (
    NativeModules as Record<string, { setString?: (val: string) => void } | undefined>
  ).Clipboard;
  if (nativeClipboard && typeof nativeClipboard.setString === "function") {
    try {
      nativeClipboard.setString(text);
      return true;
    } catch {
      // Fall through to system share sheet.
    }
  }
  try {
    await Share.share({ message: text });
    return true;
  } catch {
    return false;
  }
}

function EventLineIcon({ kind, color }: { kind: EventKind; color: string }) {
  switch (kind) {
    case "hung_up":
      return <PhoneOff size={13} color={color} />;
    case "gift":
      return <Gift size={13} color={color} />;
    case "ended":
      return <MessageCircleOff size={13} color={color} />;
    case "unwell":
      return <CloudDrizzle size={13} color={color} />;
  }
}

function formatPastPreview(row: PastRow, charName: string): string {
  const p = row.preview;
  if (p.from === null) return copy.conversationList.nothingSaidYet;
  if (p.from === "event") return eventText(p, charName);
  if (p.from === "you") return copy.conversationList.you(p.text);
  if (p.from === "her") return p.photo ? `[照片] ${p.text}` : p.text;
  return "";
}

export default function ConversationScreen() {
  const params = useLocalSearchParams<{ characterId: string | string[] }>();
  const characterId = Array.isArray(params.characterId)
    ? params.characterId[0]
    : params.characterId;

  const isDark = useColorScheme() === "dark";
  const mode: "light" | "dark" = isDark ? "dark" : "light";
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [account, setAccount] = useState<Account | null>(null);
  const [rawCharacter, setRawCharacter] = useState<Character | null>(null);
  const [appearance, setAppearance] = useState<Appearance>({ scspAvatars: false });
  const [timeZone, setTimeZone] = useState<string>(() => detectTimezone());
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [ownKeysVersion, setOwnKeysVersion] = useState(0);

  const [log, dispatchLog] = useReducer(conversationLog, emptyLog);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [lookingUp, setLookingUp] = useState<Look[] | null>(null);
  const [turnError, setTurnError] = useState<{ message: string; isOwnKey: boolean } | null>(null);
  const [copyToast, setCopyToast] = useState<string | null>(null);

  // Affinity, achievements, schedule
  const [affinity, setAffinity] = useState<AffinityStatus | null>(null);
  const [affinityCue, setAffinityCue] = useState<{ key: number; up: boolean } | null>(null);
  const [affinityModalOpen, setAffinityModalOpen] = useState(false);
  const [cooldownNow, setCooldownNow] = useState<number>(() => Date.now());

  const [herAchievements, setHerAchievements] = useState<HerAchievements | null>(null);
  const [achievementsSeenAt, setAchievementsSeenAt] = useState<string | null>(null);
  const [achievementsSeenBeforeOpen, setAchievementsSeenBeforeOpen] = useState<string | null>(null);
  const [achievementsModalOpen, setAchievementsModalOpen] = useState(false);

  const [scheduleEnabled, setScheduleEnabled] = useState(false);

  // Overflow menu & past conversations & outfits
  const [menuOpen, setMenuOpen] = useState(false);
  const [conversations, setConversations] = useState<ListedConversation[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [viewingPast, setViewingPast] = useState<ViewingPast | null>(null);

  const [outfitsOpen, setOutfitsOpen] = useState(false);
  const [outfitCards, setOutfitCards] = useState<OutfitCard[] | null>(null);
  const [outfitsLoading, setOutfitsLoading] = useState(false);
  const [outfitsError, setOutfitsError] = useState(false);
  const [wornOutfitId, setWornOutfitId] = useState<string | null>(null);
  const [pickedOutfitId, setPickedOutfitId] = useState<string | null>(null);
  const [cardLooks, setCardLooks] = useState<Record<string, OutfitLook>>({});

  // Bubble long-press menu & fullscreen photo viewer
  const [bubbleAction, setBubbleAction] = useState<BubbleActionTarget | null>(null);
  const [viewerPhotoUrl, setViewerPhotoUrl] = useState<string | null>(null);

  // Voice call state
  const [callPhase, setCallPhase] = useState<CallPhase>("idle");
  const [callExpanded, setCallExpanded] = useState(false);
  const [callSince, setCallSince] = useState<number | null>(null);
  const [callMaxSeconds, setCallMaxSeconds] = useState<number | null>(null);
  const [callNow, setCallNow] = useState<number>(() => Date.now());
  const [callEnded, setCallEnded] = useState<{ end: CallEnd; seconds: number | null } | null>(null);
  const [micMuted, setMicMuted] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(() => getCallSpeakerEnabled());
  const [textOnly, setTextOnly] = useState(() => loadCallPreferences().muted);
  const [callTypingOpen, setCallTypingOpen] = useState(false);
  const [callTypingDraft, setCallTypingDraft] = useState("");
  const [callHearing, setCallHearing] = useState("");
  const [callTypedLine, setCallTypedLine] = useState<string | null>(null);
  const [callLookingUp, setCallLookingUp] = useState<Look[] | null>(null);
  const [currentLine, setCurrentLine] = useState<Segment | null>(null);
  const [previousLine, setPreviousLine] = useState<Segment | null>(null);

  const listRef = useRef<FlatList<Line>>(null);
  const callRef = useRef<Call | null>(null);
  const callStartAbortRef = useRef<AbortController | null>(null);
  const attemptIdRef = useRef(0);
  const backendEndRef = useRef<CallEnd | null>(null);
  const callSinceRef = useRef<number | null>(null);
  const callSegmentsRef = useRef<Segment[]>([]);
  const activeSegmentIdxRef = useRef<number>(0);
  const currentLineRef = useRef<Segment | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const turnAbortRef = useRef<AbortController | null>(null);
  const cueTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conversationIdRef = useRef<string | null>(null);
  conversationIdRef.current = conversationId;
  const accountRef = useRef<Account | null>(null);
  accountRef.current = account;
  const callPhaseRef = useRef<CallPhase>(callPhase);
  callPhaseRef.current = callPhase;
  const sendingRef = useRef(sending);
  sendingRef.current = sending;
  const textOnlyRef = useRef(textOnly);
  textOnlyRef.current = textOnly;

  const character = useMemo(() => {
    if (!rawCharacter) return null;
    return withAppearance([rawCharacter], appearance)[0] ?? rawCharacter;
  }, [appearance, rawCharacter]);

  const readAloudController = useMemo(
    () => createNativeReadAloudController(account?.id ?? "local"),
    [account?.id],
  );

  useEffect(() => {
    return () => {
      readAloudController.dispose();
    };
  }, [readAloudController]);

  const canReadAloud = useMemo(() => {
    if (!account) return false;
    void ownKeysVersion;
    return account.deployer_tts === true || localOwnKeys(account.id).tts !== undefined;
  }, [account, ownKeysVersion]);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const cardBg = isDark ? "#141414" : "#ffffff";
  const menuBg = isDark ? "#1c1c1e" : "#ffffff";
  const menuBorder = isDark ? "#333333" : "#e5e5e5";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const producerInk = isDark ? "#a9c6f5" : "#1c2a4a";
  const onProducerInk = isDark ? "#14171d" : "#fbfcfe";
  const herBubble = isDark ? "#2b2e33" : "#ffffff";
  const hangUpRed = "#c8283c";

  const scale = useMemo(
    () => safeScale(character?.color ?? "#1c2a4a"),
    [character?.color],
  );

  const showToast = useCallback((msg: string) => {
    setCopyToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopyToast(null);
    }, 1800);
  }, []);

  const triggerAffinityCue = useCallback((up: boolean) => {
    setAffinityCue({ key: Date.now(), up });
    if (cueTimerRef.current) clearTimeout(cueTimerRef.current);
    cueTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setAffinityCue(null);
    }, 2600);
  }, []);

  const refreshSideState = useCallback(
    async (userId?: string) => {
      if (!characterId) return;
      const [aff, ach, sched, prof] = await Promise.all([
        getAffinity(characterId).catch(() => null),
        getHerAchievements(characterId).catch(() => null),
        getSchedule().catch(() => null),
        getProfile().catch(() => null),
      ]);
      if (!mountedRef.current) return;
      setAffinity(aff);
      setHerAchievements(ach);
      setScheduleEnabled(sched?.enabled === true);
      if (prof?.timezone) setTimeZone(prof.timezone);
      else setTimeZone(detectTimezone());
      const uid = userId ?? accountRef.current?.id;
      if (uid) {
        setAchievementsSeenAt(achievementsSeenUpTo(uid, characterId));
      }
    },
    [characterId],
  );

  const openOrCreateConversation = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!characterId) {
      setLoadError("缺少角色参数");
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    setViewingPast(null);
    try {
      const [acc, chars, convs] = await Promise.all([
        getAccount(),
        listCharacters(),
        listConversations(characterId),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      const found = chars.find((c) => c.id === characterId) ?? null;
      if (!found) {
        setLoadError(t.notFound);
        return;
      }
      setAccount(acc);
      setRawCharacter(found);
      setAppearance(loadAppearance(acc.id));
      setConversations(convs);
      setAchievementsSeenAt(achievementsSeenUpTo(acc.id, characterId));
      setWornOutfitId(
        loadOutfitChoice(characterId) ?? found.stand?.default_outfit.id ?? null,
      );

      let activeConvId = convs[0]?.id ?? null;
      if (!activeConvId) {
        const created = await createConversation(characterId);
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        activeConvId = created.id;
        setConversations([
          {
            ...created,
            title: null,
            last_message: null,
            ended: false,
          },
        ]);
      }
      setConversationId(activeConvId);

      const messages = await listMessages(activeConvId);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      dispatchLog({ type: "loaded", messages });
      emitAppEvent("conversations");
      void refreshSideState(acc.id);
    } catch (e) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setLoadError(e instanceof Error ? e.message : t.loadFailed);
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [characterId, refreshSideState]);

  useEffect(() => {
    void openOrCreateConversation();
  }, [openOrCreateConversation]);

  // Live refresh on focus (e.g. returning from /play/gifts or /settings/own-keys)
  useFocusEffect(
    useCallback(() => {
      const acc = accountRef.current;
      if (!acc || !characterId) return;
      setAppearance(loadAppearance(acc.id));
      setOwnKeysVersion((v) => v + 1);
      setCooldownNow(Date.now());
      void refreshSideState(acc.id);
      const activeId = conversationIdRef.current;
      if (activeId && !sendingRef.current && callPhaseRef.current === "idle") {
        void listMessages(activeId)
          .then((msgs) => {
            if (
              mountedRef.current &&
              conversationIdRef.current === activeId &&
              !sendingRef.current &&
              callPhaseRef.current === "idle"
            ) {
              dispatchLog({ type: "loaded", messages: msgs });
            }
          })
          .catch(() => {});
      }
    }, [characterId, refreshSideState]),
  );

  // Subscribe to app-wide events (SCSP avatars, rewards/gifts, own keys, achievements, profile)
  useEffect(() => {
    const unsubs = [
      subscribeAppEvent("appearance", () => {
        const curr = accountRef.current;
        if (curr) setAppearance(loadAppearance(curr.id));
      }),
      subscribeAppEvent("own-keys", () => {
        setOwnKeysVersion((v) => v + 1);
      }),
      subscribeAppEvent("rewards", () => {
        void refreshSideState();
        const activeId = conversationIdRef.current;
        if (activeId && !sendingRef.current && callPhaseRef.current === "idle") {
          void listMessages(activeId)
            .then((msgs) => {
              if (
                mountedRef.current &&
                conversationIdRef.current === activeId &&
                !sendingRef.current &&
                callPhaseRef.current === "idle"
              ) {
                dispatchLog({ type: "loaded", messages: msgs });
              }
            })
            .catch(() => {});
        }
      }),
      subscribeAppEvent("achievements", () => {
        void refreshSideState();
      }),
      subscribeAppEvent("profile", () => {
        void refreshSideState();
      }),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [refreshSideState]);

  // Poll pending photos in current log
  const pendingPhotoIds = useMemo(() => pendingPhotos(log), [log]);
  useEffect(() => {
    if (pendingPhotoIds.length === 0) return;
    let cancelled = false;
    const poll = () => {
      for (const photoId of pendingPhotoIds) {
        void getPhoto(photoId)
          .then((status) => {
            if (!cancelled && mountedRef.current && status.status !== "pending") {
              dispatchLog({ type: "photo-status", id: photoId, status });
            }
          })
          .catch(() => {});
      }
    };
    const timer = setInterval(poll, 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pendingPhotoIds]);

  // Auto-expire cooldown timer
  useEffect(() => {
    const untilIso = affinity?.cooldown_until;
    if (!untilIso) return;
    const msLeft = Date.parse(untilIso) - Date.now();
    if (msLeft <= 0) {
      setCooldownNow(Date.now());
      return;
    }
    const timer = setTimeout(() => {
      if (mountedRef.current) {
        setCooldownNow(Date.now());
        void refreshSideState();
      }
    }, Math.min(msLeft + 500, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [affinity?.cooldown_until, refreshSideState]);

  // Call clock ticker
  useEffect(() => {
    if (callPhase !== "connected") return;
    setCallNow(Date.now());
    const timer = setInterval(() => setCallNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [callPhase]);

  // Clean up on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      if (cueTimerRef.current) clearTimeout(cueTimerRef.current);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      turnAbortRef.current?.abort();
      turnAbortRef.current = null;
      callStartAbortRef.current?.abort();
      callStartAbortRef.current = null;
      attemptIdRef.current += 1;
      const active = callRef.current;
      callRef.current = null;
      if (active) {
        void active.leave().catch(() => {});
      }
    };
  }, []);

  const isCooling = useMemo(() => {
    if (!affinity?.cooldown_until) return false;
    return Date.parse(affinity.cooldown_until) > cooldownNow;
  }, [affinity?.cooldown_until, cooldownNow]);

  const effectiveAffinity = useMemo<AffinityStatus | null>(() => {
    if (!affinity) return null;
    if (affinity.cooldown_until && !isCooling) {
      return { tier: affinity.tier, cooldown_until: null };
    }
    return affinity;
  }, [affinity, isCooling]);

  const activeLog = viewingPast ? viewingPast.log : log;
  const activeConvIdForReadAloud = viewingPast ? viewingPast.id : conversationId;

  const lines = useMemo(
    () => linesOf(activeLog.entries, new Date(), affinity !== null),
    [activeLog.entries, affinity],
  );

  const isConversationEnded = useMemo(
    () => log.entries.some((e) => e.kind === "event" && e.event === "ended"),
    [log.entries],
  );

  const latestAchUnlock = useMemo(
    () => (herAchievements ? latestUnlock(herAchievements) : null),
    [herAchievements],
  );

  const hasUnseenAchievements = useMemo(
    () =>
      herAchievements !== null &&
      isUnseen(latestAchUnlock, achievementsSeenAt),
    [achievementsSeenAt, herAchievements, latestAchUnlock],
  );

  const unseenAchSet = useMemo(
    () =>
      herAchievements
        ? unseenAchievementRows(herAchievements, achievementsSeenBeforeOpen)
        : new Set<string>(),
    [achievementsSeenBeforeOpen, herAchievements],
  );

  const scrollToBottom = useCallback((animated = true) => {
    requestAnimationFrame(() => {
      listRef.current?.scrollToEnd({ animated });
    });
  }, []);

  useEffect(() => {
    if (lines.length > 0 && !viewingPast?.loading) {
      scrollToBottom(false);
    }
  }, [lines.length, scrollToBottom, viewingPast?.id, viewingPast?.loading]);

  const handleGoOwnKeys = useCallback(() => {
    router.push("/settings/own-keys" as Href);
  }, [router]);

  const handleGoGifts = useCallback(() => {
    if (!characterId) return;
    router.push(`/play/gifts?to=${encodeURIComponent(characterId)}` as Href);
  }, [characterId, router]);

  const handleGoSchedule = useCallback(() => {
    if (!characterId) return;
    if (account) keepCalendarMode(account.id, "week");
    router.push(`/play/calendar?who=${encodeURIComponent(characterId)}` as Href);
  }, [account, characterId, router]);

  const handleSendText = useCallback(async () => {
    const text = draft.trim();
    if (
      !text ||
      !conversationId ||
      !account ||
      sending ||
      isConversationEnded ||
      isCooling ||
      viewingPast !== null
    ) {
      return;
    }

    const controller = new AbortController();
    turnAbortRef.current?.abort();
    turnAbortRef.current = controller;

    setDraft("");
    setTurnError(null);
    setLookingUp(null);
    setSending(true);
    dispatchLog({ type: "submitted", text, at: new Date().toISOString() });
    scrollToBottom(true);

    let done = false;
    let failureMsg: string | null = null;
    let isOwnKeyError = false;
    try {
      for await (const event of sendTurn(
        conversationId,
        text,
        account.id,
        controller.signal,
      )) {
        if (controller.signal.aborted || !mountedRef.current) break;
        if (event.type === "looking-up") {
          setLookingUp(event.what);
          continue;
        }
        if (event.type === "user") {
          dispatchLog({ ...event, at: new Date().toISOString() });
          continue;
        }
        if (event.type === "delta") {
          setLookingUp(null);
          dispatchLog(event);
          scrollToBottom(false);
          continue;
        }
        if (event.type === "photo" || event.type === "photos-used-up") {
          dispatchLog(event);
          continue;
        }
        if (event.type === "done") {
          setLookingUp(null);
          dispatchLog(event);
          if (event.affinity !== undefined) {
            setAffinity(event.affinity);
            setCooldownNow(Date.now());
          }
          if (event.message.affinity) {
            triggerAffinityCue(event.message.affinity.up);
          }
          if (event.rewarded) {
            emitAppEvent("rewards");
            emitAppEvent("achievements");
            void refreshSideState(account.id);
          }
          emitAppEvent("conversations");
          done = true;
          scrollToBottom(true);
          continue;
        }
        if (event.type === "error") {
          setLookingUp(null);
          dispatchLog(event);
          failureMsg = event.message;
          if (event.code === "own_key") {
            isOwnKeyError = true;
          }
        }
      }
      if (!controller.signal.aborted && !done && !failureMsg) {
        failureMsg = "回复中断了，请再试一次";
      }
    } catch (e) {
      if (controller.signal.aborted) {
        // Cancelled on unmount/navigation.
      } else if (e instanceof ApiError) {
        failureMsg = e.message;
        isOwnKeyError = e.code === "own_key" || e.overLimit;
        if (e.cooldownUntil) {
          setAffinity((prev) => ({
            tier: prev?.tier ?? "cold",
            cooldown_until: e.cooldownUntil,
          }));
          setCooldownNow(Date.now());
          failureMsg = null;
        }
      } else {
        failureMsg = e instanceof Error ? e.message : "发送失败，请重试";
      }
    } finally {
      if (turnAbortRef.current === controller) {
        turnAbortRef.current = null;
      }
      if (mountedRef.current) {
        if (failureMsg && !controller.signal.aborted) {
          dispatchLog({ type: "interrupted" });
          setDraft(text);
          setTurnError({ message: failureMsg, isOwnKey: isOwnKeyError });
        }
        setLookingUp(null);
        setSending(false);
      }
    }
  }, [
    account,
    conversationId,
    draft,
    isConversationEnded,
    isCooling,
    refreshSideState,
    scrollToBottom,
    sending,
    triggerAffinityCue,
    viewingPast,
  ]);

  const refreshConversationList = useCallback(async () => {
    if (!characterId) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const list = await listConversations(characterId);
      if (mountedRef.current) setConversations(list);
    } catch (e) {
      if (mountedRef.current) {
        setHistoryError(e instanceof Error ? e.message : t.past.loadFailed);
      }
    } finally {
      if (mountedRef.current) setHistoryLoading(false);
    }
  }, [characterId]);

  const handleOpenHistory = useCallback(() => {
    setMenuOpen(false);
    setHistoryOpen(true);
    void refreshConversationList();
  }, [refreshConversationList]);

  const handleOpenAchievements = useCallback(() => {
    setMenuOpen(false);
    if (!herAchievements) return;
    setAchievementsSeenBeforeOpen(achievementsSeenAt);
    setAchievementsModalOpen(true);
    if (account && characterId && latestAchUnlock) {
      keepAchievementsSeenUpTo(account.id, characterId, latestAchUnlock);
      setAchievementsSeenAt(achievementsSeenUpTo(account.id, characterId));
      emitAppEvent("achievements");
    }
  }, [account, achievementsSeenAt, characterId, herAchievements, latestAchUnlock]);

  const loadOutfits = useCallback(async () => {
    const url = character?.stand?.outfits_url;
    if (!url) return;
    setOutfitsLoading(true);
    setOutfitsError(false);
    try {
      const res = await fetch(url, { credentials: "omit", cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: unknown = await res.json();
      if (!mountedRef.current) return;
      setOutfitCards(readOutfitList(data, url));
    } catch {
      if (mountedRef.current) setOutfitsError(true);
    } finally {
      if (mountedRef.current) setOutfitsLoading(false);
    }
  }, [character?.stand?.outfits_url]);

  const handleOpenOutfits = useCallback(() => {
    setMenuOpen(false);
    if (!character?.stand) return;
    const currentChoice =
      loadOutfitChoice(character.id) ?? character.stand.default_outfit.id;
    setWornOutfitId(currentChoice);
    setPickedOutfitId(currentChoice);
    setOutfitsOpen(true);
    if (outfitCards === null) {
      void loadOutfits();
    }
  }, [character, loadOutfits, outfitCards]);

  const handleBackToCurrent = useCallback(() => {
    readAloudController.stop();
    setViewingPast(null);
  }, [readAloudController]);

  const handlePickPastRow = useCallback(
    async (row: PastRow) => {
      setHistoryOpen(false);
      if (row.isCurrent) {
        handleBackToCurrent();
        return;
      }
      if (row.conversation.id === viewingPast?.id) return;
      readAloudController.stop();
      setViewingPast({
        id: row.conversation.id,
        at: row.preview.at,
        ended: row.conversation.ended,
        loading: true,
        error: null,
        log: emptyLog,
      });
      try {
        const msgs = await listMessages(row.conversation.id);
        if (!mountedRef.current) return;
        setViewingPast((curr) =>
          curr && curr.id === row.conversation.id
            ? {
                ...curr,
                loading: false,
                log: conversationLog(emptyLog, { type: "loaded", messages: msgs }),
              }
            : curr,
        );
      } catch (e) {
        if (!mountedRef.current) return;
        setViewingPast((curr) =>
          curr && curr.id === row.conversation.id
            ? {
                ...curr,
                loading: false,
                error: e instanceof Error ? e.message : t.past.openFailed,
              }
            : curr,
        );
      }
    },
    [handleBackToCurrent, readAloudController, viewingPast?.id],
  );

  const handleCreateNewConversation = useCallback(async () => {
    setMenuOpen(false);
    if (!characterId || historyBusy || sending || callPhase === "dialing" || callPhase === "connected") {
      return;
    }
    setHistoryBusy(true);
    setHistoryError(null);
    readAloudController.stop();
    try {
      const created = await createConversation(characterId);
      if (!mountedRef.current) return;
      setViewingPast(null);
      setConversationId(created.id);
      setTurnError(null);
      setLookingUp(null);
      dispatchLog({ type: "loaded", messages: [] });
      const updated = await listConversations(characterId).catch(() => [
        {
          ...created,
          title: null,
          last_message: null,
          ended: false,
        },
        ...conversations,
      ]);
      if (mountedRef.current) setConversations(updated);
      emitAppEvent("conversations");
      setHistoryOpen(false);
    } catch (e) {
      if (mountedRef.current) {
        setTurnError({
          message: e instanceof Error ? e.message : "新建对话失败",
          isOwnKey: false,
        });
      }
    } finally {
      if (mountedRef.current) setHistoryBusy(false);
    }
  }, [callPhase, characterId, conversations, historyBusy, readAloudController, sending]);

  const confirmDeletePast = useCallback(
    (row: PastRow) => {
      const label = row.conversation.title?.trim() || pastDay(row.preview.at, new Date());
      Alert.alert(t.past.removeTitle(label), t.past.removeDescription, [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: t.past.remove,
          style: "destructive",
          onPress: () => {
            void (async () => {
              if (!characterId || historyBusy) return;
              setHistoryBusy(true);
              setHistoryError(null);
              try {
                await deleteConversation(row.conversation.id);
                if (!mountedRef.current) return;
                readAloudController.forget(row.conversation.id);
                setConversations((prev) =>
                  prev.filter((c) => c.id !== row.conversation.id),
                );
                if (viewingPast?.id === row.conversation.id) {
                  handleBackToCurrent();
                }
                emitAppEvent("conversations");
              } catch (e) {
                if (mountedRef.current) {
                  setHistoryError(
                    e instanceof Error ? e.message : "删除历史对话失败",
                  );
                }
              } finally {
                if (mountedRef.current) setHistoryBusy(false);
              }
            })();
          },
        },
      ]);
    },
    [characterId, handleBackToCurrent, historyBusy, readAloudController, viewingPast?.id],
  );

  // Voice call orchestration (Local + Remote unified through startCall)
  const updateCurrentLine = useCallback(
    (next: Segment | null, pushPrevious: boolean) => {
      if (
        pushPrevious &&
        currentLineRef.current &&
        (currentLineRef.current.ja || currentLineRef.current.zh)
      ) {
        setPreviousLine(currentLineRef.current);
      }
      currentLineRef.current = next;
      setCurrentLine(next);
    },
    [],
  );

  const finishCallWithEnd = useCallback(
    (end: CallEnd | null) => {
      callStartAbortRef.current?.abort();
      callStartAbortRef.current = null;
      attemptIdRef.current += 1;
      callRef.current = null;
      setMicMuted(false);
      setCallTypingOpen(false);
      setCallHearing("");
      setCallLookingUp(null);

      const startedAt = callSinceRef.current;
      const seconds =
        startedAt !== null
          ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000))
          : null;
      callSinceRef.current = null;
      setCallSince(null);
      setCallMaxSeconds(null);

      if (end) {
        if (end.cooldownUntil) {
          setAffinity((prev) => ({
            tier: prev?.tier ?? "cold",
            cooldown_until: end.cooldownUntil ?? null,
          }));
          setCooldownNow(Date.now());
        }
        setCallEnded({ end, seconds });
        setCallPhase("ended");
        setCallExpanded(true);
      } else {
        setCallEnded(null);
        setCallPhase("idle");
        setCallExpanded(false);
      }
      void refreshSideState();
      emitAppEvent("conversations");
    },
    [refreshSideState],
  );

  const handleCallEvent = useCallback(
    (event: CallEvent) => {
      switch (event.type) {
        case "ended":
          backendEndRef.current = backendEnd(event);
          if (event.event) {
            dispatchLog({ type: "event", event: event.event });
          }
          if (event.cooldown_until) {
            setAffinity((prev) => ({
              tier: prev?.tier ?? "cold",
              cooldown_until: event.cooldown_until ?? null,
            }));
            setCooldownNow(Date.now());
          }
          return;
        case "user":
          setCallHearing("");
          setCallLookingUp(null);
          if (
            currentLineRef.current &&
            (currentLineRef.current.ja || currentLineRef.current.zh)
          ) {
            setPreviousLine(currentLineRef.current);
          }
          callSegmentsRef.current = [];
          activeSegmentIdxRef.current = 0;
          dispatchLog({
            type: "user",
            text: event.text,
            at: new Date().toISOString(),
          });
          return;
        case "delta": {
          setCallLookingUp(null);
          setCallTypedLine(null);
          const segments = callSegmentsRef.current;
          const prev = segments[event.segment] ?? { ja: "", zh: "" };
          const updated: Segment = {
            ...prev,
            [event.lang]: prev[event.lang] + event.text,
          };
          segments[event.segment] = updated;
          if (
            textOnlyRef.current &&
            event.segment > activeSegmentIdxRef.current
          ) {
            activeSegmentIdxRef.current = event.segment;
            updateCurrentLine(updated, true);
          } else if (
            event.segment === activeSegmentIdxRef.current ||
            !currentLineRef.current
          ) {
            activeSegmentIdxRef.current = event.segment;
            updateCurrentLine(updated, false);
          }
          dispatchLog(event);
          return;
        }
        case "segment-playing": {
          const seg = callSegmentsRef.current[event.segment];
          if (event.segment !== activeSegmentIdxRef.current) {
            activeSegmentIdxRef.current = event.segment;
            if (seg) updateCurrentLine(seg, true);
          } else if (seg) {
            updateCurrentLine(seg, false);
          }
          return;
        }
        case "done": {
          setCallLookingUp(null);
          setCallTypedLine(null);
          const finalSegments = event.message.segments;
          callSegmentsRef.current = finalSegments;
          const shown =
            finalSegments[activeSegmentIdxRef.current] ??
            finalSegments[finalSegments.length - 1] ??
            null;
          if (shown) updateCurrentLine(shown, false);
          dispatchLog(event);
          if (event.affinity !== undefined) {
            setAffinity(event.affinity);
            setCooldownNow(Date.now());
          }
          if (event.message.affinity) {
            triggerAffinityCue(event.message.affinity.up);
          }
          if (event.rewarded) {
            emitAppEvent("rewards");
            emitAppEvent("achievements");
            void refreshSideState();
          }
          return;
        }
        case "photo":
          if (event.status === "pending") {
            dispatchLog({ type: "photo", id: event.id, status: "pending" });
          } else {
            dispatchLog({
              type: "photo-status",
              id: event.id,
              status: { status: event.status, reason: event.reason },
            });
          }
          return;
        case "photos-used-up":
          dispatchLog(event);
          return;
        case "looking-up":
          setCallLookingUp(event.what);
          return;
        case "error":
          setCallLookingUp(null);
          dispatchLog(event);
          return;
        case "user-started-speaking":
          setCallTypedLine(null);
          return;
        default:
          return;
      }
    },
    [refreshSideState, triggerAffinityCue, updateCurrentLine],
  );

  const handleStartCall = useCallback(async () => {
    if (!conversationId || !account || viewingPast !== null) return;
    if (callPhase === "dialing" || callPhase === "connected") {
      setCallExpanded(true);
      return;
    }
    if (sending || isConversationEnded || isCooling) return;

    readAloudController.stop();

    const prefs = loadCallPreferences();
    const myAttempt = ++attemptIdRef.current;
    callStartAbortRef.current?.abort();
    const startController = new AbortController();
    callStartAbortRef.current = startController;
    backendEndRef.current = null;
    callSegmentsRef.current = [];
    activeSegmentIdxRef.current = 0;
    currentLineRef.current = null;

    textOnlyRef.current = prefs.muted;
    setTextOnly(prefs.muted);
    setMicMuted(false);
    setSpeakerOn(getCallSpeakerEnabled());
    setCallTypingOpen(false);
    setCallHearing("");
    setCallTypedLine(null);
    setCallLookingUp(null);
    setCurrentLine(null);
    setPreviousLine(null);
    setCallEnded(null);
    setCallPhase("dialing");
    setCallExpanded(true);

    const isCurrent = () => attemptIdRef.current === myAttempt;

    const handlers: CallHandlers = {
      onMicOpen: () => {},
      onEvent: (event) => {
        if (isCurrent()) handleCallEvent(event);
      },
      onHearing: (text) => {
        if (isCurrent()) setCallHearing(text);
      },
      onCharacterAudio: () => {},
      onDropped: () => {
        if (!isCurrent()) return;
        const active = callRef.current;
        const end = backendEndRef.current ?? droppedEnd(active?.exempt ?? false);
        finishCallWithEnd(end);
      },
      onMicLost: () => {},
    };

    try {
      const started = await startCall(
        conversationId,
        prefs,
        handlers,
        account.id,
        startController.signal,
      );
      if (callStartAbortRef.current === startController) {
        callStartAbortRef.current = null;
      }
      if (!isCurrent() || startController.signal.aborted) {
        await started.hangUp().catch(() => {});
        return;
      }
      callRef.current = started;
      const nowMs = Date.now();
      callSinceRef.current = nowMs;
      setCallSince(nowMs);
      setCallMaxSeconds(started.maxSeconds);
      setCallNow(nowMs);
      setCallPhase("connected");
    } catch (e) {
      if (callStartAbortRef.current === startController) {
        callStartAbortRef.current = null;
      }
      if (!isCurrent() || startController.signal.aborted) return;
      finishCallWithEnd(resolveStartFailure(e));
    }
  }, [
    account,
    callPhase,
    conversationId,
    finishCallWithEnd,
    handleCallEvent,
    isConversationEnded,
    isCooling,
    readAloudController,
    sending,
    viewingPast,
  ]);

  const handleHangUp = useCallback(async () => {
    callStartAbortRef.current?.abort();
    callStartAbortRef.current = null;
    const active = callRef.current;
    finishCallWithEnd(null);
    if (active) {
      await active.hangUp().catch(() => {});
    }
  }, [finishCallWithEnd]);

  const handleBackPress = useCallback(() => {
    if (viewingPast) {
      handleBackToCurrent();
      return;
    }
    if (callPhase === "dialing" || callPhase === "connected") {
      Alert.alert(
        "结束通话？",
        "返回对话列表将挂断当前语音通话。",
        [
          { text: copy.common.cancel, style: "cancel" },
          {
            text: copy.call.hangUp,
            style: "destructive",
            onPress: () => {
              void handleHangUp().finally(() => {
                router.back();
              });
            },
          },
        ],
      );
      return;
    }
    router.back();
  }, [callPhase, handleBackToCurrent, handleHangUp, router, viewingPast]);

  const handleToggleMic = useCallback(() => {
    const active = callRef.current;
    if (!active || callPhase !== "connected") return;
    const nextMuted = !micMuted;
    active.setMicEnabled(!nextMuted);
    setMicMuted(nextMuted);
  }, [callPhase, micMuted]);

  const handleToggleSpeaker = useCallback(() => {
    if (callPhase !== "connected") return;
    const nextSpeaker = !speakerOn;
    setCallSpeakerEnabled(nextSpeaker);
    setSpeakerOn(nextSpeaker);
  }, [callPhase, speakerOn]);

  const handleToggleTextOnly = useCallback(() => {
    const next = !textOnly;
    textOnlyRef.current = next;
    setTextOnly(next);
    saveCallPreferences({ muted: next });
    callRef.current?.setTextOnly(next);
  }, [textOnly]);

  const handleSendInCallText = useCallback(() => {
    const text = callTypingDraft.trim();
    const active = callRef.current;
    if (!text || !active || callPhase !== "connected") return;
    setCallTypingDraft("");
    setCallTypedLine(text);
    active.sendText(text);
  }, [callPhase, callTypingDraft]);

  const callClockText = useMemo(() => {
    if (callPhase === "dialing") return copy.call.dialing;
    if (callPhase === "connected" && callSince !== null) {
      return showTime(callTime(callSince, callMaxSeconds, callNow));
    }
    return "";
  }, [callMaxSeconds, callNow, callPhase, callSince]);

  const endedCardInfo = useMemo(() => {
    if (!callEnded || !character) return null;
    return endCard(callEnded.end, {
      name: character.name,
      now: new Date(),
      timeZone,
      giftsOpen: affinity !== null,
      exemptingKeys: account?.exempting_keys ?? null,
    });
  }, [account?.exempting_keys, affinity, callEnded, character, timeZone]);

  const affinityBadge = useMemo(() => {
    if (!effectiveAffinity || !character) return null;
    return badgeOf(effectiveAffinity, character.name, new Date(), timeZone);
  }, [character, effectiveAffinity, timeZone]);

  const cooldownUntilLabel = useMemo(() => {
    if (!isCooling || !affinity?.cooldown_until) return null;
    return untilText(new Date(affinity.cooldown_until), new Date(), timeZone);
  }, [affinity?.cooldown_until, isCooling, timeZone]);

  const pastListRows = useMemo(() => pastRows(conversations), [conversations]);

  const liveCall = callPhase === "dialing" || callPhase === "connected";

  const avatarSource = useMemo(
    () => resolveMediaSource(character?.avatar_url),
    [character?.avatar_url],
  );
  const bgSource = useMemo(
    () => resolveMediaSource(character?.background_url),
    [character?.background_url],
  );

  const handleLongPressHerBubble = useCallback(
    (entry: Extract<Entry, { kind: "character" }>, said: Said | null) => {
      if (entry.pending) return;
      const linesText = entry.segments
        .map((s) => [s.ja, s.zh].filter(Boolean).join("\n"))
        .filter(Boolean)
        .join("\n\n");
      if (!linesText && !(canReadAloud && said)) return;
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      setBubbleAction({
        said: canReadAloud ? said : null,
        copyText: linesText,
      });
    },
    [canReadAloud],
  );

  const renderLine = useCallback(
    ({ item }: { item: Line }) => {
      if (item.kind === "day") {
        return (
          <View style={styles.dayRow}>
            <View
              style={[
                styles.dayPill,
                {
                  backgroundColor: isDark
                    ? "rgba(255,255,255,0.12)"
                    : "rgba(0,0,0,0.08)",
                },
              ]}
            >
              <Text style={[styles.dayText, { color: mutedFg }]}>{item.label}</Text>
            </View>
          </View>
        );
      }

      if (item.kind === "cue") {
        return (
          <View style={styles.capsuleRow}>
            <View
              style={[
                styles.capsulePill,
                {
                  backgroundColor: isDark
                    ? "rgba(255,255,255,0.12)"
                    : "rgba(0,0,0,0.08)",
                },
              ]}
            >
              {item.change.up ? (
                <ArrowUp size={12} color={mutedFg} />
              ) : (
                <ArrowDown size={12} color={mutedFg} />
              )}
              <Text style={[styles.capsuleText, { color: mutedFg }]}>
                {cueText(item.change, character?.name ?? "")}
              </Text>
            </View>
          </View>
        );
      }

      if (item.kind === "photos-used-up") {
        return (
          <View style={styles.capsuleRow}>
            <View
              style={[
                styles.capsulePill,
                {
                  backgroundColor: isDark
                    ? "rgba(255,255,255,0.12)"
                    : "rgba(0,0,0,0.08)",
                },
              ]}
            >
              <CameraOff size={12} color={mutedFg} />
              <Text style={[styles.capsuleText, { color: mutedFg }]}>
                {photosUsedUpText(item.retryAt, timeZone)}
              </Text>
            </View>
          </View>
        );
      }

      const { entry, first, last } = item;

      if (entry.kind === "event") {
        const lineColor = isDark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.14)";
        return (
          <View style={styles.eventRow}>
            <View style={[styles.eventLine, { backgroundColor: lineColor }]} />
            <View style={styles.eventCenter}>
              <EventLineIcon kind={entry.event} color={mutedFg} />
              <Text style={[styles.eventText, { color: mutedFg }]}>
                {eventText(entry, character?.name ?? "")}
              </Text>
              <Text style={[styles.eventTime, { color: mutedFg }]}>
                {formatBubbleTime(entry.at)}
              </Text>
            </View>
            <View style={[styles.eventLine, { backgroundColor: lineColor }]} />
          </View>
        );
      }

      if (entry.kind === "user") {
        const bubbleRadii = {
          borderTopLeftRadius: 22,
          borderBottomLeftRadius: 22,
          borderTopRightRadius: first ? 22 : 6,
          borderBottomRightRadius: last ? 22 : 6,
        };
        return (
          <View style={[styles.userRow, { marginTop: first ? 10 : 4 }]}>
            {last ? (
              <Text style={[styles.metaTime, { color: mutedFg }]}>
                {formatBubbleTime(entry.at)}
              </Text>
            ) : null}
            <View
              style={[
                styles.userBubble,
                bubbleRadii,
                { backgroundColor: producerInk },
              ]}
            >
              <Text style={[styles.userText, { color: onProducerInk }]}>
                {entry.text}
              </Text>
            </View>
          </View>
        );
      }

      const herRadii = {
        borderTopRightRadius: 22,
        borderBottomRightRadius: 22,
        borderTopLeftRadius: first ? 22 : 6,
        borderBottomLeftRadius: last ? 22 : 6,
      };
      const showLookingUp = entry.pending && lookingUp && lookingUp.length > 0;
      const charName = character?.name ?? "";
      const said =
        !entry.pending && activeConvIdForReadAloud
          ? saidOf(activeConvIdForReadAloud, entry.key)
          : null;

      const photoBlock = entry.photo ? (() => {
        const photo = entry.photo;
        if (photo.status === "pending") {
          return (
            <View style={[styles.photoPending, { backgroundColor: herBubble }]}>
              <Camera size={15} color={mutedFg} />
              <Text style={[styles.photoNoteText, { color: mutedFg }]}>
                {t.photo.pending}
              </Text>
            </View>
          );
        }
        if (photo.status === "failed") {
          const note = photoFailureNote(photo.reason);
          return (
            <View style={[styles.photoFailed, { backgroundColor: herBubble }]}>
              <ImageOff size={15} color={mutedFg} />
              <Text style={[styles.photoNoteText, { color: mutedFg }]}>
                {t.photo.failed} · {note.reason}
              </Text>
              {note.toOwnKeys ? (
                <Pressable onPress={handleGoOwnKeys}>
                  <Text style={[styles.photoLink, { color: fg }]}>
                    {t.photo.toOwnKeys}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          );
        }
        const photoUrl = photoImageUrl(photo.id);
        const photoSource = resolveMediaSource(photoUrl);
        return (
          <Pressable
            onPress={() => setViewerPhotoUrl(photoUrl)}
            style={styles.photoThumbWrap}
            accessibilityRole="button"
            accessibilityLabel={t.photo.open}
          >
            {photoSource ? (
              <Image
                source={photoSource}
                style={styles.photoThumb}
                contentFit="cover"
                cachePolicy={mediaCachePolicy(photoSource)}
              />
            ) : null}
          </Pressable>
        );
      })() : null;

      return (
        <View style={[styles.herRow, { marginTop: first ? 10 : 4 }]}>
          <View style={styles.herAvatarSlot}>
            {first && character ? (
              <CharacterAvatar
                name={character.name}
                shortName={character.short_name}
                avatarUrl={character.avatar_url}
                color={character.color}
                size={36}
              />
            ) : null}
          </View>

          <View style={styles.herCol}>
            {first ? (
              <Text style={[styles.herName, { color: mutedFg }]}>{charName}</Text>
            ) : null}

            {photoBlock}

            <View style={styles.herBubbleLine}>
              <Pressable
                onLongPress={() => handleLongPressHerBubble(entry, said)}
                delayLongPress={280}
                style={({ pressed }) => [
                  styles.herBubble,
                  herRadii,
                  {
                    backgroundColor: herBubble,
                    opacity: pressed && !entry.pending ? 0.9 : 1,
                  },
                ]}
              >
                {entry.segments.length > 0 ? (
                  <View style={styles.segmentStack}>
                    {entry.segments.map((seg, idx) => (
                      <View key={idx} style={styles.segmentBlock}>
                        {seg.ja ? (
                          <Text style={[styles.jaText, { color: fg }]}>
                            {seg.ja}
                          </Text>
                        ) : null}
                        {seg.zh ? (
                          <Text style={[styles.zhText, { color: mutedFg }]}>
                            {seg.zh}
                          </Text>
                        ) : null}
                      </View>
                    ))}
                    {showLookingUp ? (
                      <Text style={[styles.lookingUpText, { color: mutedFg }]}>
                        {lookingUpText(charName, lookingUp)}
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <View style={styles.pendingRow}>
                    <ActivityIndicator size="small" color={mutedFg} />
                    {showLookingUp ? (
                      <Text style={[styles.lookingUpText, { color: mutedFg }]}>
                        {lookingUpText(charName, lookingUp)}
                      </Text>
                    ) : null}
                  </View>
                )}
              </Pressable>

              {last && !entry.pending ? (
                <Text style={[styles.metaTime, { color: mutedFg }]}>
                  {formatBubbleTime(entry.at)}
                </Text>
              ) : null}
            </View>

            {said ? (
              <ReadAloudBar
                controller={readAloudController}
                said={said}
                inCall={liveCall}
                herMarkColor={scale.mark[mode]}
                timeZone={timeZone}
                onGoOwnKeys={handleGoOwnKeys}
              />
            ) : null}
          </View>
        </View>
      );
    },
    [
      activeConvIdForReadAloud,
      character,
      fg,
      handleGoOwnKeys,
      handleLongPressHerBubble,
      herBubble,
      isDark,
      liveCall,
      lookingUp,
      mode,
      mutedFg,
      onProducerInk,
      producerInk,
      readAloudController,
      scale.mark,
      timeZone,
    ],
  );

  const wallpaper = scale.wall[mode];
  const phoneDisabled =
    viewingPast !== null ||
    (!liveCall && (sending || isConversationEnded || isCooling));
  const canSend =
    draft.trim().length > 0 &&
    !sending &&
    !loading &&
    !isConversationEnded &&
    !isCooling &&
    viewingPast === null;

  if (loading) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
        <View style={styles.centerState}>
          <ActivityIndicator size="small" color={fg} />
        </View>
      </SafeAreaView>
    );
  }

  if (loadError || !character) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
        <View style={styles.errorHeader}>
          <Pressable
            onPress={() => router.back()}
            style={styles.iconBtn}
            accessibilityRole="button"
            accessibilityLabel={copy.common.back}
          >
            <ChevronLeft size={24} color={fg} />
          </Pressable>
        </View>
        <View style={styles.centerState}>
          <Text style={[styles.errorBody, { color: mutedFg }]}>
            {loadError ?? t.loadFailed}
          </Text>
          <Pressable
            onPress={() => void openOrCreateConversation()}
            style={[styles.retryBtn, { backgroundColor: fg }]}
          >
            <Text style={[styles.retryBtnText, { color: bg }]}>重试</Text>
          </Pressable>
        </View>
      </SafeAreaView>
    );
  }

  const wornPreviewOutfit = character.stand
    ? wornOutfit(
        wornOutfitId,
        outfitCards,
        character.stand.default_outfit,
        character.stand.outfits_url,
      )
    : null;
  const currentPickedOutfitId = pickedOutfitId ?? wornPreviewOutfit?.id ?? null;
  const pickedOutfitInfo =
    outfitCards && currentPickedOutfitId
      ? findOutfit(outfitCards, currentPickedOutfitId)
      : null;

  return (
    <View style={[styles.root, { backgroundColor: wallpaper }]}>
      <SafeAreaView edges={["top"]} style={{ backgroundColor: wallpaper }}>
        {/* Header (h-14 = 56, wallpaper background, matching original screenshot 3) */}
        <View style={styles.chatHeader}>
          <Pressable
            onPress={handleBackPress}
            accessibilityRole="button"
            accessibilityLabel={viewingPast ? t.past.backToCurrent : t.back}
            style={({ pressed }) => [
              styles.iconBtn,
              { opacity: pressed ? 0.6 : 1 },
            ]}
          >
            <ChevronLeft size={24} color={fg} />
          </Pressable>

          <View style={styles.headerNameWrap}>
            <Text style={[styles.headerName, { color: fg }]} numberOfLines={1}>
              {character.name}
            </Text>
            {viewingPast ? (
              <Text
                style={[styles.headerSub, { color: mutedFg }]}
                numberOfLines={1}
              >
                {t.past.heading(pastDay(viewingPast.at, new Date()))}
              </Text>
            ) : null}
          </View>

          {/* 1. Phone button */}
          <Pressable
            onPress={() => void handleStartCall()}
            disabled={phoneDisabled}
            accessibilityRole="button"
            accessibilityLabel={
              liveCall ? copy.call.expand : t.call(character.name)
            }
            style={({ pressed }) => [
              styles.iconBtn,
              {
                opacity: phoneDisabled ? 0.35 : pressed ? 0.6 : 1,
              },
            ]}
          >
            <Phone
              size={20}
              color={scale.mark[mode]}
              fill={liveCall ? scale.mark[mode] : "none"}
            />
          </Pressable>

          {/* 2. Affinity badge (conditional) */}
          {affinityBadge ? (
            <Pressable
              onPress={() => setAffinityModalOpen(true)}
              accessibilityRole="button"
              accessibilityLabel={affinityBadge.label}
              style={({ pressed }) => [
                styles.affinityBtn,
                { opacity: pressed ? 0.65 : 1 },
              ]}
            >
              <View style={styles.affinityIconWrap}>
                {affinityBadge.kind === "cooldown" ? (
                  <Hourglass size={18} color={mutedFg} />
                ) : (
                  <TierHeart
                    heart={affinityBadge.heart}
                    color={scale.mark[mode]}
                    size="badge"
                  />
                )}
                {affinityCue ? (
                  <View
                    style={[
                      styles.cueArrowBadge,
                      {
                        backgroundColor: affinityCue.up
                          ? scale.button.bg[mode]
                          : fg,
                      },
                    ]}
                  >
                    {affinityCue.up ? (
                      <ArrowUp
                        size={10}
                        color={scale.button.fg[mode]}
                        strokeWidth={3}
                      />
                    ) : (
                      <ArrowDown size={10} color={bg} strokeWidth={3} />
                    )}
                  </View>
                ) : null}
              </View>
              <Text
                style={[
                  styles.affinityText,
                  {
                    color: affinityBadge.kind === "cooldown" ? mutedFg : fg,
                  },
                ]}
                numberOfLines={1}
              >
                {affinityBadge.text}
              </Text>
            </Pressable>
          ) : null}

          {/* 3. Ellipsis overflow menu button */}
          <Pressable
            onPress={() => setMenuOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={hasUnseenAchievements ? t.menuUnseen : t.menu}
            style={({ pressed }) => [
              styles.iconBtn,
              { opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <View
              style={[
                styles.morePill,
                {
                  backgroundColor: isDark
                    ? "rgba(255,255,255,0.1)"
                    : "rgba(0,0,0,0.06)",
                },
              ]}
            >
              <Ellipsis size={20} color={fg} />
            </View>
            {hasUnseenAchievements ? (
              <View style={[styles.moreDot, { backgroundColor: fg }]} />
            ) : null}
          </Pressable>
        </View>

        {liveCall && !callExpanded ? (
          <Pressable
            onPress={() => setCallExpanded(true)}
            style={[styles.callBar, { backgroundColor: scale.call.deep }]}
          >
            <View style={styles.callBarLeft}>
              <View style={styles.callDot} />
              <Text style={styles.callBarText}>
                {callPhase === "dialing"
                  ? copy.call.dialing
                  : copy.call.listConnected(callClockText)}
              </Text>
            </View>
            <View style={styles.callBarRight}>
              <Text style={styles.callBarAction}>{copy.call.expand}</Text>
              <ChevronRight size={15} color="rgba(255,255,255,0.8)" />
            </View>
          </Pressable>
        ) : null}
      </SafeAreaView>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        {viewingPast?.loading ? (
          <View style={styles.centerState}>
            <ActivityIndicator size="small" color={mutedFg} />
          </View>
        ) : viewingPast?.error ? (
          <View style={styles.centerState}>
            <Text style={[styles.errorBody, { color: mutedFg }]}>
              {viewingPast.error}
            </Text>
            <Pressable
              onPress={handleBackToCurrent}
              style={[
                styles.outlineCardBtn,
                { borderColor: border, backgroundColor: bg },
              ]}
            >
              <Text style={[styles.outlineCardBtnText, { color: fg }]}>
                {t.past.backToCurrent}
              </Text>
            </Pressable>
          </View>
        ) : (
          <FlatList
            ref={listRef}
            data={lines}
            keyExtractor={(line) =>
              line.kind === "entry" ? line.entry.key : line.key
            }
            renderItem={renderLine}
            contentContainerStyle={styles.messagesContent}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            ListEmptyComponent={
              <View style={styles.emptyChat}>
                <Text style={[styles.emptyChatTitle, { color: fg }]}>
                  {t.emptyTitle(character.name)}
                </Text>
                {!isCooling ? (
                  <Text style={[styles.emptyChatDesc, { color: mutedFg }]}>
                    {t.emptyDescription}
                  </Text>
                ) : null}
              </View>
            }
          />
        )}

        {copyToast ? (
          <View
            pointerEvents="none"
            style={[
              styles.toastWrap,
              { backgroundColor: isDark ? "#262626" : "#1c1c1e" },
            ]}
          >
            <Text style={styles.toastText}>{copyToast}</Text>
          </View>
        ) : null}

        {turnError && !viewingPast ? (
          <View
            style={[
              styles.turnErrorBar,
              { backgroundColor: bg, borderTopColor: border },
            ]}
          >
            <Text style={[styles.turnErrorText, { color: hangUpRed }]}>
              {turnError.message}
            </Text>
            {turnError.isOwnKey ? (
              <Pressable
                onPress={handleGoOwnKeys}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.checkKeyBtn,
                  {
                    borderColor: border,
                    backgroundColor: pressed ? muted : bg,
                  },
                ]}
              >
                <Text style={[styles.checkKeyText, { color: fg }]}>
                  {copy.failure.toOwnKeys}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => setTurnError(null)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="关闭错误提示"
              style={styles.closeErrorBtn}
            >
              <X size={16} color={mutedFg} />
            </Pressable>
          </View>
        ) : null}

        {/* Bottom Composer Area (4 mutually exclusive states matching original spec) */}
        <View
          style={[
            styles.composerWrap,
            {
              backgroundColor: bg,
              borderTopColor: border,
              paddingBottom: Math.max(insets.bottom, 10),
            },
          ]}
        >
          {viewingPast ? (
            <View style={styles.composerCardRow}>
              <View style={styles.composerCardLeft}>
                <History size={16} color={mutedFg} />
                <Text style={[styles.composerCardText, { color: mutedFg }]}>
                  {viewingPast.ended ? t.past.readOnlyEnded : t.past.readOnly}
                </Text>
              </View>
              <Pressable
                onPress={handleBackToCurrent}
                style={({ pressed }) => [
                  styles.outlineCardBtn,
                  {
                    borderColor: border,
                    backgroundColor: pressed ? muted : bg,
                  },
                ]}
              >
                <Text style={[styles.outlineCardBtnText, { color: fg }]}>
                  {t.past.backToCurrent}
                </Text>
              </Pressable>
            </View>
          ) : isConversationEnded ? (
            <View style={styles.composerCardRow}>
              <View style={styles.composerCardLeft}>
                <MessageCircleOff size={16} color={mutedFg} />
                <Text style={[styles.composerCardText, { color: mutedFg }]}>
                  {cooldownUntilLabel
                    ? t.ended.cooling(character.name, cooldownUntilLabel)
                    : t.events.ended(character.name)}
                </Text>
              </View>
              <View style={styles.composerCardActions}>
                {cooldownUntilLabel ? (
                  <Pressable
                    onPress={handleGoGifts}
                    style={({ pressed }) => [
                      styles.outlineCardBtn,
                      {
                        borderColor: border,
                        backgroundColor: pressed ? muted : bg,
                      },
                    ]}
                  >
                    <Gift size={15} color={fg} />
                    <Text style={[styles.outlineCardBtnText, { color: fg }]}>
                      {copy.gifts.giveHer}
                    </Text>
                  </Pressable>
                ) : null}
                <Pressable
                  disabled={historyBusy || sending}
                  onPress={() => void handleCreateNewConversation()}
                  style={({ pressed }) => [
                    styles.herCardBtn,
                    {
                      backgroundColor: scale.button.bg[mode],
                      opacity: historyBusy || sending ? 0.5 : pressed ? 0.8 : 1,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.herCardBtnText,
                      { color: scale.button.fg[mode] },
                    ]}
                  >
                    {t.ended.newConversation}
                  </Text>
                </Pressable>
              </View>
            </View>
          ) : cooldownUntilLabel ? (
            <View style={styles.composerCardRow}>
              <View style={styles.composerCardLeft}>
                <Hourglass size={16} color={mutedFg} />
                <Text style={[styles.composerCardText, { color: mutedFg }]}>
                  {t.affinity.coolingComposer(character.name, cooldownUntilLabel)}
                </Text>
              </View>
              <Pressable
                onPress={handleGoGifts}
                style={({ pressed }) => [
                  styles.outlineCardBtn,
                  {
                    borderColor: border,
                    backgroundColor: pressed ? muted : bg,
                  },
                ]}
              >
                <Gift size={15} color={fg} />
                <Text style={[styles.outlineCardBtnText, { color: fg }]}>
                  {copy.gifts.giveHer}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.composerRow}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder={t.placeholder}
                placeholderTextColor={mutedFg}
                multiline
                maxLength={2000}
                editable={!sending}
                style={[
                  styles.composerInput,
                  { backgroundColor: muted, color: fg },
                ]}
              />
              <Pressable
                disabled={!canSend}
                onPress={() => void handleSendText()}
                accessibilityRole="button"
                accessibilityLabel={t.send}
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: scale.button.bg[mode],
                    opacity: !canSend ? 0.35 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                {sending ? (
                  <ActivityIndicator
                    size="small"
                    color={scale.button.fg[mode]}
                  />
                ) : (
                  <ArrowUp
                    size={19}
                    color={scale.button.fg[mode]}
                    strokeWidth={2.5}
                  />
                )}
              </Pressable>
            </View>
          )}
        </View>
      </KeyboardAvoidingView>

      {/* Overflow 5-item Menu Popover (top-right, exact order & icons from Screenshot 3) */}
      <Modal
        visible={menuOpen}
        animationType="fade"
        transparent
        onRequestClose={() => setMenuOpen(false)}
      >
        <Pressable
          style={styles.menuBackdrop}
          onPress={() => setMenuOpen(false)}
        >
          <View
            style={[
              styles.overflowMenu,
              {
                top: insets.top + 52,
                backgroundColor: menuBg,
                borderColor: menuBorder,
              },
            ]}
          >
            {/* 1. 新对话 */}
            <Pressable
              disabled={sending || liveCall}
              onPress={() => void handleCreateNewConversation()}
              style={({ pressed }) => [
                styles.overflowItem,
                {
                  backgroundColor: pressed ? muted : "transparent",
                  opacity: sending || liveCall ? 0.4 : 1,
                },
              ]}
            >
              <SquarePen size={17} color={fg} />
              <Text style={[styles.overflowItemText, { color: fg }]}>
                {t.newConversation}
              </Text>
            </Pressable>

            {/* 2. 历史对话 */}
            <Pressable
              onPress={handleOpenHistory}
              style={({ pressed }) => [
                styles.overflowItem,
                { backgroundColor: pressed ? muted : "transparent" },
              ]}
            >
              <History size={17} color={fg} />
              <Text style={[styles.overflowItemText, { color: fg }]}>
                {t.past.open}
              </Text>
            </Pressable>

            {/* 3. 换衣装 (only when character.stand !== null) */}
            {character.stand !== null ? (
              <Pressable
                onPress={handleOpenOutfits}
                style={({ pressed }) => [
                  styles.overflowItem,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                <Shirt size={17} color={fg} />
                <Text style={[styles.overflowItemText, { color: fg }]}>
                  {t.outfits.open}
                </Text>
              </Pressable>
            ) : null}

            {/* 4. 成就 (when herAchievements !== null) */}
            {herAchievements !== null ? (
              <Pressable
                onPress={handleOpenAchievements}
                style={({ pressed }) => [
                  styles.overflowItem,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                <Trophy size={17} color={fg} />
                <Text style={[styles.overflowItemText, { color: fg }]}>
                  {achCopy.open}
                </Text>
                {hasUnseenAchievements ? (
                  <View style={[styles.menuRowDot, { backgroundColor: fg }]} />
                ) : null}
              </Pressable>
            ) : null}

            {/* 5. 她的日程 (only when scheduleEnabled) */}
            {scheduleEnabled ? (
              <Pressable
                onPress={() => {
                  setMenuOpen(false);
                  handleGoSchedule();
                }}
                style={({ pressed }) => [
                  styles.overflowItem,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                <CalendarDays size={17} color={fg} />
                <Text style={[styles.overflowItemText, { color: fg }]}>
                  {t.herSchedule}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </Pressable>
      </Modal>

      {/* Affinity 5-tier Details Modal */}
      <Modal
        visible={affinityModalOpen && affinityBadge !== null}
        animationType="fade"
        transparent
        onRequestClose={() => setAffinityModalOpen(false)}
      >
        <View style={styles.dialogBackdrop}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={() => setAffinityModalOpen(false)}
          />
          {affinityBadge ? (
            <View
              style={[
                styles.dialogCard,
                { backgroundColor: cardBg, borderColor: border },
              ]}
            >
              <View style={styles.dialogHeader}>
                <Text style={[styles.dialogTitle, { color: fg }]}>
                  {affinityBadge.kind === "cooldown"
                    ? t.affinity.cooling(character.name)
                    : t.affinity.title(affinityBadge.text)}
                </Text>
                <Pressable
                  onPress={() => setAffinityModalOpen(false)}
                  hitSlop={8}
                >
                  <X size={18} color={mutedFg} />
                </Pressable>
              </View>

              <Text style={[styles.affinityNote, { color: mutedFg }]}>
                {affinityBadge.kind === "cooldown"
                  ? t.affinity.coolingNote(affinityBadge.text)
                  : t.affinity.notes[affinityBadge.tier]}
              </Text>

              <View style={styles.tiersRow}>
                {TIERS.map((tier) => {
                  const isCurrent =
                    affinityBadge.kind === "tier" && affinityBadge.tier === tier;
                  return (
                    <View
                      key={tier}
                      style={[
                        styles.tierPill,
                        {
                          backgroundColor: isCurrent ? fg : muted,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.tierPillText,
                          {
                            color: isCurrent ? bg : mutedFg,
                            fontWeight: isCurrent ? "600" : "400",
                          },
                        ]}
                      >
                        {t.affinity.tiers[tier]}
                      </Text>
                    </View>
                  );
                })}
              </View>

              <Text style={[styles.affinityRule, { color: mutedFg }]}>
                {t.affinity.rule}
              </Text>

              <Pressable
                onPress={() => {
                  setAffinityModalOpen(false);
                  handleGoGifts();
                }}
                style={({ pressed }) => [
                  styles.giftPrimaryBtn,
                  {
                    backgroundColor: scale.button.bg[mode],
                    opacity: pressed ? 0.85 : 1,
                  },
                ]}
              >
                <Gift size={16} color={scale.button.fg[mode]} />
                <Text
                  style={[
                    styles.giftPrimaryBtnText,
                    { color: scale.button.fg[mode] },
                  ]}
                >
                  {copy.gifts.giveHer}
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      </Modal>

      {/* Single-character 4-item Achievements Modal */}
      <Modal
        visible={achievementsModalOpen && herAchievements !== null}
        animationType="slide"
        transparent
        onRequestClose={() => setAchievementsModalOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setAchievementsModalOpen(false)}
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
                {achCopy.title}
              </Text>
              <Pressable
                onPress={() => setAchievementsModalOpen(false)}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                style={styles.iconBtn}
              >
                <X size={20} color={fg} />
              </Pressable>
            </View>

            {herAchievements ? (
              <ScrollView contentContainerStyle={styles.achList}>
                {herAchievements.achievements.map((ach) => {
                  const row = achievementRow(ach);
                  const isRowUnseen = unseenAchSet.has(ach.id);
                  return (
                    <View key={ach.id} style={styles.achRow}>
                      <View style={styles.achMain}>
                        <View style={styles.achNameRow}>
                          <Text style={[styles.achName, { color: fg }]}>
                            {row.name}
                          </Text>
                          {isRowUnseen ? (
                            <View
                              style={[
                                styles.achUnseenDot,
                                { backgroundColor: fg },
                              ]}
                            />
                          ) : null}
                        </View>
                        <Text style={[styles.achProgress, { color: mutedFg }]}>
                          {row.progress}
                        </Text>
                      </View>
                      <View style={styles.stageDots}>
                        {row.stages.map((unlocked, idx) => (
                          <View
                            key={idx}
                            style={[
                              styles.stageDot,
                              {
                                backgroundColor: unlocked
                                  ? fg
                                  : isDark
                                    ? "rgba(250,250,250,0.18)"
                                    : "rgba(10,10,10,0.15)",
                              },
                            ]}
                          />
                        ))}
                      </View>
                      <Text
                        style={[styles.achReward, { color: mutedFg }]}
                        numberOfLines={1}
                      >
                        {row.reward ?? ""}
                      </Text>
                    </View>
                  );
                })}

                {/* Complete row */}
                {(() => {
                  const cRow = completeRow(herAchievements.complete);
                  const cUnseen = unseenAchSet.has(COMPLETE);
                  return (
                    <View
                      style={[
                        styles.completeRow,
                        { borderTopColor: border },
                      ]}
                    >
                      {cRow.isComplete ? (
                        <CircleCheck size={20} color={fg} />
                      ) : (
                        <Circle size={20} color={mutedFg} />
                      )}
                      <View style={styles.achNameRow}>
                        <Text
                          style={[
                            styles.achName,
                            { color: cRow.isComplete ? fg : mutedFg },
                          ]}
                        >
                          {cRow.name}
                        </Text>
                        {cUnseen ? (
                          <View
                            style={[
                              styles.achUnseenDot,
                              { backgroundColor: fg },
                            ]}
                          />
                        ) : null}
                      </View>
                      <View style={styles.flex} />
                      {cRow.reward ? (
                        <Text style={[styles.achRewardWide, { color: mutedFg }]}>
                          {cRow.reward}
                        </Text>
                      ) : null}
                    </View>
                  );
                })()}
              </ScrollView>
            ) : null}
          </SafeAreaView>
        </View>
      </Modal>

      {/* Outfit Picker Modal (when character.stand !== null) */}
      <Modal
        visible={outfitsOpen && character.stand !== null}
        animationType="slide"
        transparent
        onRequestClose={() => setOutfitsOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setOutfitsOpen(false)}
          />
          <SafeAreaView
            edges={["bottom"]}
            style={[
              styles.modalSheet,
              { backgroundColor: cardBg, borderTopColor: border },
            ]}
          >
            <View style={[styles.sheetHeader, { borderBottomColor: border }]}>
              <View style={styles.sheetTitleCol}>
                <Text style={[styles.sheetTitle, { color: fg }]}>
                  {t.outfits.title}
                </Text>
                <Text style={[styles.sheetSub, { color: mutedFg }]}>
                  {t.outfits.hint}
                </Text>
              </View>
              <Pressable
                onPress={() => setOutfitsOpen(false)}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                style={styles.iconBtn}
              >
                <X size={20} color={fg} />
              </Pressable>
            </View>

            {outfitsLoading && !outfitCards ? (
              <View style={styles.historyCenter}>
                <ActivityIndicator size="small" color={fg} />
              </View>
            ) : outfitsError ? (
              <View style={styles.historyCenter}>
                <Text style={[styles.historyEmptyText, { color: mutedFg }]}>
                  {t.outfits.loadFailed}
                </Text>
                <Pressable
                  onPress={() => void loadOutfits()}
                  style={[
                    styles.outlineCardBtn,
                    { borderColor: border, backgroundColor: bg, marginTop: 10 },
                  ]}
                >
                  <Text style={[styles.outlineCardBtnText, { color: fg }]}>
                    {t.outfits.retry}
                  </Text>
                </Pressable>
              </View>
            ) : (
              <>
                <ScrollView contentContainerStyle={styles.outfitGrid}>
                  {(outfitCards ?? []).map((card) => {
                    const availableLooks = LOOKS.filter((lk) => card[lk] !== null);
                    const pickedLook = availableLooks.find(
                      (lk) => card[lk]?.id === currentPickedOutfitId,
                    );
                    const activeLook: OutfitLook =
                      pickedLook ?? cardLooks[card.id] ?? availableLooks[0] ?? "everyday";
                    const outfit = card[activeLook] ?? card.everyday ?? card.stage;
                    if (!outfit) return null;
                    const isPicked = pickedLook !== undefined;
                    const isWearingThis =
                      card.everyday?.id === wornPreviewOutfit?.id ||
                      card.stage?.id === wornPreviewOutfit?.id;

                    return (
                      <View
                        key={card.id}
                        style={[
                          styles.outfitTile,
                          {
                            backgroundColor: isPicked ? muted : "transparent",
                            borderColor: isPicked ? scale.mark[mode] : border,
                          },
                        ]}
                      >
                        <Pressable
                          onPress={() => setPickedOutfitId(outfit.id)}
                          style={styles.outfitThumbWrap}
                        >
                          <Image
                            source={{ uri: outfit.thumbnail }}
                            style={styles.outfitThumb}
                            contentFit="cover"
                          />
                          {isWearingThis ? (
                            <View style={styles.wearingBadge}>
                              <Text style={styles.wearingBadgeText}>
                                {t.outfits.wearing}
                              </Text>
                            </View>
                          ) : null}
                        </Pressable>

                        <Text
                          style={[styles.outfitCardName, { color: fg }]}
                          numberOfLines={2}
                        >
                          {card.name}
                        </Text>

                        {availableLooks.length > 1 ? (
                          <View
                            style={[
                              styles.lookSegment,
                              { backgroundColor: isDark ? "#1a1a1a" : "#efefef" },
                            ]}
                          >
                            {LOOKS.map((lk) => {
                              const selected = activeLook === lk;
                              return (
                                <Pressable
                                  key={lk}
                                  onPress={() => {
                                    setCardLooks((prev) => ({
                                      ...prev,
                                      [card.id]: lk,
                                    }));
                                    const target = card[lk];
                                    if (target) setPickedOutfitId(target.id);
                                  }}
                                  style={[
                                    styles.lookOption,
                                    selected && { backgroundColor: cardBg },
                                  ]}
                                >
                                  <Text
                                    style={[
                                      styles.lookOptionText,
                                      { color: selected ? fg : mutedFg },
                                    ]}
                                  >
                                    {t.outfits.looks[lk]}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : (
                          <Text
                            style={[styles.onlyOneLook, { color: mutedFg }]}
                            numberOfLines={1}
                          >
                            {t.outfits.only}
                          </Text>
                        )}
                      </View>
                    );
                  })}
                </ScrollView>

                <View
                  style={[
                    styles.outfitFooter,
                    { borderTopColor: border, backgroundColor: cardBg },
                  ]}
                >
                  <View style={styles.outfitFooterInfo}>
                    <Text
                      style={[styles.outfitSelectedTitle, { color: fg }]}
                      numberOfLines={1}
                    >
                      {pickedOutfitInfo
                        ? t.outfits.cardName(pickedOutfitInfo.card.name)
                        : character.name}
                    </Text>
                    {pickedOutfitInfo ? (
                      <Text
                        style={[styles.outfitSelectedMeta, { color: mutedFg }]}
                        numberOfLines={1}
                      >
                        {[
                          t.outfits.lookNames[pickedOutfitInfo.look],
                          pickedOutfitInfo.card.type,
                          currentPickedOutfitId === wornPreviewOutfit?.id
                            ? t.outfits.wearing
                            : null,
                        ]
                          .filter(Boolean)
                          .join(t.outfits.separator)}
                      </Text>
                    ) : null}
                  </View>

                  <Pressable
                    disabled={
                      !currentPickedOutfitId ||
                      currentPickedOutfitId === wornPreviewOutfit?.id
                    }
                    onPress={() => {
                      if (!currentPickedOutfitId) return;
                      saveOutfitChoice(character.id, currentPickedOutfitId);
                      setWornOutfitId(currentPickedOutfitId);
                      setOutfitsOpen(false);
                    }}
                    style={({ pressed }) => [
                      styles.wearBtn,
                      {
                        backgroundColor: scale.button.bg[mode],
                        opacity:
                          !currentPickedOutfitId ||
                          currentPickedOutfitId === wornPreviewOutfit?.id
                            ? 0.4
                            : pressed
                              ? 0.85
                              : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.wearBtnText,
                        { color: scale.button.fg[mode] },
                      ]}
                    >
                      {t.outfits.wear}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </SafeAreaView>
        </View>
      </Modal>

      {/* Bubble Long-press Action Modal (朗读 + 复制文字) */}
      <Modal
        visible={bubbleAction !== null}
        animationType="fade"
        transparent
        onRequestClose={() => setBubbleAction(null)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setBubbleAction(null)}
          />
          {bubbleAction ? (
            <SafeAreaView
              edges={["bottom"]}
              style={[
                styles.bubbleActionSheet,
                { backgroundColor: cardBg, borderTopColor: border },
              ]}
            >
              {bubbleAction.said ? (
                <Pressable
                  disabled={liveCall}
                  onPress={() => {
                    const target = bubbleAction.said;
                    setBubbleAction(null);
                    if (target) readAloudController.read(target);
                  }}
                  style={({ pressed }) => [
                    styles.bubbleActionItem,
                    {
                      backgroundColor: pressed ? muted : "transparent",
                      opacity: liveCall ? 0.4 : 1,
                    },
                  ]}
                >
                  <Volume2 size={18} color={fg} />
                  <Text style={[styles.bubbleActionText, { color: fg }]}>
                    {t.readAloud.menu}
                  </Text>
                </Pressable>
              ) : null}

              {bubbleAction.copyText ? (
                <Pressable
                  onPress={() => {
                    const text = bubbleAction.copyText;
                    setBubbleAction(null);
                    void copyTextToDevice(text).then((ok) => {
                      if (ok) showToast("已复制文字");
                    });
                  }}
                  style={({ pressed }) => [
                    styles.bubbleActionItem,
                    { backgroundColor: pressed ? muted : "transparent" },
                  ]}
                >
                  <Copy size={18} color={fg} />
                  <Text style={[styles.bubbleActionText, { color: fg }]}>
                    复制文字
                  </Text>
                </Pressable>
              ) : null}

              {bubbleAction.copyText ? (
                <Pressable
                  onPress={() => {
                    const text = bubbleAction.copyText;
                    setBubbleAction(null);
                    void Share.share({ message: text }).catch(() => {});
                  }}
                  style={({ pressed }) => [
                    styles.bubbleActionItem,
                    { backgroundColor: pressed ? muted : "transparent" },
                  ]}
                >
                  <Share2 size={18} color={fg} />
                  <Text style={[styles.bubbleActionText, { color: fg }]}>
                    分享文字
                  </Text>
                </Pressable>
              ) : null}

              <View
                style={[styles.actionDivider, { backgroundColor: border }]}
              />

              <Pressable
                onPress={() => setBubbleAction(null)}
                style={({ pressed }) => [
                  styles.bubbleActionCancel,
                  { backgroundColor: pressed ? muted : "transparent" },
                ]}
              >
                <Text style={[styles.bubbleActionCancelText, { color: mutedFg }]}>
                  {copy.common.cancel}
                </Text>
              </Pressable>
            </SafeAreaView>
          ) : null}
        </View>
      </Modal>

      {/* Fullscreen Photo Viewer Modal */}
      <Modal
        visible={viewerPhotoUrl !== null}
        animationType="fade"
        transparent
        onRequestClose={() => setViewerPhotoUrl(null)}
      >
        <View style={styles.photoViewerBackdrop}>
          <SafeAreaView style={styles.photoViewerSafe}>
            <View style={styles.photoViewerHeader}>
              <Pressable
                onPress={() => setViewerPhotoUrl(null)}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                style={styles.callIconBtn}
              >
                <X size={24} color="#ffffff" />
              </Pressable>
            </View>
            <Pressable
              style={styles.photoViewerBody}
              onPress={() => setViewerPhotoUrl(null)}
            >
              {viewerPhotoUrl ? (() => {
                const src = resolveMediaSource(viewerPhotoUrl);
                return src ? (
                  <Image
                    source={src}
                    style={styles.photoViewerImg}
                    contentFit="contain"
                    cachePolicy={mediaCachePolicy(src)}
                  />
                ) : null;
              })() : null}
            </Pressable>
          </SafeAreaView>
        </View>
      </Modal>

      {/* Past Conversations Modal */}
      <Modal
        visible={historyOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setHistoryOpen(false)}
      >
        <View style={styles.sheetBackdrop}>
          <Pressable
            style={styles.sheetDismiss}
            onPress={() => setHistoryOpen(false)}
          />
          <SafeAreaView
            edges={["bottom"]}
            style={[
              styles.modalSheet,
              { backgroundColor: cardBg, borderTopColor: border },
            ]}
          >
            <View style={[styles.sheetHeader, { borderBottomColor: border }]}>
              <View style={styles.sheetTitleCol}>
                <Text style={[styles.sheetTitle, { color: fg }]}>
                  {t.past.title}
                </Text>
                <Text style={[styles.sheetSub, { color: mutedFg }]}>
                  {t.past.description(character.name)}
                </Text>
              </View>
              <Pressable
                onPress={() => setHistoryOpen(false)}
                accessibilityRole="button"
                accessibilityLabel={copy.common.close}
                style={styles.iconBtn}
              >
                <X size={20} color={fg} />
              </Pressable>
            </View>

            {historyError ? (
              <Text style={[styles.historyErrorText, { color: hangUpRed }]}>
                {historyError}
              </Text>
            ) : null}

            {historyLoading && pastListRows.length === 0 ? (
              <View style={styles.historyCenter}>
                <ActivityIndicator size="small" color={fg} />
              </View>
            ) : (
              <FlatList
                data={pastListRows}
                keyExtractor={(item) => item.conversation.id}
                contentContainerStyle={styles.historyListContent}
                ListEmptyComponent={
                  <View style={styles.historyCenter}>
                    <Text style={[styles.historyEmptyText, { color: mutedFg }]}>
                      {t.past.onlyCurrent}
                    </Text>
                  </View>
                }
                ListFooterComponent={
                  pastListRows.length === 1 ? (
                    <Text style={[styles.onlyCurrentHint, { color: mutedFg }]}>
                      {t.past.onlyCurrent}
                    </Text>
                  ) : undefined
                }
                renderItem={({ item }) => {
                  const isSelected = viewingPast
                    ? item.conversation.id === viewingPast.id
                    : item.isCurrent;
                  const title = item.conversation.title?.trim() || null;
                  const day = pastDay(item.preview.at, new Date());
                  const previewLine = formatPastPreview(item, character.name);

                  return (
                    <View
                      style={[
                        styles.historyRow,
                        {
                          backgroundColor: isSelected ? muted : "transparent",
                          borderColor: border,
                        },
                      ]}
                    >
                      <Pressable
                        disabled={historyBusy}
                        onPress={() => void handlePickPastRow(item)}
                        style={styles.historyRowMain}
                      >
                        <View style={styles.historyRowTop}>
                          <Text
                            style={[styles.historyRowTitle, { color: fg }]}
                            numberOfLines={1}
                          >
                            {title ?? day}
                          </Text>
                          {title ? (
                            <Text style={[styles.historyRowDay, { color: mutedFg }]}>
                              {day}
                            </Text>
                          ) : null}
                          {item.conversation.ended ? (
                            <Text style={[styles.historyRowDay, { color: mutedFg }]}>
                              {t.past.ended}
                            </Text>
                          ) : null}
                          {item.isCurrent ? (
                            <View
                              style={[
                                styles.currentBadge,
                                { borderColor: border, backgroundColor: bg },
                              ]}
                            >
                              <Text
                                style={[styles.currentBadgeText, { color: fg }]}
                              >
                                {t.past.current}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <Text
                          style={[styles.historyRowPreview, { color: mutedFg }]}
                          numberOfLines={1}
                        >
                          {previewLine}
                        </Text>
                      </Pressable>

                      {!item.isCurrent ? (
                        <Pressable
                          disabled={historyBusy}
                          onPress={() => confirmDeletePast(item)}
                          accessibilityRole="button"
                          accessibilityLabel={t.past.removeLabel(title ?? day)}
                          style={({ pressed }) => [
                            styles.historyDeleteBtn,
                            {
                              opacity: historyBusy ? 0.4 : pressed ? 0.6 : 1,
                            },
                          ]}
                        >
                          <Trash2 size={17} color={hangUpRed} />
                        </Pressable>
                      ) : null}
                    </View>
                  );
                }}
              />
            )}
          </SafeAreaView>
        </View>
      </Modal>

      {/* Fullscreen Dark Call Overlay (DESIGN.md Call layer) */}
      <Modal
        visible={callExpanded && callPhase !== "idle"}
        animationType="slide"
        presentationStyle="fullScreen"
        onRequestClose={() => {
          if (liveCall) {
            setCallExpanded(false);
          } else {
            setCallExpanded(false);
            setCallPhase("idle");
            setCallEnded(null);
          }
        }}
      >
        <View style={[styles.callRoot, { backgroundColor: scale.call.deep }]}>
          <StatusBar style="light" />

          {bgSource ? (
            <Image
              source={bgSource}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              cachePolicy={mediaCachePolicy(bgSource)}
            />
          ) : avatarSource ? (
            <Image
              source={avatarSource}
              style={StyleSheet.absoluteFill}
              contentFit="cover"
              blurRadius={32}
              cachePolicy={mediaCachePolicy(avatarSource)}
            />
          ) : null}

          <View style={styles.callDimTop} />
          <View
            style={[
              styles.callDimBottom,
              { backgroundColor: scale.call.deep },
            ]}
          />

          <SafeAreaView style={styles.callSafe}>
            <KeyboardAvoidingView
              style={styles.flex}
              behavior={Platform.OS === "ios" ? "padding" : "height"}
            >
              <View style={styles.callHeader}>
                {liveCall ? (
                  <Pressable
                    onPress={() => {
                      setCallTypingOpen(false);
                      setCallExpanded(false);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={copy.call.collapse}
                    style={styles.callIconBtn}
                  >
                    <ChevronDown size={24} color="#ffffff" />
                  </Pressable>
                ) : (
                  <View style={styles.callIconBtn} />
                )}

                {liveCall ? (
                  <Pressable
                    onPress={handleToggleTextOnly}
                    accessibilityRole="button"
                    accessibilityState={{ selected: textOnly }}
                    style={[
                      styles.textOnlyPill,
                      textOnly
                        ? styles.textOnlyPillActive
                        : styles.textOnlyPillIdle,
                    ]}
                  >
                    <Text
                      style={[
                        styles.textOnlyText,
                        { color: textOnly ? "#0a0a0a" : "#ffffff" },
                      ]}
                    >
                      {copy.call.textOnly}
                    </Text>
                  </Pressable>
                ) : (
                  <View />
                )}
              </View>

              <View style={styles.callCenter}>
                <CharacterAvatar
                  name={character.name}
                  shortName={character.short_name}
                  avatarUrl={character.avatar_url}
                  color={character.color}
                  size={112}
                  backgroundColor="rgba(255,255,255,0.14)"
                  textColor="#ffffff"
                  style={styles.callAvatarSpacer}
                />

                <Text style={styles.callName}>{character.name}</Text>

                {callPhase === "ended" ? (
                  <View style={styles.callStatusRow}>
                    <PhoneOff size={14} color="rgba(255,255,255,0.8)" />
                    <Text style={styles.callStatusText}>
                      {callEnded?.seconds !== null &&
                      callEnded?.seconds !== undefined
                        ? copy.call.endedAfter(
                            showTime({
                              kind: "elapsed",
                              seconds: callEnded.seconds,
                            }),
                          )
                        : copy.call.ended}
                    </Text>
                  </View>
                ) : (
                  <Text style={styles.callStatusText}>{callClockText}</Text>
                )}
              </View>

              {callPhase === "ended" && endedCardInfo ? (
                <View style={styles.endCardWrap}>
                  <View style={styles.endCard}>
                    <Text style={styles.endCardTitle}>
                      {endedCardInfo.title}
                    </Text>
                    {endedCardInfo.detail ? (
                      <Text style={styles.endCardBody}>
                        {endedCardInfo.detail}
                      </Text>
                    ) : null}
                    {endedCardInfo.body ? (
                      <Text style={styles.endCardBody}>
                        {endedCardInfo.body}
                      </Text>
                    ) : null}
                    <Text style={styles.endCardMeta}>
                      {endedCardInfo.counts
                        ? copy.call.counted
                        : copy.call.notCounted}
                    </Text>

                    <View style={styles.endCardActions}>
                      <Pressable
                        onPress={() => {
                          setCallExpanded(false);
                          setCallPhase("idle");
                          setCallEnded(null);
                        }}
                        style={styles.endSecondaryBtn}
                      >
                        <Text style={styles.endSecondaryText}>
                          {copy.call.backToConversation}
                        </Text>
                      </Pressable>

                      {endedCardInfo.action === "redial" ? (
                        <Pressable
                          onPress={() => void handleStartCall()}
                          style={styles.endPrimaryBtn}
                        >
                          <Text style={styles.endPrimaryText}>
                            {copy.call.redial}
                          </Text>
                        </Pressable>
                      ) : endedCardInfo.action === "own_keys" ? (
                        <Pressable
                          onPress={() => {
                            setCallExpanded(false);
                            setCallPhase("idle");
                            setCallEnded(null);
                            handleGoOwnKeys();
                          }}
                          style={styles.endPrimaryBtn}
                        >
                          <Text style={styles.endPrimaryText}>
                            {copy.call.toOwnKeys}
                          </Text>
                        </Pressable>
                      ) : endedCardInfo.action === "gift" ? (
                        <Pressable
                          onPress={() => {
                            setCallExpanded(false);
                            setCallPhase("idle");
                            setCallEnded(null);
                            handleGoGifts();
                          }}
                          style={styles.endPrimaryBtn}
                        >
                          <Text style={styles.endPrimaryText}>
                            {copy.gifts.giveHer}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              ) : (
                <View style={styles.callBottom}>
                  {callPhase === "connected" ? (
                    <View style={styles.lineCard}>
                      {textOnly &&
                      previousLine &&
                      (previousLine.ja || previousLine.zh) ? (
                        <View style={styles.prevLineBlock}>
                          {previousLine.ja ? (
                            <Text style={styles.prevLineJa}>
                              {previousLine.ja}
                            </Text>
                          ) : null}
                          {previousLine.zh ? (
                            <Text style={styles.prevLineZh}>
                              {previousLine.zh}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}

                      {currentLine && (currentLine.ja || currentLine.zh) ? (
                        <View style={styles.currLineBlock}>
                          {currentLine.ja ? (
                            <Text style={styles.callJaText}>
                              {currentLine.ja}
                            </Text>
                          ) : null}
                          {currentLine.zh ? (
                            <Text style={styles.callZhText}>
                              {currentLine.zh}
                            </Text>
                          ) : null}
                        </View>
                      ) : !callTypedLine ? (
                        <Text style={styles.callHintText}>
                          {textOnly
                            ? copy.call.repliesInText
                            : copy.call.speakFreely}
                        </Text>
                      ) : null}

                      {callHearing ? (
                        <Text style={styles.callFootText} numberOfLines={2}>
                          {copy.call.hearing(callHearing)}
                        </Text>
                      ) : callLookingUp && callLookingUp.length > 0 ? (
                        <Text style={styles.callFootText}>
                          {lookingUpText(character.name, callLookingUp)}
                        </Text>
                      ) : callTypedLine ? (
                        <Text style={styles.callFootText} numberOfLines={2}>
                          {copy.call.typed(callTypedLine)}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  {callTypingOpen && callPhase === "connected" ? (
                    <View style={styles.callTypingBar}>
                      <Pressable
                        onPress={() => setCallTypingOpen(false)}
                        accessibilityRole="button"
                        accessibilityLabel={copy.call.closeTyping}
                        style={styles.callTypingClose}
                      >
                        <X size={20} color="#ffffff" />
                      </Pressable>
                      <TextInput
                        value={callTypingDraft}
                        onChangeText={setCallTypingDraft}
                        placeholder={t.placeholder}
                        placeholderTextColor="rgba(255,255,255,0.6)"
                        multiline
                        autoFocus
                        maxLength={2000}
                        style={styles.callTypingInput}
                      />
                      <Pressable
                        disabled={!callTypingDraft.trim()}
                        onPress={handleSendInCallText}
                        accessibilityRole="button"
                        accessibilityLabel={t.send}
                        style={[
                          styles.callTypingSend,
                          { opacity: callTypingDraft.trim() ? 1 : 0.4 },
                        ]}
                      >
                        <ArrowUp size={19} color="#0a0a0a" strokeWidth={2.5} />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={styles.callDock}>
                      <Pressable
                        disabled={callPhase !== "connected"}
                        onPress={handleToggleMic}
                        accessibilityRole="button"
                        accessibilityLabel={
                          micMuted ? copy.call.micUnmute : copy.call.micMute
                        }
                        style={[
                          styles.dockCircle,
                          micMuted
                            ? styles.dockCircleActive
                            : styles.dockCircleIdle,
                          callPhase !== "connected" && styles.dockDisabled,
                        ]}
                      >
                        {micMuted ? (
                          <MicOff size={22} color="#0a0a0a" />
                        ) : (
                          <Mic size={22} color="#ffffff" />
                        )}
                      </Pressable>

                      <Pressable
                        disabled={callPhase !== "connected"}
                        onPress={handleToggleSpeaker}
                        accessibilityRole="button"
                        accessibilityLabel={
                          speakerOn ? "切换听筒" : "打开扬声器"
                        }
                        style={[
                          styles.dockCircle,
                          speakerOn
                            ? styles.dockCircleActive
                            : styles.dockCircleIdle,
                          callPhase !== "connected" && styles.dockDisabled,
                        ]}
                      >
                        {speakerOn ? (
                          <Volume2 size={22} color="#0a0a0a" />
                        ) : (
                          <Volume1 size={22} color="#ffffff" />
                        )}
                      </Pressable>

                      <Pressable
                        disabled={callPhase !== "connected"}
                        onPress={() => setCallTypingOpen(true)}
                        accessibilityRole="button"
                        accessibilityLabel={copy.call.type}
                        style={[
                          styles.dockCircle,
                          styles.dockCircleIdle,
                          callPhase !== "connected" && styles.dockDisabled,
                        ]}
                      >
                        <Keyboard size={22} color="#ffffff" />
                      </Pressable>

                      <Pressable
                        onPress={() => void handleHangUp()}
                        accessibilityRole="button"
                        accessibilityLabel={copy.call.hangUp}
                        style={[
                          styles.hangUpPill,
                          { backgroundColor: hangUpRed },
                        ]}
                      >
                        <PhoneOff size={20} color="#ffffff" />
                        <Text style={styles.hangUpText}>{copy.call.hangUp}</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}
            </KeyboardAvoidingView>
          </SafeAreaView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  safe: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  centerState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
    gap: 12,
  },
  errorHeader: {
    height: 56,
    paddingHorizontal: 8,
    justifyContent: "center",
  },
  errorBody: {
    fontSize: 14,
    textAlign: "center",
  },
  retryBtn: {
    height: 44,
    paddingHorizontal: 24,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  retryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  chatHeader: {
    height: 56,
    paddingHorizontal: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  iconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  headerNameWrap: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 4,
    justifyContent: "center",
  },
  headerName: {
    fontSize: 17,
    fontWeight: "600",
  },
  headerSub: {
    fontSize: 11,
    marginTop: 1,
  },
  affinityBtn: {
    height: 44,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    maxWidth: 118,
  },
  affinityIconWrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  cueArrowBadge: {
    position: "absolute",
    top: -6,
    right: -6,
    width: 14,
    height: 14,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  affinityText: {
    fontSize: 13,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  morePill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: "center",
    justifyContent: "center",
  },
  moreDot: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  callBar: {
    height: 40,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  callBarLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  callDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: "#ffffff",
  },
  callBarText: {
    color: "#ffffff",
    fontSize: 13,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
  },
  callBarRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  callBarAction: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 13,
  },
  messagesContent: {
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 18,
    flexGrow: 1,
  },
  emptyChat: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 64,
    paddingHorizontal: 24,
    gap: 6,
  },
  emptyChatTitle: {
    fontSize: 16,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyChatDesc: {
    fontSize: 13,
    textAlign: "center",
  },
  dayRow: {
    alignItems: "center",
    marginVertical: 12,
  },
  dayPill: {
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 999,
  },
  dayText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  capsuleRow: {
    alignItems: "center",
    marginTop: 8,
    marginBottom: 4,
  },
  capsulePill: {
    paddingHorizontal: 11,
    paddingVertical: 4,
    borderRadius: 999,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  capsuleText: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  eventRow: {
    flexDirection: "row",
    alignItems: "center",
    marginVertical: 14,
    gap: 10,
  },
  eventLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  eventCenter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  eventText: {
    fontSize: 13,
    flexShrink: 1,
  },
  eventTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  userRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "flex-end",
    gap: 6,
  },
  userBubble: {
    maxWidth: "74%",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  userText: {
    fontSize: 15,
    lineHeight: 21,
  },
  herRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
  },
  herAvatarSlot: {
    width: 36,
  },
  herCol: {
    flex: 1,
    gap: 4,
  },
  herName: {
    fontSize: 12,
    paddingLeft: 4,
  },
  herBubbleLine: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 6,
  },
  herBubble: {
    maxWidth: "82%",
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  segmentStack: {
    gap: 8,
  },
  segmentBlock: {
    gap: 2,
  },
  jaText: {
    fontSize: 16,
    lineHeight: 23,
  },
  zhText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  pendingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 22,
  },
  lookingUpText: {
    fontSize: 11,
    lineHeight: 16,
  },
  metaTime: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
    marginBottom: 2,
  },
  photoPending: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  photoFailed: {
    alignSelf: "flex-start",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  photoNoteText: {
    fontSize: 12,
  },
  photoLink: {
    fontSize: 12,
    fontWeight: "600",
  },
  photoThumbWrap: {
    alignSelf: "flex-start",
    borderRadius: 16,
    overflow: "hidden",
  },
  photoThumb: {
    width: 196,
    height: 196,
    borderRadius: 16,
  },
  toastWrap: {
    position: "absolute",
    bottom: 78,
    alignSelf: "center",
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
  },
  toastText: {
    color: "#ffffff",
    fontSize: 12,
    fontWeight: "500",
  },
  turnErrorBar: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  turnErrorText: {
    flex: 1,
    fontSize: 13,
  },
  checkKeyBtn: {
    minHeight: 34,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  checkKeyText: {
    fontSize: 12,
    fontWeight: "600",
  },
  closeErrorBtn: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  composerWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  composerRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  composerInput: {
    flex: 1,
    minHeight: 40,
    maxHeight: 108,
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingTop: Platform.OS === "ios" ? 10 : 8,
    paddingBottom: Platform.OS === "ios" ? 10 : 8,
    fontSize: 16,
    lineHeight: 21,
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 2,
  },
  composerCardRow: {
    minHeight: 44,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  composerCardLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 160,
  },
  composerCardText: {
    fontSize: 14,
    lineHeight: 20,
    flex: 1,
  },
  composerCardActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginLeft: "auto",
  },
  outlineCardBtn: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  outlineCardBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  herCardBtn: {
    height: 38,
    paddingHorizontal: 14,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  herCardBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  // Overflow menu popover
  menuBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.18)",
  },
  overflowMenu: {
    position: "absolute",
    right: 12,
    minWidth: 172,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
    shadowColor: "#000000",
    shadowOpacity: 0.25,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 10,
  },
  overflowItem: {
    height: 44,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 11,
  },
  overflowItemText: {
    fontSize: 15,
    flex: 1,
  },
  menuRowDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  // Dialogs & sheets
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
  dialogHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  dialogTitle: {
    fontSize: 16,
    fontWeight: "600",
    flex: 1,
  },
  affinityNote: {
    fontSize: 14,
    lineHeight: 20,
  },
  tiersRow: {
    flexDirection: "row",
    gap: 5,
  },
  tierPill: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  tierPillText: {
    fontSize: 11,
  },
  affinityRule: {
    fontSize: 12,
    lineHeight: 18,
  },
  giftPrimaryBtn: {
    height: 44,
    borderRadius: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  giftPrimaryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
  },
  sheetDismiss: {
    flex: 1,
  },
  modalSheet: {
    maxHeight: "82%",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheetHeader: {
    minHeight: 56,
    paddingLeft: 18,
    paddingRight: 6,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sheetTitleCol: {
    flex: 1,
    gap: 2,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  sheetSub: {
    fontSize: 12,
  },
  // Achievements sheet
  achList: {
    paddingHorizontal: 18,
    paddingVertical: 8,
    paddingBottom: 24,
  },
  achRow: {
    minHeight: 58,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    paddingVertical: 6,
  },
  achMain: {
    flex: 1,
    gap: 2,
  },
  achNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  achName: {
    fontSize: 15,
  },
  achUnseenDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  achProgress: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  stageDots: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  stageDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  achReward: {
    width: 58,
    textAlign: "right",
    fontSize: 11,
  },
  achRewardWide: {
    fontSize: 12,
  },
  completeRow: {
    minHeight: 56,
    marginTop: 6,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  // Outfit picker
  outfitGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    padding: 12,
    gap: 10,
  },
  outfitTile: {
    width: "31%",
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 5,
    gap: 5,
  },
  outfitThumbWrap: {
    width: "100%",
    aspectRatio: 4 / 5,
    borderRadius: 8,
    overflow: "hidden",
    position: "relative",
  },
  outfitThumb: {
    width: "100%",
    height: "100%",
  },
  wearingBadge: {
    position: "absolute",
    left: 4,
    bottom: 4,
    backgroundColor: "rgba(0,0,0,0.72)",
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 5,
  },
  wearingBadgeText: {
    color: "#ffffff",
    fontSize: 9,
    fontWeight: "600",
  },
  outfitCardName: {
    fontSize: 11,
    lineHeight: 15,
    height: 30,
  },
  lookSegment: {
    flexDirection: "row",
    borderRadius: 7,
    padding: 2,
    gap: 2,
  },
  lookOption: {
    flex: 1,
    paddingVertical: 4,
    borderRadius: 5,
    alignItems: "center",
  },
  lookOptionText: {
    fontSize: 10,
    fontWeight: "500",
  },
  onlyOneLook: {
    fontSize: 10,
    textAlign: "center",
    paddingVertical: 4,
  },
  outfitFooter: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  outfitFooterInfo: {
    flex: 1,
    gap: 2,
  },
  outfitSelectedTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  outfitSelectedMeta: {
    fontSize: 11,
  },
  wearBtn: {
    height: 40,
    paddingHorizontal: 18,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  wearBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  // Bubble long-press sheet
  bubbleActionSheet: {
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    paddingTop: 6,
  },
  bubbleActionItem: {
    height: 52,
    paddingHorizontal: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  bubbleActionText: {
    fontSize: 15,
  },
  actionDivider: {
    height: StyleSheet.hairlineWidth,
  },
  bubbleActionCancel: {
    height: 50,
    alignItems: "center",
    justifyContent: "center",
  },
  bubbleActionCancelText: {
    fontSize: 15,
    fontWeight: "500",
  },
  // Photo viewer
  photoViewerBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.95)",
  },
  photoViewerSafe: {
    flex: 1,
  },
  photoViewerHeader: {
    height: 56,
    paddingHorizontal: 12,
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
  },
  photoViewerBody: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 16,
  },
  photoViewerImg: {
    width: "100%",
    height: "100%",
  },
  // History sheet
  historyErrorText: {
    paddingHorizontal: 16,
    paddingTop: 8,
    fontSize: 12,
  },
  historyListContent: {
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 20,
    gap: 6,
  },
  historyCenter: {
    paddingVertical: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  historyEmptyText: {
    fontSize: 13,
  },
  onlyCurrentHint: {
    fontSize: 12,
    paddingHorizontal: 12,
    paddingVertical: 14,
  },
  historyRow: {
    minHeight: 58,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 6,
  },
  historyRowMain: {
    flex: 1,
    paddingVertical: 10,
    gap: 4,
  },
  historyRowTop: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  historyRowTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: "500",
  },
  historyRowDay: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  currentBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  currentBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  historyRowPreview: {
    fontSize: 12,
  },
  historyDeleteBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  // Call overlay styles
  callRoot: {
    flex: 1,
  },
  callDimTop: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    backgroundColor: "rgba(0, 0, 0, 0.35)",
  },
  callDimBottom: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    height: "52%",
    opacity: 0.82,
  },
  callSafe: {
    flex: 1,
  },
  callHeader: {
    height: 56,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  callIconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  textOnlyPill: {
    height: 36,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  textOnlyPillIdle: {
    backgroundColor: "rgba(255,255,255,0.16)",
  },
  textOnlyPillActive: {
    backgroundColor: "#ffffff",
  },
  textOnlyText: {
    fontSize: 13,
    fontWeight: "600",
  },
  callCenter: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
    paddingHorizontal: 24,
  },
  callAvatarSpacer: {
    marginBottom: 4,
  },
  callName: {
    color: "#ffffff",
    fontSize: 26,
    fontWeight: "700",
    textAlign: "center",
  },
  callStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  callStatusText: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 14,
    fontVariant: ["tabular-nums"],
  },
  callBottom: {
    paddingHorizontal: 16,
    paddingBottom: 20,
    gap: 14,
  },
  lineCard: {
    backgroundColor: "rgba(255,255,255,0.13)",
    borderRadius: 24,
    paddingHorizontal: 18,
    paddingVertical: 16,
    gap: 10,
    alignItems: "center",
  },
  prevLineBlock: {
    opacity: 0.45,
    alignItems: "center",
    gap: 2,
  },
  prevLineJa: {
    color: "#ffffff",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  prevLineZh: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 12,
    lineHeight: 16,
    textAlign: "center",
  },
  currLineBlock: {
    alignItems: "center",
    gap: 4,
  },
  callJaText: {
    color: "#ffffff",
    fontSize: 17,
    lineHeight: 24,
    textAlign: "center",
  },
  callZhText: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  callHintText: {
    color: "rgba(255,255,255,0.7)",
    fontSize: 14,
    textAlign: "center",
  },
  callFootText: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 13,
    lineHeight: 18,
    textAlign: "center",
  },
  callDock: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: "rgba(255,255,255,0.13)",
    borderRadius: 999,
    padding: 8,
    gap: 8,
  },
  dockCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: "center",
    justifyContent: "center",
  },
  dockCircleIdle: {
    backgroundColor: "rgba(255,255,255,0.15)",
  },
  dockCircleActive: {
    backgroundColor: "#ffffff",
  },
  dockDisabled: {
    opacity: 0.35,
  },
  hangUpPill: {
    height: 56,
    paddingHorizontal: 22,
    borderRadius: 28,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  hangUpText: {
    color: "#ffffff",
    fontSize: 15,
    fontWeight: "600",
  },
  callTypingBar: {
    flexDirection: "row",
    alignItems: "flex-end",
    backgroundColor: "rgba(255,255,255,0.14)",
    borderRadius: 28,
    padding: 8,
    gap: 8,
  },
  callTypingClose: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255,255,255,0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  callTypingInput: {
    flex: 1,
    minHeight: 44,
    maxHeight: 112,
    borderRadius: 22,
    backgroundColor: "rgba(255,255,255,0.15)",
    color: "#ffffff",
    paddingHorizontal: 14,
    paddingTop: 11,
    paddingBottom: 11,
    fontSize: 16,
  },
  callTypingSend: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "#ffffff",
    alignItems: "center",
    justifyContent: "center",
  },
  endCardWrap: {
    paddingHorizontal: 20,
    paddingBottom: 32,
  },
  endCard: {
    backgroundColor: "rgba(255,255,255,0.14)",
    borderRadius: 24,
    padding: 22,
    gap: 10,
    alignItems: "center",
  },
  endCardTitle: {
    color: "#ffffff",
    fontSize: 18,
    fontWeight: "600",
    textAlign: "center",
  },
  endCardBody: {
    color: "rgba(255,255,255,0.8)",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  endCardMeta: {
    color: "rgba(255,255,255,0.6)",
    fontSize: 11,
    textAlign: "center",
  },
  endCardActions: {
    marginTop: 8,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  endSecondaryBtn: {
    height: 44,
    paddingHorizontal: 20,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,0.16)",
    alignItems: "center",
    justifyContent: "center",
  },
  endSecondaryText: {
    color: "#ffffff",
    fontSize: 15,
    fontWeight: "500",
  },
  endPrimaryBtn: {
    height: 44,
    paddingHorizontal: 24,
    borderRadius: 999,
    backgroundColor: "#ffffff",
    alignItems: "center",
    justifyContent: "center",
  },
  endPrimaryText: {
    color: "#0a0a0a",
    fontSize: 15,
    fontWeight: "600",
  },
});
