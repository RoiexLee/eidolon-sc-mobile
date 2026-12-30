import { copy } from "@/i18n";
import {
  getAccount,
  getProfile,
  listCharacters,
  type Character,
  type SavedProfile,
} from "@/lib/api";
import { loadAppearance, withAppearance } from "@/lib/appearance";
import { matchesSearch } from "@/lib/characterSearch";
import {
  chosenFirst,
  drawDots,
  drawGifts,
  drawNote,
  emptyNote,
  getGiftCatalog,
  getGiftState,
  GIFT_FILTERS,
  giveGift,
  givenNote,
  nextDrawText,
  resetNote,
  shownGifts,
  spendResetCard,
  type Drawn,
  type GiftCharacter,
  type GiftFilter,
  type GiftInfo,
  type GiftState,
  type Held,
} from "@/lib/gifts";
import { keepRewardsSeenUpTo } from "@/lib/rewards";
import { detectTimezone, producerTimezone } from "@/lib/timezone";
import { emitAppEvent } from "@mobile/runtime/appEvents";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { LOCAL_USER_ID } from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import {
  Check,
  ChevronLeft,
  Gift,
  Hourglass,
  RotateCcw,
  Search,
  Sparkles,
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
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

function giftImageUrl(id: string): string {
  return `/gifts/${id}.webp`;
}

export default function GiftsScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const params = useLocalSearchParams<{ to?: string | string[] }>();
  const initialTo = typeof params.to === "string" && params.to ? params.to : null;

  const [userId, setUserId] = useState<string>(LOCAL_USER_ID);
  const [state, setState] = useState<GiftState | null>(null);
  const [catalog, setCatalog] = useState<GiftInfo[]>([]);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [profile, setProfile] = useState<SavedProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [preselectedTo, setPreselectedTo] = useState<string | null>(initialTo);
  const [filter, setFilter] = useState<GiftFilter>("all");
  const [drawing, setDrawing] = useState(false);
  const [drawnResult, setDrawnResult] = useState<Drawn[] | null>(null);

  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetting, setResetting] = useState(false);

  const [givingGift, setGivingGift] = useState<Held | null>(null);
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const [recipientQuery, setRecipientQuery] = useState("");
  const [giving, setGiving] = useState(false);

  const [givenToast, setGivenToast] = useState<{
    characterId: string;
    message: string;
  } | null>(null);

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
      const [accRes, stateRes, catalogRes, charsRes, profRes] = await Promise.allSettled([
        getAccount(),
        getGiftState(),
        getGiftCatalog(),
        listCharacters(),
        getProfile(),
      ]);

      const uid = accRes.status === "fulfilled" ? accRes.value.id : LOCAL_USER_ID;
      setUserId(uid);

      if (profRes.status === "fulfilled") setProfile(profRes.value);
      if (catalogRes.status === "fulfilled") setCatalog(catalogRes.value);
      if (charsRes.status === "fulfilled") {
        setCharacters(withAppearance(charsRes.value, loadAppearance(uid)));
      }

      if (stateRes.status === "fulfilled") {
        const nextState = stateRes.value;
        setState(nextState);
        if (nextState.open && nextState.rewarded_at) {
          keepRewardsSeenUpTo(uid, nextState.rewarded_at);
          emitAppEvent("rewards");
        }
      } else {
        const reason =
          stateRes.reason instanceof Error ? stateRes.reason.message : "读取礼物状态失败";
        setError(reason);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    setPreselectedTo(initialTo);
  }, [initialTo]);

  useFocusEffect(
    useCallback(() => {
      void loadData(false);
    }, [loadData]),
  );

  const timeZone = useMemo(
    () => producerTimezone(profile?.timezone ?? null, detectTimezone()),
    [profile?.timezone],
  );
  const catalogById = useMemo(() => new Map(catalog.map((g) => [g.id, g])), [catalog]);
  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);
  const giftCharById = useMemo(
    () => new Map((state?.characters ?? []).map((c) => [c.id, c])),
    [state?.characters],
  );

  const preselectedChar = preselectedTo ? (charById.get(preselectedTo) ?? null) : null;

  const heldItems = useMemo(() => {
    if (!state) return [];
    return shownGifts(state.backpack, catalog, filter);
  }, [catalog, filter, state]);

  const orderedRecipients = useMemo(() => {
    const base = chosenFirst(characters, preselectedChar?.id ?? null);
    if (!recipientQuery.trim()) return base;
    return base.filter((c) => matchesSearch(c, recipientQuery));
  }, [characters, preselectedChar?.id, recipientQuery]);

  const openGiveModal = useCallback(
    (held: Held) => {
      setGivingGift(held);
      setRecipientId(preselectedChar?.id ?? null);
      setRecipientQuery("");
    },
    [preselectedChar?.id],
  );

  const handleDraw = useCallback(
    async (all: boolean) => {
      if (drawing || !state || state.draws <= 0) return;
      setDrawing(true);
      try {
        const res = await drawGifts(all);
        if (res.rewarded?.rewarded_at) {
          keepRewardsSeenUpTo(userId, res.rewarded.rewarded_at);
        }
        await loadData(false);
        setDrawnResult(res.drawn);
        emitAppEvent("rewards");
        if (res.rewarded) emitAppEvent("achievements");
      } catch (e) {
        Alert.alert("抽奖失败", e instanceof Error ? e.message : "请稍后再试");
      } finally {
        setDrawing(false);
      }
    },
    [drawing, loadData, state, userId],
  );

  const handleUseResetCard = useCallback(async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await spendResetCard();
      setResetModalOpen(false);
      await loadData(false);
      emitAppEvent("rewards");
      Alert.alert("已使用重置卡", "所有低于信任的角色已经回到信任，冷却中的角色现在可以说话了。");
    } catch (e) {
      Alert.alert("使用失败", e instanceof Error ? e.message : "请稍后再试");
    } finally {
      setResetting(false);
    }
  }, [loadData, resetting]);

  const handleConfirmGive = useCallback(async () => {
    if (!givingGift || !recipientId || giving) return;
    const her = charById.get(recipientId);
    if (!her) return;
    setGiving(true);
    try {
      const given = await giveGift(recipientId, givingGift.gift.id);
      if (given.rewarded?.rewarded_at) {
        keepRewardsSeenUpTo(userId, given.rewarded.rewarded_at);
      }
      const message = givenNote(given, her.name, new Date(), timeZone);
      setGivingGift(null);
      setGivenToast({ characterId: recipientId, message });
      await loadData(false);
      emitAppEvent("rewards");
      emitAppEvent("achievements");
      emitAppEvent("conversations");
    } catch (e) {
      Alert.alert("送礼失败", e instanceof Error ? e.message : "请稍后再试");
    } finally {
      setGiving(false);
    }
  }, [charById, giving, givingGift, loadData, recipientId, timeZone, userId]);

  const now = new Date();
  const nextText =
    state?.next_draw_at ? nextDrawText(state.next_draw_at, now, timeZone) : "明天 00:00";
  const dots = state ? drawDots(state.draws, state.max_draws) : null;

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
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.play.cards.gifts.name}</Text>
        <View style={styles.headerSpacer} />
      </View>

      {preselectedChar ? (
        <View
          style={[
            styles.preselectBar,
            { backgroundColor: muted, borderBottomColor: border },
          ]}
        >
          <Text style={[styles.preselectText, { color: fg }]} numberOfLines={1}>
            {copy.gifts.pickFor(preselectedChar.name)}
          </Text>
          <Pressable
            onPress={() => setPreselectedTo(null)}
            accessibilityRole="button"
            accessibilityLabel={copy.gifts.cancelPick(preselectedChar.name)}
            style={styles.preselectClose}
          >
            <X size={16} color={mutedFg} />
          </Pressable>
        </View>
      ) : null}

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
      ) : !state || !state.open ? (
        <View style={styles.center}>
          <Gift size={32} color={mutedFg} />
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
          {/* 1. Draw station */}
          <View style={[styles.stationCard, { backgroundColor: muted }]}>
            <View style={styles.stationTop}>
              <Text style={[styles.sectionHeading, { color: fg }]}>{copy.gifts.draw.title}</Text>
              <Text style={[styles.drawsLeft, { color: fg }]}>
                {copy.gifts.draw.left(state.draws)}
              </Text>
            </View>

            {dots ? (
              <View
                style={styles.dotsRow}
                accessibilityLabel={dots.label}
              >
                {Array.from({ length: state.max_draws }, (_, idx) => {
                  const lit = idx < dots.lit;
                  return (
                    <View
                      key={idx}
                      style={[
                        styles.drawDot,
                        lit
                          ? { backgroundColor: fg, borderColor: fg }
                          : { backgroundColor: "transparent", borderColor: mutedFg },
                      ]}
                    />
                  );
                })}
                {dots.more ? (
                  <Text style={[styles.dotsMore, { color: fg }]}>{dots.more}</Text>
                ) : null}
              </View>
            ) : null}

            <Text style={[styles.stationNote, { color: mutedFg }]}>
              {drawNote(state.draws, state.max_draws, nextText)}
            </Text>

            <View style={styles.stationBtns}>
              <Pressable
                disabled={drawing || state.draws <= 0}
                onPress={() => void handleDraw(false)}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  styles.flexBtn,
                  {
                    backgroundColor: fg,
                    opacity: drawing || state.draws <= 0 ? 0.35 : pressed ? 0.85 : 1,
                  },
                ]}
              >
                {drawing ? (
                  <ActivityIndicator size="small" color={bg} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: bg }]}>
                    {copy.gifts.draw.once}
                  </Text>
                )}
              </Pressable>

              {state.draws > 1 ? (
                <Pressable
                  disabled={drawing}
                  onPress={() => void handleDraw(true)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flexBtn,
                    {
                      borderColor: border,
                      backgroundColor: pressed ? bg : "transparent",
                      opacity: drawing ? 0.45 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: fg }]}>
                    {copy.gifts.draw.all}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>

          {/* 2. Reset cards bar */}
          {state.reset_cards > 0 ? (
            <View
              style={[
                styles.resetBar,
                { borderColor: border, backgroundColor: bg },
              ]}
            >
              <View style={[styles.resetIcon, { backgroundColor: muted }]}>
                <RotateCcw size={18} color={fg} />
              </View>
              <View style={styles.resetBody}>
                <Text style={[styles.resetTitle, { color: fg }]}>
                  {copy.gifts.resetCards.title} {copy.gifts.resetCards.count(state.reset_cards)}
                </Text>
                <Text style={[styles.resetNote, { color: mutedFg }]}>
                  {resetNote(state.resettable.length)}
                </Text>
              </View>
              <Pressable
                disabled={state.resettable.length === 0}
                onPress={() => setResetModalOpen(true)}
                style={({ pressed }) => [
                  styles.smallOutlineBtn,
                  {
                    borderColor: border,
                    backgroundColor: pressed ? muted : bg,
                    opacity: state.resettable.length === 0 ? 0.4 : 1,
                  },
                ]}
              >
                <Text style={[styles.smallOutlineBtnText, { color: fg }]}>
                  {copy.gifts.resetCards.use}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {/* 3. Backpack */}
          <View style={styles.backpackSection}>
            <Text style={[styles.sectionHeading, { color: fg }]}>{copy.gifts.mine}</Text>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
            >
              {GIFT_FILTERS.map((key) => {
                const selected = filter === key;
                return (
                  <Pressable
                    key={key}
                    onPress={() => setFilter(key)}
                    style={[
                      styles.filterChip,
                      {
                        backgroundColor: selected ? fg : muted,
                        borderColor: selected ? fg : border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        { color: selected ? bg : fg },
                      ]}
                    >
                      {copy.gifts.filters[key]}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>

            {state.backpack.length === 0 ? (
              <View style={styles.emptyBlock}>
                <Text style={[styles.emptyTitle, { color: fg }]}>{copy.gifts.empty.title}</Text>
                <Text style={[styles.emptySub, { color: mutedFg }]}>
                  {emptyNote(state.draws, nextText)}
                </Text>
              </View>
            ) : heldItems.length === 0 ? (
              <View style={styles.emptyBlock}>
                <Text style={[styles.emptySub, { color: mutedFg }]}>
                  {copy.gifts.noneOfKind}
                </Text>
              </View>
            ) : (
              <View style={styles.grid}>
                {heldItems.map((held) => {
                  const src = resolveMediaSource(giftImageUrl(held.gift.id));
                  const rarityLabel = copy.gifts.rarity[held.gift.rarity];
                  return (
                    <Pressable
                      key={held.gift.id}
                      onPress={() => openGiveModal(held)}
                      accessibilityRole="button"
                      accessibilityLabel={copy.gifts.held(
                        held.gift.name,
                        held.count,
                        rarityLabel,
                      )}
                      style={({ pressed }) => [
                        styles.giftCard,
                        {
                          borderColor: border,
                          backgroundColor: pressed ? muted : bg,
                        },
                      ]}
                    >
                      <View style={[styles.giftCountBadge, { backgroundColor: muted }]}>
                        <Text style={[styles.giftCountText, { color: fg }]}>
                          {copy.gifts.count(held.count)}
                        </Text>
                      </View>
                      {src ? (
                        <Image
                          source={src}
                          cachePolicy={mediaCachePolicy(src)}
                          contentFit="contain"
                          style={styles.giftImage}
                        />
                      ) : (
                        <View style={styles.giftImageFallback}>
                          <Gift size={28} color={mutedFg} />
                        </View>
                      )}
                      <Text style={[styles.giftName, { color: fg }]} numberOfLines={1}>
                        {held.gift.name}
                      </Text>
                      <Text style={[styles.giftRarity, { color: mutedFg }]}>
                        {rarityLabel}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}
          </View>
        </ScrollView>
      )}

      {/* Given Toast Bar */}
      {givenToast ? (
        <SafeAreaView
          edges={["bottom"]}
          style={[
            styles.toastBar,
            { backgroundColor: bg, borderTopColor: border },
          ]}
        >
          <View style={styles.toastInner}>
            <Text style={[styles.toastText, { color: fg }]} numberOfLines={2}>
              {givenToast.message}
            </Text>
            <Pressable
              onPress={() => {
                const targetId = givenToast.characterId;
                setGivenToast(null);
                router.push(`/conversation/${encodeURIComponent(targetId)}`);
              }}
              style={({ pressed }) => [
                styles.toastAction,
                { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={[styles.toastActionText, { color: bg }]}>
                {copy.gifts.given.toConversation}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setGivenToast(null)}
              accessibilityRole="button"
              accessibilityLabel={copy.common.close}
              style={styles.toastClose}
            >
              <X size={16} color={mutedFg} />
            </Pressable>
          </View>
        </SafeAreaView>
      ) : null}

      {/* Draw Reveal Modal */}
      <Modal
        visible={drawnResult !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setDrawnResult(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: bg, borderColor: border }]}>
            <Text style={[styles.modalTitle, { color: fg }]}>
              {drawnResult && drawnResult.length > 1
                ? copy.gifts.drawing.all(drawnResult.length)
                : copy.gifts.drawing.one}
            </Text>

            <ScrollView style={styles.revealList} contentContainerStyle={styles.revealListContent}>
              {(drawnResult ?? []).map((item, idx) => {
                if (item.kind === "reset_card") {
                  return (
                    <View
                      key={`reset-${idx}`}
                      style={[styles.revealRow, { backgroundColor: muted }]}
                    >
                      <View style={[styles.revealImgBox, { backgroundColor: bg }]}>
                        <Sparkles size={26} color={fg} />
                      </View>
                      <View style={styles.revealBody}>
                        <Text style={[styles.revealName, { color: fg }]}>
                          {copy.gifts.drawing.resetCard.name}
                        </Text>
                        <Text style={[styles.revealRarity, { color: mutedFg }]}>
                          {copy.gifts.drawing.resetCard.rarity}
                        </Text>
                        <Text style={[styles.revealNote, { color: mutedFg }]}>
                          {copy.gifts.drawing.resetCard.note}
                        </Text>
                      </View>
                    </View>
                  );
                }
                const info = catalogById.get(item.gift_id);
                const src = resolveMediaSource(giftImageUrl(item.gift_id));
                return (
                  <View
                    key={`${item.gift_id}-${idx}`}
                    style={[styles.revealRow, { backgroundColor: muted }]}
                  >
                    <View style={[styles.revealImgBox, { backgroundColor: bg }]}>
                      {src ? (
                        <Image
                          source={src}
                          cachePolicy={mediaCachePolicy(src)}
                          contentFit="contain"
                          style={styles.revealImg}
                        />
                      ) : (
                        <Gift size={26} color={mutedFg} />
                      )}
                    </View>
                    <View style={styles.revealBody}>
                      <Text style={[styles.revealName, { color: fg }]}>
                        {info?.name ?? item.gift_id}
                      </Text>
                      {info ? (
                        <Text style={[styles.revealRarity, { color: mutedFg }]}>
                          {copy.gifts.rarity[info.rarity]}
                        </Text>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </ScrollView>

            <View style={styles.modalActions}>
              {drawnResult?.length === 1 && drawnResult[0].kind === "gift" ? (
                <Pressable
                  onPress={() => {
                    const gid = drawnResult[0].kind === "gift" ? drawnResult[0].gift_id : null;
                    setDrawnResult(null);
                    if (!gid || !state) return;
                    const gift = catalogById.get(gid);
                    const owned = state.backpack.find((b) => b.gift_id === gid);
                    if (gift && owned) {
                      openGiveModal({ gift, count: owned.count });
                    }
                  }}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flexBtn,
                    { borderColor: border, backgroundColor: pressed ? muted : bg },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: fg }]}>
                    {copy.gifts.drawing.give}
                  </Text>
                </Pressable>
              ) : null}

              {state && state.draws > 0 ? (
                <Pressable
                  disabled={drawing}
                  onPress={() => void handleDraw(false)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flexBtn,
                    { borderColor: border, backgroundColor: pressed ? muted : bg },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: fg }]}>
                    {copy.gifts.drawing.again(state.draws)}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                onPress={() => setDrawnResult(null)}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  styles.flexBtn,
                  { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: bg }]}>
                  {copy.gifts.drawing.keep}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Reset Card Confirm Modal */}
      <Modal
        visible={resetModalOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setResetModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <View style={[styles.modalCard, { backgroundColor: bg, borderColor: border }]}>
            <Text style={[styles.modalTitle, { color: fg }]}>
              {copy.gifts.resetCards.confirm.title}
            </Text>
            <Text style={[styles.modalSub, { color: mutedFg }]}>
              {copy.gifts.resetCards.confirm.description}
            </Text>
            <ScrollView style={styles.resetList}>
              {(state?.resettable ?? []).map((item) => {
                const c = charById.get(item.id);
                const src = resolveMediaSource(c?.avatar_url);
                return (
                  <View
                    key={item.id}
                    style={[styles.resetCharRow, { borderBottomColor: border }]}
                  >
                    {src ? (
                      <Image
                        source={src}
                        cachePolicy={mediaCachePolicy(src)}
                        contentFit="cover"
                        style={[styles.smallAvatar, { backgroundColor: muted }]}
                      />
                    ) : (
                      <View style={[styles.smallAvatar, { backgroundColor: muted }]} />
                    )}
                    <Text style={[styles.resetCharName, { color: fg }]}>
                      {c?.name ?? item.id}
                    </Text>
                    <Text style={[styles.resetCharTier, { color: mutedFg }]}>
                      {copy.conversation.affinity.tiers[item.tier]}
                      {item.cooling ? ` · ${copy.gifts.give.cooling}` : ""}
                    </Text>
                  </View>
                );
              })}
            </ScrollView>
            <View style={styles.modalActions}>
              <Pressable
                disabled={resetting}
                onPress={() => setResetModalOpen(false)}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  styles.flexBtn,
                  { borderColor: border, backgroundColor: pressed ? muted : bg },
                ]}
              >
                <Text style={[styles.outlineBtnText, { color: fg }]}>{copy.common.cancel}</Text>
              </Pressable>
              <Pressable
                disabled={resetting}
                onPress={() => void handleUseResetCard()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  styles.flexBtn,
                  { backgroundColor: fg, opacity: resetting ? 0.5 : pressed ? 0.85 : 1 },
                ]}
              >
                {resetting ? (
                  <ActivityIndicator size="small" color={bg} />
                ) : (
                  <Text style={[styles.primaryBtnText, { color: bg }]}>
                    {copy.gifts.resetCards.use}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Give Gift Modal */}
      <Modal
        visible={givingGift !== null}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setGivingGift(null)}
      >
        <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
          <View style={[styles.header, { borderBottomColor: border }]}>
            <Text style={[styles.headerTitle, { color: fg }]}>{copy.gifts.give.to}</Text>
            <Pressable
              onPress={() => setGivingGift(null)}
              accessibilityRole="button"
              accessibilityLabel={copy.common.close}
              style={styles.backBtn}
            >
              <X size={20} color={fg} />
            </Pressable>
          </View>

          {givingGift ? (
            <View style={[styles.givingSummary, { borderBottomColor: border }]}>
              {resolveMediaSource(giftImageUrl(givingGift.gift.id)) ? (
                <Image
                  source={resolveMediaSource(giftImageUrl(givingGift.gift.id))}
                  contentFit="contain"
                  style={styles.givingThumb}
                />
              ) : (
                <Gift size={28} color={mutedFg} />
              )}
              <View style={styles.givingMeta}>
                <Text style={[styles.revealName, { color: fg }]}>{givingGift.gift.name}</Text>
                <Text style={[styles.revealRarity, { color: mutedFg }]}>
                  {copy.gifts.give.left(givingGift.count)} ·{" "}
                  {copy.gifts.rarity[givingGift.gift.rarity]}
                </Text>
              </View>
            </View>
          ) : null}

          <View style={[styles.searchBoxWrap, { borderBottomColor: border }]}>
            <View style={[styles.searchBox, { backgroundColor: muted }]}>
              <Search size={16} color={mutedFg} />
              <TextInput
                value={recipientQuery}
                onChangeText={setRecipientQuery}
                placeholder={copy.conversationList.search}
                placeholderTextColor={mutedFg}
                style={[styles.searchInput, { color: fg }]}
              />
              {recipientQuery ? (
                <Pressable onPress={() => setRecipientQuery("")} hitSlop={8}>
                  <X size={16} color={mutedFg} />
                </Pressable>
              ) : null}
            </View>
          </View>

          <ScrollView style={styles.scroll} keyboardShouldPersistTaps="handled">
            {orderedRecipients.map((character) => {
              const gc: GiftCharacter | undefined = giftCharById.get(character.id);
              const selected = recipientId === character.id;
              const src = resolveMediaSource(character.avatar_url);
              return (
                <Pressable
                  key={character.id}
                  onPress={() => setRecipientId(character.id)}
                  style={({ pressed }) => [
                    styles.recipientRow,
                    {
                      backgroundColor: selected ? muted : pressed ? muted : bg,
                      borderBottomColor: border,
                    },
                  ]}
                >
                  {src ? (
                    <Image
                      source={src}
                      cachePolicy={mediaCachePolicy(src)}
                      contentFit="cover"
                      style={[styles.recipientAvatar, { backgroundColor: muted }]}
                    />
                  ) : (
                    <View
                      style={[
                        styles.recipientAvatar,
                        styles.avatarFallback,
                        { backgroundColor: muted },
                      ]}
                    >
                      <Text style={{ color: fg, fontWeight: "600" }}>
                        {character.name.slice(0, 1)}
                      </Text>
                    </View>
                  )}

                  <View style={styles.recipientBody}>
                    <Text style={[styles.recipientName, { color: fg }]} numberOfLines={1}>
                      {character.name}
                    </Text>
                    {gc ? (
                      <View style={styles.recipientMetaRow}>
                        <Text style={[styles.recipientMeta, { color: mutedFg }]}>
                          {copy.conversation.affinity.tiers[gc.tier]}
                        </Text>
                        {gc.cooling ? (
                          <View style={styles.coolingBadge}>
                            <Hourglass size={11} color={mutedFg} />
                            <Text style={[styles.recipientMeta, { color: mutedFg }]}>
                              {copy.gifts.give.cooling}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>

                  {selected ? <Check size={18} color={fg} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>

          <SafeAreaView
            edges={["bottom"]}
            style={[styles.modalFooter, { borderTopColor: border, backgroundColor: bg }]}
          >
            <Pressable
              disabled={!recipientId || giving}
              onPress={() => void handleConfirmGive()}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: fg,
                  opacity: !recipientId || giving ? 0.35 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {giving ? (
                <ActivityIndicator size="small" color={bg} />
              ) : (
                <Text style={[styles.primaryBtnText, { color: bg }]}>
                  {recipientId
                    ? copy.gifts.give.send(charById.get(recipientId)?.name ?? recipientId)
                    : copy.gifts.give.choose}
                </Text>
              )}
            </Pressable>
          </SafeAreaView>
        </SafeAreaView>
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
    paddingHorizontal: 8,
  },
  headerSpacer: {
    width: 44,
  },
  preselectBar: {
    minHeight: 44,
    paddingLeft: 16,
    paddingRight: 6,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  preselectText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "500",
  },
  preselectClose: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 10,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 16,
    paddingBottom: 40,
    gap: 18,
  },
  stationCard: {
    borderRadius: 16,
    padding: 16,
    gap: 12,
  },
  stationTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sectionHeading: {
    fontSize: 17,
    fontWeight: "600",
  },
  drawsLeft: {
    fontSize: 14,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  dotsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  drawDot: {
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 1.5,
  },
  dotsMore: {
    fontSize: 13,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  stationNote: {
    fontSize: 12,
    lineHeight: 17,
  },
  stationBtns: {
    flexDirection: "row",
    gap: 10,
    marginTop: 2,
  },
  flexBtn: {
    flex: 1,
  },
  primaryBtn: {
    minHeight: 46,
    borderRadius: 10,
    paddingHorizontal: 16,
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
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  resetBar: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  resetIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: "center",
    justifyContent: "center",
  },
  resetBody: {
    flex: 1,
    gap: 2,
  },
  resetTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  resetNote: {
    fontSize: 12,
    lineHeight: 16,
  },
  smallOutlineBtn: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  smallOutlineBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  backpackSection: {
    gap: 12,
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
  emptyBlock: {
    paddingVertical: 40,
    alignItems: "center",
    gap: 6,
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
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 10,
  },
  giftCard: {
    width: "48%",
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    alignItems: "center",
    gap: 6,
    position: "relative",
  },
  giftCountBadge: {
    position: "absolute",
    top: 8,
    right: 8,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
  },
  giftCountText: {
    fontSize: 11,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  giftImage: {
    width: 72,
    height: 72,
    marginTop: 4,
  },
  giftImageFallback: {
    width: 72,
    height: 72,
    alignItems: "center",
    justifyContent: "center",
  },
  giftName: {
    fontSize: 14,
    fontWeight: "600",
    textAlign: "center",
  },
  giftRarity: {
    fontSize: 11,
  },
  toastBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  toastInner: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 10,
  },
  toastText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  toastAction: {
    minHeight: 44,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  toastActionText: {
    fontSize: 13,
    fontWeight: "600",
  },
  toastClose: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
    maxHeight: "80%",
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  modalSub: {
    fontSize: 13,
    lineHeight: 19,
  },
  revealList: {
    maxHeight: 340,
  },
  revealListContent: {
    gap: 10,
  },
  revealRow: {
    borderRadius: 12,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  revealImgBox: {
    width: 56,
    height: 56,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  revealImg: {
    width: 48,
    height: 48,
  },
  revealBody: {
    flex: 1,
    gap: 2,
  },
  revealName: {
    fontSize: 15,
    fontWeight: "600",
  },
  revealRarity: {
    fontSize: 12,
  },
  revealNote: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 2,
  },
  modalActions: {
    flexDirection: "row",
    gap: 8,
  },
  resetList: {
    maxHeight: 240,
  },
  resetCharRow: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  smallAvatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
  },
  resetCharName: {
    flex: 1,
    fontSize: 14,
    fontWeight: "500",
  },
  resetCharTier: {
    fontSize: 12,
  },
  givingSummary: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  givingThumb: {
    width: 48,
    height: 48,
  },
  givingMeta: {
    flex: 1,
    gap: 2,
  },
  searchBoxWrap: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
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
  recipientRow: {
    minHeight: 60,
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  recipientAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
  },
  avatarFallback: {
    alignItems: "center",
    justifyContent: "center",
  },
  recipientBody: {
    flex: 1,
    gap: 2,
  },
  recipientName: {
    fontSize: 15,
    fontWeight: "600",
  },
  recipientMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  recipientMeta: {
    fontSize: 12,
  },
  coolingBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  modalFooter: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
