import {
  ApiError,
  createConversation,
  deleteConversation,
  getAccount,
  listCharacters,
  listConversations,
  listMessages,
  sendTurn,
  type Account,
  type CallEvent,
  type Character,
  type ListedConversation,
  type Look,
  type Segment,
} from "@/lib/api";
import { backendEnd, droppedEnd, endCard, startFailedEnd, type CallEnd } from "@/lib/callEnd";
import { loadCallPreferences, saveCallPreferences } from "@/lib/callPreferences";
import { callTime, showTime } from "@/lib/callTime";
import { eventText } from "@/lib/conversationEvents";
import { conversationLog, emptyLog } from "@/lib/conversationLog";
import { imageColorScale } from "@/lib/imageColor";
import { lookingUpText } from "@/lib/lookingUp";
import { linesOf, type Line } from "@/lib/messageLines";
import { detectTimezone } from "@/lib/timezone";
import {
  getCallSpeakerEnabled,
  setCallSpeakerEnabled,
  startCall,
  type Call,
  type CallHandlers,
} from "@mobile/adapters/call.native";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { getAppMode } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Gift,
  History,
  Keyboard,
  MessageCircleOff,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  Plus,
  Send,
  Trash2,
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
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

type CallPhase = "idle" | "dialing" | "connected" | "ended";

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

function formatConversationDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}/${mm}/${dd} ${hh}:${min}`;
}

function formatBubbleTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function ConversationScreen() {
  const params = useLocalSearchParams<{ characterId: string | string[] }>();
  const characterId = Array.isArray(params.characterId)
    ? params.characterId[0]
    : params.characterId;

  const isDark = useColorScheme() === "dark";
  const mode = isDark ? "dark" : "light";
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [account, setAccount] = useState<Account | null>(null);
  const [character, setCharacter] = useState<Character | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [log, dispatchLog] = useReducer(conversationLog, emptyLog);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [lookingUp, setLookingUp] = useState<Look[] | null>(null);
  const [turnError, setTurnError] = useState<{ message: string; isOwnKey: boolean } | null>(null);

  // Conversation switcher / history modal state
  const [conversations, setConversations] = useState<ListedConversation[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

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
  const attemptIdRef = useRef(0);
  const backendEndRef = useRef<CallEnd | null>(null);
  const callSinceRef = useRef<number | null>(null);
  const callSegmentsRef = useRef<Segment[]>([]);
  const activeSegmentIdxRef = useRef<number>(0);
  const currentLineRef = useRef<Segment | null>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const turnAbortRef = useRef<AbortController | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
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

  const openOrCreateConversation = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!characterId) {
      setLoadError("缺少角色参数");
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [acc, chars, convs] = await Promise.all([
        getAccount(),
        listCharacters(),
        listConversations(characterId),
      ]);
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      const found = chars.find((c) => c.id === characterId) ?? null;
      if (!found) {
        setLoadError("未找到该角色");
        return;
      }
      setAccount(acc);
      setCharacter(found);
      setConversations(convs);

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
    } catch (e) {
      if (!mountedRef.current || loadSeqRef.current !== seq) return;
      setLoadError(e instanceof Error ? e.message : "无法打开对话");
    } finally {
      if (mountedRef.current && loadSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, [characterId]);

  useEffect(() => {
    void openOrCreateConversation();
  }, [openOrCreateConversation]);

  // Call clock ticker
  useEffect(() => {
    if (callPhase !== "connected") return;
    setCallNow(Date.now());
    const timer = setInterval(() => setCallNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [callPhase]);

  // Ensure in-flight text turns and active calls tear down cleanly when screen unmounts
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
      turnAbortRef.current?.abort();
      turnAbortRef.current = null;
      attemptIdRef.current += 1;
      const active = callRef.current;
      callRef.current = null;
      if (active) {
        void active.leave().catch(() => {});
      }
    };
  }, []);

  const lines = useMemo(
    () => linesOf(log.entries, new Date(), false),
    [log.entries],
  );

  const isConversationEnded = useMemo(
    () => log.entries.some((e) => e.kind === "event" && e.event === "ended"),
    [log.entries],
  );

  const scrollToBottom = useCallback((animated = true) => {
    requestAnimationFrame(() => {
      listRef.current?.scrollToEnd({ animated });
    });
  }, []);

  useEffect(() => {
    if (lines.length > 0) {
      scrollToBottom(false);
    }
  }, [lines.length, scrollToBottom]);

  const handleSendText = useCallback(async () => {
    const text = draft.trim();
    if (!text || !conversationId || !account || sending || isConversationEnded) return;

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
      for await (const event of sendTurn(conversationId, text, account.id, controller.signal)) {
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
        // User navigated away or cancelled the in-flight turn; do not surface as an error.
      } else if (e instanceof ApiError) {
        failureMsg = e.message;
        isOwnKeyError = e.code === "own_key";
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
  }, [account, conversationId, draft, isConversationEnded, scrollToBottom, sending]);

  const refreshConversationList = useCallback(async () => {
    if (!characterId) return;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const list = await listConversations(characterId);
      setConversations(list);
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : "加载对话列表失败");
    } finally {
      setHistoryLoading(false);
    }
  }, [characterId]);

  const handleOpenHistory = useCallback(() => {
    setHistoryOpen(true);
    void refreshConversationList();
  }, [refreshConversationList]);

  const handleSelectConversation = useCallback(
    async (convId: string) => {
      if (historyBusy || sending) return;
      if (convId === conversationId) {
        setHistoryOpen(false);
        return;
      }
      setHistoryBusy(true);
      setHistoryError(null);
      try {
        const messages = await listMessages(convId);
        setConversationId(convId);
        setTurnError(null);
        setLookingUp(null);
        dispatchLog({ type: "loaded", messages });
        setHistoryOpen(false);
      } catch (e) {
        setHistoryError(e instanceof Error ? e.message : "切换对话失败");
      } finally {
        setHistoryBusy(false);
      }
    },
    [conversationId, historyBusy, sending],
  );

  const handleCreateNewConversation = useCallback(async () => {
    if (!characterId || historyBusy || sending) return;
    setHistoryBusy(true);
    setHistoryError(null);
    try {
      const created = await createConversation(characterId);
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
      setConversations(updated);
      setHistoryOpen(false);
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : "新建对话失败");
    } finally {
      setHistoryBusy(false);
    }
  }, [characterId, conversations, historyBusy, sending]);

  const confirmDeleteConversation = useCallback(
    (conv: ListedConversation) => {
      const title = conv.title?.trim() || "未命名对话";
      Alert.alert("删除历史对话", `确定删除「${title}」吗？删除后无法恢复。`, [
        { text: "取消", style: "cancel" },
        {
          text: "删除",
          style: "destructive",
          onPress: () => {
            void (async () => {
              if (!characterId || historyBusy) return;
              setHistoryBusy(true);
              setHistoryError(null);
              try {
                await deleteConversation(conv.id);
                const nextList = await listConversations(characterId);
                setConversations(nextList);
                if (conv.id === conversationId) {
                  let fallbackId = nextList[0]?.id ?? null;
                  if (!fallbackId) {
                    const created = await createConversation(characterId);
                    fallbackId = created.id;
                    setConversations([
                      { ...created, title: null, last_message: null, ended: false },
                    ]);
                  }
                  setConversationId(fallbackId);
                  const messages = await listMessages(fallbackId);
                  dispatchLog({ type: "loaded", messages });
                }
              } catch (e) {
                setHistoryError(e instanceof Error ? e.message : "删除历史对话失败");
              } finally {
                setHistoryBusy(false);
              }
            })();
          },
        },
      ]);
    },
    [characterId, conversationId, historyBusy],
  );

  const updateCurrentLine = useCallback((next: Segment | null, pushPrevious: boolean) => {
    if (pushPrevious && currentLineRef.current && (currentLineRef.current.ja || currentLineRef.current.zh)) {
      setPreviousLine(currentLineRef.current);
    }
    currentLineRef.current = next;
    setCurrentLine(next);
  }, []);

  const finishCallWithEnd = useCallback((end: CallEnd | null) => {
    attemptIdRef.current += 1;
    callRef.current = null;
    setMicMuted(false);
    setCallTypingOpen(false);
    setCallHearing("");
    setCallLookingUp(null);

    const startedAt = callSinceRef.current;
    const seconds = startedAt !== null ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : null;
    callSinceRef.current = null;
    setCallSince(null);
    setCallMaxSeconds(null);

    if (end) {
      setCallEnded({ end, seconds });
      setCallPhase("ended");
      setCallExpanded(true);
    } else {
      setCallEnded(null);
      setCallPhase("idle");
      setCallExpanded(false);
    }
  }, []);

  const handleCallEvent = useCallback(
    (event: CallEvent) => {
      switch (event.type) {
        case "ended":
          backendEndRef.current = backendEnd(event);
          if (event.event) {
            dispatchLog({ type: "event", event: event.event });
          }
          return;
        case "user":
          setCallHearing("");
          setCallLookingUp(null);
          if (currentLineRef.current && (currentLineRef.current.ja || currentLineRef.current.zh)) {
            setPreviousLine(currentLineRef.current);
          }
          callSegmentsRef.current = [];
          activeSegmentIdxRef.current = 0;
          dispatchLog({ type: "user", text: event.text, at: new Date().toISOString() });
          return;
        case "delta": {
          setCallLookingUp(null);
          setCallTypedLine(null);
          const segments = callSegmentsRef.current;
          const prev = segments[event.segment] ?? { ja: "", zh: "" };
          const updated: Segment = { ...prev, [event.lang]: prev[event.lang] + event.text };
          segments[event.segment] = updated;
          if (event.segment === activeSegmentIdxRef.current || !currentLineRef.current) {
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
            if (seg) {
              updateCurrentLine(seg, true);
            }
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
          if (shown) {
            updateCurrentLine(shown, false);
          }
          dispatchLog(event);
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
    [updateCurrentLine],
  );

  const handleStartCall = useCallback(async () => {
    if (getAppMode() === "local") {
      Alert.alert(
        "实时语音通话暂未开放",
        "纯本地实时语音通话将在 v0.2-C 推出。如需现在体验实时语音通话，可在设置中连接自托管服务器。",
        [
          { text: "知道了", style: "cancel" },
          { text: "前往设置", onPress: () => router.push("/(tabs)/settings") },
        ],
      );
      return;
    }

    if (!conversationId || !account || sending || isConversationEnded) return;
    if (callPhase === "dialing" || callPhase === "connected") {
      setCallExpanded(true);
      return;
    }

    const prefs = loadCallPreferences();
    const myAttempt = ++attemptIdRef.current;
    backendEndRef.current = null;
    callSegmentsRef.current = [];
    activeSegmentIdxRef.current = 0;
    currentLineRef.current = null;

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
      const started = await startCall(conversationId, prefs, handlers, account.id);
      if (!isCurrent()) {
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
      if (!isCurrent()) return;
      finishCallWithEnd(startFailedEnd(e));
    }
  }, [
    account,
    callPhase,
    conversationId,
    finishCallWithEnd,
    handleCallEvent,
    isConversationEnded,
    router,
    sending,
  ]);

  const handleHangUp = useCallback(async () => {
    const active = callRef.current;
    finishCallWithEnd(null);
    if (active) {
      await active.hangUp().catch(() => {});
    }
  }, [finishCallWithEnd]);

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
    if (callPhase === "dialing") return "正在呼叫…";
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
      timeZone: detectTimezone(),
      giftsOpen: false,
      exemptingKeys: account?.exempting_keys ?? null,
    });
  }, [account?.exempting_keys, callEnded, character]);

  const avatarSource = useMemo(
    () => resolveMediaSource(character?.avatar_url),
    [character?.avatar_url],
  );
  const bgSource = useMemo(
    () => resolveMediaSource(character?.background_url),
    [character?.background_url],
  );

  const renderLine = useCallback(
    ({ item }: { item: Line }) => {
      if (item.kind === "day") {
        return (
          <View style={styles.dayRow}>
            <View
              style={[
                styles.dayPill,
                { backgroundColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)" },
              ]}
            >
              <Text style={[styles.dayText, { color: mutedFg }]}>{item.label}</Text>
            </View>
          </View>
        );
      }

      if (item.kind === "cue" || item.kind === "photos-used-up") {
        return null;
      }

      const { entry, first, last } = item;

      if (entry.kind === "event") {
        const lineColor = isDark ? "rgba(255,255,255,0.15)" : "rgba(0,0,0,0.14)";
        return (
          <View style={styles.eventRow}>
            <View style={[styles.eventLine, { backgroundColor: lineColor }]} />
            <View style={styles.eventCenter}>
              {entry.event === "hung_up" ? (
                <PhoneOff size={13} color={mutedFg} />
              ) : entry.event === "gift" ? (
                <Gift size={13} color={mutedFg} />
              ) : (
                <MessageCircleOff size={13} color={mutedFg} />
              )}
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
            <View style={[styles.userBubble, bubbleRadii, { backgroundColor: producerInk }]}>
              <Text style={[styles.userText, { color: onProducerInk }]}>{entry.text}</Text>
            </View>
          </View>
        );
      }

      // Character bilingual segmented bubble (Original Japanese 16pt on top, Chinese subtitle 12pt muted below)
      const herRadii = {
        borderTopRightRadius: 22,
        borderBottomRightRadius: 22,
        borderTopLeftRadius: first ? 22 : 6,
        borderBottomLeftRadius: last ? 22 : 6,
      };
      const showLookingUp = entry.pending && lookingUp && lookingUp.length > 0;
      const charName = character?.name ?? "";

      return (
        <View style={[styles.herRow, { marginTop: first ? 10 : 4 }]}>
          <View style={styles.herAvatarSlot}>
            {first ? (
              <View style={[styles.bubbleAvatar, { backgroundColor: scale.wall[mode] }]}>
                {avatarSource ? (
                  <Image
                    source={avatarSource}
                    style={styles.bubbleAvatarImg}
                    contentFit="cover"
                    cachePolicy={mediaCachePolicy(avatarSource)}
                  />
                ) : (
                  <Text style={[styles.bubbleAvatarFallback, { color: fg }]}>
                    {character?.short_name?.slice(0, 1) || charName.slice(0, 1)}
                  </Text>
                )}
              </View>
            ) : null}
          </View>

          <View style={styles.herCol}>
            {first ? (
              <Text style={[styles.herName, { color: mutedFg }]}>{charName}</Text>
            ) : null}

            <View style={styles.herBubbleLine}>
              <View style={[styles.herBubble, herRadii, { backgroundColor: herBubble }]}>
                {entry.segments.length > 0 ? (
                  <View style={styles.segmentStack}>
                    {entry.segments.map((seg, idx) => (
                      <View key={idx} style={styles.segmentBlock}>
                        {seg.ja ? (
                          <Text style={[styles.jaText, { color: fg }]}>{seg.ja}</Text>
                        ) : null}
                        {seg.zh ? (
                          <Text style={[styles.zhText, { color: mutedFg }]}>{seg.zh}</Text>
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
              </View>

              {last && !entry.pending ? (
                <Text style={[styles.metaTime, { color: mutedFg }]}>
                  {formatBubbleTime(entry.at)}
                </Text>
              ) : null}
            </View>
          </View>
        </View>
      );
    },
    [
      avatarSource,
      character?.name,
      character?.short_name,
      fg,
      herBubble,
      isDark,
      lookingUp,
      mode,
      mutedFg,
      onProducerInk,
      producerInk,
      scale.wall,
    ],
  );

  const liveCall = callPhase === "dialing" || callPhase === "connected";
  const wallpaper = scale.wall[mode];
  const canSend = draft.trim().length > 0 && !sending && !loading && !isConversationEnded;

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
            accessibilityLabel="返回"
          >
            <ArrowLeft size={22} color={fg} />
          </Pressable>
        </View>
        <View style={styles.centerState}>
          <Text style={[styles.errorBody, { color: mutedFg }]}>
            {loadError ?? "无法加载对话"}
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

  return (
    <View style={[styles.root, { backgroundColor: wallpaper }]}>
      <SafeAreaView edges={["top"]} style={{ backgroundColor: wallpaper }}>
        <View style={styles.chatHeader}>
          <Pressable
            onPress={() => router.back()}
            accessibilityRole="button"
            accessibilityLabel="返回对话列表"
            style={styles.iconBtn}
          >
            <ArrowLeft size={22} color={fg} />
          </Pressable>

          <Text style={[styles.headerName, { color: fg }]} numberOfLines={1}>
            {character.name}
          </Text>

          <Pressable
            onPress={handleOpenHistory}
            disabled={sending}
            accessibilityRole="button"
            accessibilityLabel="对话列表与新建对话"
            style={({ pressed }) => [
              styles.iconBtn,
              { opacity: sending ? 0.35 : pressed ? 0.6 : 1 },
            ]}
          >
            <History size={21} color={fg} />
          </Pressable>

          <Pressable
            onPress={() => void handleStartCall()}
            disabled={getAppMode() === "remote" && (sending || isConversationEnded)}
            accessibilityRole="button"
            accessibilityLabel={liveCall ? "回到通话" : `给${character.name}打电话`}
            style={({ pressed }) => [
              styles.iconBtn,
              {
                opacity:
                  getAppMode() === "remote" && (sending || isConversationEnded)
                    ? 0.35
                    : pressed
                      ? 0.6
                      : 1,
              },
            ]}
          >
            <Phone size={21} color={scale.mark[mode]} />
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
                {callPhase === "dialing" ? "正在呼叫…" : `通话中 ${callClockText}`}
              </Text>
            </View>
            <View style={styles.callBarRight}>
              <Text style={styles.callBarAction}>回到通话</Text>
              <ChevronRight size={15} color="rgba(255,255,255,0.8)" />
            </View>
          </Pressable>
        ) : null}
      </SafeAreaView>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <FlatList
          ref={listRef}
          data={lines}
          keyExtractor={(line) => (line.kind === "entry" ? line.entry.key : line.key)}
          renderItem={renderLine}
          contentContainerStyle={styles.messagesContent}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={
            <View style={styles.emptyChat}>
              <Text style={[styles.emptyChatText, { color: mutedFg }]}>
                和 {character.name} 说点什么吧
              </Text>
            </View>
          }
        />

        {turnError ? (
          <View
            style={[
              styles.turnErrorBar,
              { backgroundColor: bg, borderTopColor: border },
            ]}
          >
            <Text style={[styles.turnErrorText, { color: hangUpRed }]}>{turnError.message}</Text>
            {turnError.isOwnKey ? (
              <Pressable
                onPress={() => router.push("/(tabs)/settings")}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.checkKeyBtn,
                  { borderColor: border, backgroundColor: pressed ? muted : bg },
                ]}
              >
                <Text style={[styles.checkKeyText, { color: fg }]}>检查密钥</Text>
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
          {isConversationEnded ? (
            <View style={styles.endedNoticeRow}>
              <MessageCircleOff size={18} color={mutedFg} />
              <Text style={[styles.endedNoticeText, { color: mutedFg }]}>
                {character.name}结束了对话
              </Text>
            </View>
          ) : (
            <View style={styles.composerRow}>
              <TextInput
                value={draft}
                onChangeText={setDraft}
                placeholder={`发消息给 ${character.short_name || character.name}`}
                placeholderTextColor={mutedFg}
                multiline
                maxLength={2000}
                editable={!sending}
                style={[styles.composerInput, { backgroundColor: muted, color: fg }]}
              />
              <Pressable
                disabled={!canSend}
                onPress={() => void handleSendText()}
                accessibilityRole="button"
                accessibilityLabel="发送"
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: scale.button.bg[mode],
                    opacity: !canSend ? 0.35 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                {sending ? (
                  <ActivityIndicator size="small" color={scale.button.fg[mode]} />
                ) : (
                  <Send size={18} color={scale.button.fg[mode]} />
                )}
              </Pressable>
            </View>
          )}
        </View>
      </KeyboardAvoidingView>

      {/* Fullscreen dark call overlay (DESIGN.md Call layer) */}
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

          {/* Background artwork or blurred avatar */}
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
          <View style={[styles.callDimBottom, { backgroundColor: scale.call.deep }]} />

          <SafeAreaView style={styles.callSafe}>
            <KeyboardAvoidingView
              style={styles.flex}
              behavior={Platform.OS === "ios" ? "padding" : "height"}
            >
              {/* Call header */}
              <View style={styles.callHeader}>
                {liveCall ? (
                  <Pressable
                    onPress={() => {
                      setCallTypingOpen(false);
                      setCallExpanded(false);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel="收起通话界面"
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
                      textOnly ? styles.textOnlyPillActive : styles.textOnlyPillIdle,
                    ]}
                  >
                    <Text
                      style={[
                        styles.textOnlyText,
                        { color: textOnly ? "#0a0a0a" : "#ffffff" },
                      ]}
                    >
                      只看文字
                    </Text>
                  </Pressable>
                ) : (
                  <View />
                )}
              </View>

              {/* Center identity & status */}
              <View style={styles.callCenter}>
                <View style={styles.callAvatarWrap}>
                  {avatarSource ? (
                    <Image
                      source={avatarSource}
                      style={styles.callAvatarImg}
                      contentFit="cover"
                      cachePolicy={mediaCachePolicy(avatarSource)}
                    />
                  ) : (
                    <Text style={styles.callAvatarFallback}>
                      {character.short_name?.slice(0, 1) || character.name.slice(0, 1)}
                    </Text>
                  )}
                </View>

                <Text style={styles.callName}>{character.name}</Text>

                {callPhase === "ended" ? (
                  <View style={styles.callStatusRow}>
                    <PhoneOff size={14} color="rgba(255,255,255,0.8)" />
                    <Text style={styles.callStatusText}>
                      {callEnded?.seconds !== null && callEnded?.seconds !== undefined
                        ? `通话已结束 · ${showTime({ kind: "elapsed", seconds: callEnded.seconds })}`
                        : "通话已结束"}
                    </Text>
                  </View>
                ) : (
                  <Text style={styles.callStatusText}>{callClockText}</Text>
                )}
              </View>

              {/* Bottom area: End card OR Live bilingual line card + dock */}
              {callPhase === "ended" && endedCardInfo ? (
                <View style={styles.endCardWrap}>
                  <View style={styles.endCard}>
                    <Text style={styles.endCardTitle}>{endedCardInfo.title}</Text>
                    {endedCardInfo.detail ? (
                      <Text style={styles.endCardBody}>{endedCardInfo.detail}</Text>
                    ) : null}
                    {endedCardInfo.body ? (
                      <Text style={styles.endCardBody}>{endedCardInfo.body}</Text>
                    ) : null}
                    <Text style={styles.endCardMeta}>
                      {endedCardInfo.counts ? "本次通话计入本小时限额" : "本次通话不计入限额"}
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
                        <Text style={styles.endSecondaryText}>回到对话</Text>
                      </Pressable>

                      {endedCardInfo.action === "redial" ? (
                        <Pressable
                          onPress={() => void handleStartCall()}
                          style={styles.endPrimaryBtn}
                        >
                          <Text style={styles.endPrimaryText}>重拨</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  </View>
                </View>
              ) : (
                <View style={styles.callBottom}>
                  {/* Live bilingual line card */}
                  {callPhase === "connected" ? (
                    <View style={styles.lineCard}>
                      {textOnly && previousLine && (previousLine.ja || previousLine.zh) ? (
                        <View style={styles.prevLineBlock}>
                          {previousLine.ja ? (
                            <Text style={styles.prevLineJa}>{previousLine.ja}</Text>
                          ) : null}
                          {previousLine.zh ? (
                            <Text style={styles.prevLineZh}>{previousLine.zh}</Text>
                          ) : null}
                        </View>
                      ) : null}

                      {currentLine && (currentLine.ja || currentLine.zh) ? (
                        <View style={styles.currLineBlock}>
                          {currentLine.ja ? (
                            <Text style={styles.callJaText}>{currentLine.ja}</Text>
                          ) : null}
                          {currentLine.zh ? (
                            <Text style={styles.callZhText}>{currentLine.zh}</Text>
                          ) : null}
                        </View>
                      ) : !callTypedLine ? (
                        <Text style={styles.callHintText}>直接说话就好</Text>
                      ) : null}

                      {callHearing ? (
                        <Text style={styles.callFootText} numberOfLines={2}>
                          你：{callHearing}
                        </Text>
                      ) : callLookingUp && callLookingUp.length > 0 ? (
                        <Text style={styles.callFootText}>
                          {lookingUpText(character.name, callLookingUp)}
                        </Text>
                      ) : callTypedLine ? (
                        <Text style={styles.callFootText} numberOfLines={2}>
                          你：{callTypedLine}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}

                  {/* Call dock OR in-call typing bar */}
                  {callTypingOpen && callPhase === "connected" ? (
                    <View style={styles.callTypingBar}>
                      <Pressable
                        onPress={() => setCallTypingOpen(false)}
                        accessibilityRole="button"
                        accessibilityLabel="收起输入栏"
                        style={styles.callTypingClose}
                      >
                        <X size={20} color="#ffffff" />
                      </Pressable>
                      <TextInput
                        value={callTypingDraft}
                        onChangeText={setCallTypingDraft}
                        placeholder="打字插话…"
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
                        accessibilityLabel="发送通话文字"
                        style={[
                          styles.callTypingSend,
                          { opacity: callTypingDraft.trim() ? 1 : 0.4 },
                        ]}
                      >
                        <Send size={18} color="#0a0a0a" />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={styles.callDock}>
                      <Pressable
                        disabled={callPhase !== "connected"}
                        onPress={handleToggleMic}
                        accessibilityRole="button"
                        accessibilityLabel={micMuted ? "取消静音" : "静音"}
                        style={[
                          styles.dockCircle,
                          micMuted ? styles.dockCircleActive : styles.dockCircleIdle,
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
                        accessibilityLabel={speakerOn ? "切换听筒" : "打开扬声器"}
                        style={[
                          styles.dockCircle,
                          speakerOn ? styles.dockCircleActive : styles.dockCircleIdle,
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
                        accessibilityLabel="通话中打字"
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
                        accessibilityLabel="挂断"
                        style={[styles.hangUpPill, { backgroundColor: hangUpRed }]}
                      >
                        <PhoneOff size={20} color="#ffffff" />
                        <Text style={styles.hangUpText}>挂断</Text>
                      </Pressable>
                    </View>
                  )}
                </View>
              )}
            </KeyboardAvoidingView>
          </SafeAreaView>
        </View>
      </Modal>

      {/* Conversation list & new conversation modal */}
      <Modal
        visible={historyOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setHistoryOpen(false)}
      >
        <View style={styles.historyBackdrop}>
          <Pressable
            style={styles.historyBackdropDismiss}
            onPress={() => setHistoryOpen(false)}
          />
          <SafeAreaView
            edges={["bottom"]}
            style={[styles.historySheet, { backgroundColor: bg, borderTopColor: border }]}
          >
            <View style={[styles.historyHeader, { borderBottomColor: border }]}>
              <Text style={[styles.historyTitle, { color: fg }]}>
                {character.name} 的对话
              </Text>
              <Pressable
                onPress={() => setHistoryOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="关闭对话列表"
                style={styles.iconBtn}
              >
                <X size={20} color={fg} />
              </Pressable>
            </View>

            <View style={styles.historyToolbar}>
              <Pressable
                disabled={historyBusy || sending}
                onPress={() => void handleCreateNewConversation()}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.newConvBtn,
                  {
                    backgroundColor: fg,
                    opacity: historyBusy || sending ? 0.5 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {historyBusy ? (
                  <ActivityIndicator size="small" color={bg} />
                ) : (
                  <>
                    <Plus size={16} color={bg} />
                    <Text style={[styles.newConvBtnText, { color: bg }]}>开启新对话</Text>
                  </>
                )}
              </Pressable>
            </View>

            {historyError ? (
              <Text style={[styles.historyErrorText, { color: hangUpRed }]}>{historyError}</Text>
            ) : null}

            {historyLoading && conversations.length === 0 ? (
              <View style={styles.historyCenter}>
                <ActivityIndicator size="small" color={fg} />
              </View>
            ) : (
              <FlatList
                data={conversations}
                keyExtractor={(item) => item.id}
                contentContainerStyle={styles.historyListContent}
                ListEmptyComponent={
                  <View style={styles.historyCenter}>
                    <Text style={[styles.historyEmptyText, { color: mutedFg }]}>
                      暂无历史对话
                    </Text>
                  </View>
                }
                renderItem={({ item, index }) => {
                  const isCurrent = item.id === conversationId;
                  const canDelete = index > 0;
                  const displayTitle = item.title?.trim() || "未命名对话";
                  const dateLabel = formatConversationDate(item.created_at);
                  return (
                    <View
                      style={[
                        styles.historyRow,
                        {
                          backgroundColor: isCurrent ? muted : bg,
                          borderColor: border,
                        },
                      ]}
                    >
                      <Pressable
                        disabled={historyBusy}
                        onPress={() => void handleSelectConversation(item.id)}
                        style={styles.historyRowMain}
                      >
                        <View style={styles.historyRowTop}>
                          <Text
                            style={[styles.historyRowTitle, { color: fg }]}
                            numberOfLines={1}
                          >
                            {displayTitle}
                          </Text>
                          {isCurrent ? (
                            <View style={[styles.currentBadge, { borderColor: border, backgroundColor: bg }]}>
                              <Text style={[styles.currentBadgeText, { color: fg }]}>当前</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text style={[styles.historyRowMeta, { color: mutedFg }]} numberOfLines={1}>
                          {dateLabel}
                          {item.ended ? " · 已结束" : ""}
                        </Text>
                      </Pressable>

                      {canDelete ? (
                        <Pressable
                          disabled={historyBusy}
                          onPress={() => confirmDeleteConversation(item)}
                          accessibilityRole="button"
                          accessibilityLabel={`删除历史对话 ${displayTitle}`}
                          style={({ pressed }) => [
                            styles.historyDeleteBtn,
                            { opacity: historyBusy ? 0.4 : pressed ? 0.6 : 1 },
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
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  iconBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  headerName: {
    flex: 1,
    fontSize: 17,
    fontWeight: "600",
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
  },
  emptyChatText: {
    fontSize: 14,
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
  },
  eventText: {
    fontSize: 13,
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
  bubbleAvatar: {
    width: 36,
    height: 36,
    borderRadius: 18,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  bubbleAvatarImg: {
    width: 36,
    height: 36,
  },
  bubbleAvatarFallback: {
    fontSize: 14,
    fontWeight: "600",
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
    fontSize: 12,
    lineHeight: 17,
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
    minHeight: 36,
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
  historyBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.45)",
    justifyContent: "flex-end",
  },
  historyBackdropDismiss: {
    flex: 1,
  },
  historySheet: {
    maxHeight: "76%",
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  historyHeader: {
    height: 54,
    paddingLeft: 18,
    paddingRight: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  historyTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  historyToolbar: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 8,
  },
  newConvBtn: {
    height: 44,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  newConvBtnText: {
    fontSize: 14,
    fontWeight: "600",
  },
  historyErrorText: {
    paddingHorizontal: 16,
    paddingBottom: 8,
    fontSize: 12,
  },
  historyListContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
    paddingBottom: 20,
    gap: 8,
  },
  historyCenter: {
    paddingVertical: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  historyEmptyText: {
    fontSize: 13,
  },
  historyRow: {
    minHeight: 58,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 14,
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
    gap: 8,
  },
  historyRowTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: "500",
  },
  currentBadge: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  currentBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  historyRowMeta: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  historyDeleteBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  composerWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingTop: 8,
  },
  endedNoticeRow: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  endedNoticeText: {
    fontSize: 14,
  },
  composerRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  composerInput: {
    flex: 1,
    minHeight: 42,
    maxHeight: 120,
    borderRadius: 22,
    paddingHorizontal: 16,
    paddingTop: Platform.OS === "ios" ? 10 : 9,
    paddingBottom: Platform.OS === "ios" ? 10 : 9,
    fontSize: 16,
    lineHeight: 21,
  },
  sendBtn: {
    width: 42,
    height: 42,
    borderRadius: 21,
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
  callAvatarWrap: {
    width: 112,
    height: 112,
    borderRadius: 56,
    overflow: "hidden",
    backgroundColor: "rgba(255,255,255,0.14)",
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  callAvatarImg: {
    width: 112,
    height: 112,
  },
  callAvatarFallback: {
    color: "#ffffff",
    fontSize: 36,
    fontWeight: "700",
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
