import { copy } from "@/i18n";
import {
  api,
  checkDataPackageExport,
  checkOwnImage,
  checkOwnLLM,
  checkOwnMemoryLLM,
  checkOwnSpeechKey,
  clearMemories,
  deleteAccount,
  deleteMemory,
  getAccount,
  getProfile,
  getStats,
  listCharacters,
  listMemories,
  listOwnLLMModels,
  logout,
  logoutEverywhere,
  saveProfile,
  searchCities,
  switchCycles,
  switchMoments,
  switchReachOuts,
  unlinkSignInMethod,
  type Account,
  type Birthday,
  type Character,
  type City,
  type Gender,
  type Memory,
  type SavedProfile,
} from "@/lib/api";
import { loadAppearance, keepAppearance, withAppearance } from "@/lib/appearance";
import {
  loadCallPreferences,
  QUALITY_LABELS,
  saveCallPreferences,
  type CallPreferences,
  type Quality,
} from "@/lib/callPreferences";
import { imageColorScale } from "@/lib/imageColor";
import {
  DEFAULT_FISH_AUDIO_MODEL,
  DEFAULT_IMAGE_BASE_URL,
  FISH_AUDIO_MODELS,
  forgetOwnKey,
  forgetOwnKeys,
  IMAGE_FORMATS,
  IMAGE_MODELS,
  keepOwnKey,
  last4,
  LLM_PROTOCOLS,
  localOwnKeys,
  STT_PROVIDERS,
  type BailianRegion,
  type FishAudioModel,
  type ImageFormat,
  type LLMProtocol,
  type LocalOwnKeys,
  type SttProvider,
} from "@/lib/localOwnKeys";
import { SETTINGS_CATEGORIES, type SettingsCategory } from "@/lib/settingsCategory";
import { PROVIDER_LABELS } from "@/lib/signIn";
import {
  affinityGroups,
  callTimeText,
  heatmapMonths,
  heatmapWeeks,
  mostCalled,
  mostTalked,
  portrait,
  STATS_RANGES,
  statsSections,
  tierPreview,
  type HeatCell,
  type Stats,
  type StatsRange,
} from "@/lib/stats";
import { detectTimezone, listTimezones } from "@/lib/timezone";
import {
  clearPrivateMediaCache,
  reloadAppForContextSwitch,
} from "@mobile/adapters/mobileApi";
import { listLlmModels, testLlmConnection } from "@mobile/engine/llm/client";
import {
  findProviderPreset,
  LLM_PROVIDER_PRESETS,
  normalizeLlmBaseUrl,
} from "@mobile/engine/llm/presets";
import type {
  LlmEndpointConfig,
  LlmProtocol,
  LocalLlmSettings,
  ReasoningEffort,
} from "@mobile/engine/llm/types";
import { mobileMessages } from "@mobile/i18n/override";
import { emitAppEvent } from "@mobile/runtime/appEvents";
import {
  bumpRuntimeEpoch,
  switchAppModeWithReset,
} from "@mobile/runtime/engineContainer";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import {
  clearLocalLlmSettings,
  getActiveServerOrigin,
  getAppMode,
  getBootState,
  getLocalLlmSettings,
  LOCAL_USER_ID,
  saveLocalLlmSettings,
  setActiveBearerToken,
  setActiveServerOrigin,
} from "@mobile/runtime/storage";
import Constants from "expo-constants";
import { Image } from "expo-image";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  Eye,
  EyeOff,
  FolderSync,
  LogOut,
  MapPin,
  Package,
  RefreshCw,
  Search,
  Server,
  Smartphone,
  Trash2,
  User,
  X,
} from "lucide-react-native";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type Palette = {
  bg: string;
  fg: string;
  muted: string;
  mutedFg: string;
  border: string;
  danger: string;
  success: string;
  mode: "light" | "dark";
};

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const GITHUB_REPO_URL = "https://github.com/Eidolon-SC/Eidolon-SC";

const REASONING_OPTIONS: Array<{
  value: ReasoningEffort | null;
  label: string;
  openaiOnly?: boolean;
}> = [
  { value: null, label: "不设置" },
  { value: "none", label: "关闭" },
  { value: "minimal", label: "极低", openaiOnly: true },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
];

const HEAT_OPACITIES = [0.08, 0.25, 0.45, 0.7, 1] as const;

const DATA_PACKAGE_ITEMS = [
  { key: "conversations", label: copy.settings.dataPackage.categories.conversations, desc: "所有角色的历史与当前文字对话记录" },
  { key: "photos", label: copy.settings.dataPackage.categories.photos, desc: "对话中角色发送的照片（附属于对话）" },
  { key: "memories", label: copy.settings.dataPackage.categories.memories, desc: "角色记下的全部共享记忆" },
  { key: "profile", label: copy.settings.dataPackage.categories.profile, desc: "制作人称呼、性别、时区、生日与城市" },
  { key: "cycles", label: copy.settings.dataPackage.categories.cycles, desc: "在周期页手动记录的经期日期" },
  { key: "letters", label: copy.settings.dataPackage.categories.letters, desc: "角色在特别日子写下的信件正文" },
] as const;

function safeScale(hex: string) {
  try {
    return imageColorScale(hex);
  } catch {
    return imageColorScale("#1c2a4a");
  }
}

function isValidCategory(value: unknown): value is SettingsCategory {
  return (
    typeof value === "string" &&
    (SETTINGS_CATEGORIES as readonly string[]).includes(value)
  );
}

function formatCityLabel(city: City): string {
  const parts = [city.name, city.adm1, city.country].filter(
    (part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx,
  );
  return parts.join(" · ") || city.name;
}

function formatMemoryDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return copy.memories.date(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

// ============================================================================
// 1. Profile Section
// ============================================================================
function ProfileSection({ palette }: { palette: Palette }) {
  const detectedTz = useMemo(() => detectTimezone(), []);
  const allZones = useMemo(() => listTimezones(), []);

  const [loading, setLoading] = useState(true);
  const [formOfAddress, setFormOfAddress] = useState("");
  const [gender, setGender] = useState<Gender | null>(null);
  const [timezone, setTimezone] = useState<string>("");
  const [birthMonth, setBirthMonth] = useState("");
  const [birthDay, setBirthDay] = useState("");
  const [city, setCity] = useState<City | null>(null);
  const [findsCities, setFindsCities] = useState(true);

  const [tzModalOpen, setTzModalOpen] = useState(false);
  const [tzQuery, setTzQuery] = useState("");

  const [cityQuery, setCityQuery] = useState("");
  const [cityResults, setCityResults] = useState<City[]>([]);
  const [citySearching, setCitySearching] = useState(false);
  const [cityNotice, setCityNotice] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const p: SavedProfile = await getProfile();
      setFormOfAddress(p.form_of_address ?? "");
      setGender(p.gender ?? null);
      setTimezone(p.timezone ?? "");
      setBirthMonth(p.birthday ? String(p.birthday.month) : "");
      setBirthDay(p.birthday ? String(p.birthday.day) : "");
      setCity(p.city ?? null);
      setFindsCities(p.finds_cities ?? true);
    } catch (e) {
      setFeedback({
        kind: "err",
        text: e instanceof Error ? e.message : "读取制作人档案失败",
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const filteredZones = useMemo(() => {
    const q = tzQuery.trim().toLowerCase();
    const list = q ? allZones.filter((z) => z.toLowerCase().includes(q)) : allZones;
    return list.slice(0, 80);
  }, [allZones, tzQuery]);

  const handleSearchCity = useCallback(async () => {
    const q = cityQuery.trim();
    if (!q || citySearching) return;
    setCitySearching(true);
    setCityNotice(null);
    try {
      const list = await searchCities(q);
      setCityResults(list);
      if (list.length === 0) {
        setCityNotice("未找到匹配城市，可直接点击下方按钮手动使用输入名称。");
      }
    } catch (e) {
      setCityResults([]);
      setCityNotice(
        e instanceof Error
          ? `城市搜索暂不可用（${e.message}），可直接手动使用输入名称。`
          : "城市搜索暂不可用，可直接手动使用输入名称。",
      );
    } finally {
      setCitySearching(false);
    }
  }, [cityQuery, citySearching]);

  const handleManualCity = useCallback(() => {
    const q = cityQuery.trim();
    if (!q) return;
    setCity({
      name: q,
      adm2: q,
      adm1: "",
      country: "",
      latitude: 0,
      longitude: 0,
    });
    setCityResults([]);
    setCityNotice(null);
    setFeedback(null);
  }, [cityQuery]);

  const handleSave = useCallback(async () => {
    if (saving) return;
    setFeedback(null);

    let birthday: Birthday | null = null;
    const mStr = birthMonth.trim();
    const dStr = birthDay.trim();
    if (mStr || dStr) {
      const m = Number(mStr);
      const d = Number(dStr);
      if (
        !Number.isInteger(m) ||
        !Number.isInteger(d) ||
        m < 1 ||
        m > 12 ||
        d < 1 ||
        d > DAYS_IN_MONTH[m - 1]
      ) {
        setFeedback({ kind: "err", text: "请填写有效的生日月份与日期（或同时留空）。" });
        return;
      }
      birthday = { month: m, day: d };
    }

    setSaving(true);
    try {
      await saveProfile({
        form_of_address: formOfAddress.trim() || null,
        gender,
        timezone: timezone.trim() || null,
        birthday,
        city,
      });
      emitAppEvent("profile");
      setFeedback({ kind: "ok", text: "制作人档案已保存。" });
    } catch (e) {
      setFeedback({
        kind: "err",
        text: e instanceof Error ? e.message : "保存档案失败，请重试",
      });
    } finally {
      setSaving(false);
    }
  }, [birthDay, birthMonth, city, formOfAddress, gender, saving, timezone]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="small" color={palette.fg} />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>
            {copy.settings.profile.formOfAddress}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.settings.profile.formOfAddressHint}
          </Text>
          <TextInput
            value={formOfAddress}
            onChangeText={(t) => {
              setFormOfAddress(t);
              setFeedback(null);
            }}
            maxLength={40}
            placeholder={copy.settings.profile.formOfAddressPlaceholder}
            placeholderTextColor={palette.mutedFg}
            editable={!saving}
            style={[
              styles.input,
              { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
            ]}
          />
        </View>

        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>
            {copy.settings.profile.gender}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.settings.profile.genderHint}
          </Text>
          <View style={styles.chipRow}>
            {(
              [
                { value: null, label: "不指定" },
                { value: "male", label: "男" },
                { value: "female", label: "女" },
              ] as const
            ).map((opt) => {
              const selected = gender === opt.value;
              return (
                <Pressable
                  key={opt.value ?? "unset"}
                  disabled={saving}
                  onPress={() => {
                    setGender(opt.value);
                    setFeedback(null);
                  }}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? palette.fg : palette.muted,
                      borderColor: selected ? palette.fg : palette.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.chipText,
                      { color: selected ? palette.bg : palette.fg },
                    ]}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>
            {copy.settings.profile.timezone}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.settings.profile.timezoneHint}
          </Text>
          <Pressable
            disabled={saving}
            onPress={() => {
              setTzQuery("");
              setTzModalOpen(true);
            }}
            style={({ pressed }) => [
              styles.selectBox,
              {
                backgroundColor: pressed ? palette.muted : palette.bg,
                borderColor: palette.border,
              },
            ]}
          >
            <Text style={[styles.selectBoxText, { color: palette.fg }]} numberOfLines={1}>
              {timezone || copy.settings.profile.timezoneAuto(detectedTz)}
            </Text>
            <ChevronRight size={16} color={palette.mutedFg} />
          </Pressable>
        </View>

        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>
            {copy.settings.profile.birthday}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.settings.profile.birthdayHint}
          </Text>
          <View style={styles.birthdayRow}>
            <TextInput
              value={birthMonth}
              onChangeText={(t) => {
                setBirthMonth(t.replace(/[^0-9]/g, "").slice(0, 2));
                setFeedback(null);
              }}
              placeholder="月 (1-12)"
              placeholderTextColor={palette.mutedFg}
              keyboardType="number-pad"
              editable={!saving}
              style={[
                styles.input,
                styles.flex,
                { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
              ]}
            />
            <Text style={[styles.fieldLabel, { color: palette.mutedFg }]}>月</Text>
            <TextInput
              value={birthDay}
              onChangeText={(t) => {
                setBirthDay(t.replace(/[^0-9]/g, "").slice(0, 2));
                setFeedback(null);
              }}
              placeholder="日 (1-31)"
              placeholderTextColor={palette.mutedFg}
              keyboardType="number-pad"
              editable={!saving}
              style={[
                styles.input,
                styles.flex,
                { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
              ]}
            />
            <Text style={[styles.fieldLabel, { color: palette.mutedFg }]}>日</Text>
          </View>
        </View>

        {findsCities ? (
          <View style={styles.fieldBlock}>
            <Text style={[styles.fieldLabel, { color: palette.fg }]}>
              {copy.settings.profile.city}
            </Text>

            {city ? (
              <View
                style={[
                  styles.cityPill,
                  { backgroundColor: palette.muted, borderColor: palette.border },
                ]}
              >
                <MapPin size={16} color={palette.mutedFg} />
                <Text style={[styles.cityPillText, { color: palette.fg }]} numberOfLines={1}>
                  {formatCityLabel(city)}
                </Text>
                <Pressable
                  disabled={saving}
                  onPress={() => {
                    setCity(null);
                    setFeedback(null);
                  }}
                  style={styles.cityClearBtn}
                >
                  <X size={15} color={palette.mutedFg} />
                  <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                    {copy.settings.profile.cityClear}
                  </Text>
                </Pressable>
              </View>
            ) : null}

            <View style={styles.inlineRow}>
              <TextInput
                value={cityQuery}
                onChangeText={(t) => {
                  setCityQuery(t);
                  if (cityNotice) setCityNotice(null);
                }}
                placeholder="输入城市名搜索或手动设定"
                placeholderTextColor={palette.mutedFg}
                returnKeyType="search"
                onSubmitEditing={() => void handleSearchCity()}
                editable={!saving}
                style={[
                  styles.input,
                  styles.flex,
                  { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                ]}
              />
              <Pressable
                disabled={citySearching || !cityQuery.trim() || saving}
                onPress={() => void handleSearchCity()}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  {
                    borderColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                    opacity: citySearching || !cityQuery.trim() ? 0.45 : 1,
                  },
                ]}
              >
                {citySearching ? (
                  <ActivityIndicator size="small" color={palette.fg} />
                ) : (
                  <Search size={16} color={palette.fg} />
                )}
              </Pressable>
            </View>

            {cityQuery.trim() ? (
              <Pressable
                disabled={saving}
                onPress={handleManualCity}
                style={({ pressed }) => [
                  styles.manualBtn,
                  {
                    borderColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <Check size={15} color={palette.fg} />
                <Text style={[styles.chipText, { color: palette.fg }]}>
                  直接使用「{cityQuery.trim()}」
                </Text>
              </Pressable>
            ) : null}

            {cityNotice ? (
              <Text style={[styles.hintText, { color: palette.mutedFg }]}>{cityNotice}</Text>
            ) : null}

            {cityResults.length > 0 ? (
              <View style={[styles.listBox, { borderColor: palette.border }]}>
                {cityResults.slice(0, 8).map((item, idx) => (
                  <Pressable
                    key={`${item.name}-${item.latitude}-${idx}`}
                    onPress={() => {
                      setCity(item);
                      setCityQuery(item.name);
                      setCityResults([]);
                      setCityNotice(null);
                      setFeedback(null);
                    }}
                    style={({ pressed }) => [
                      styles.listRow,
                      idx > 0 && {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: palette.border,
                      },
                      { backgroundColor: pressed ? palette.muted : palette.bg },
                    ]}
                  >
                    <Text style={[styles.rowTitle, { color: palette.fg }]} numberOfLines={1}>
                      {formatCityLabel(item)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {feedback ? (
          <Text
            style={[
              styles.feedbackText,
              { color: feedback.kind === "ok" ? palette.success : palette.danger },
            ]}
          >
            {feedback.text}
          </Text>
        ) : null}

        <Pressable
          disabled={saving}
          onPress={() => void handleSave()}
          style={({ pressed }) => [
            styles.primaryBtn,
            {
              backgroundColor: palette.fg,
              opacity: saving ? 0.5 : pressed ? 0.85 : 1,
            },
          ]}
        >
          {saving ? (
            <ActivityIndicator size="small" color={palette.bg} />
          ) : (
            <Text style={[styles.primaryBtnText, { color: palette.bg }]}>
              {copy.settings.profile.save}
            </Text>
          )}
        </Pressable>
      </ScrollView>

      {/* Timezone picker modal */}
      <Modal
        visible={tzModalOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setTzModalOpen(false)}
      >
        <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]}>
          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <Text style={[styles.headerTitle, { color: palette.fg }]}>
              {copy.settings.profile.timezone}
            </Text>
            <Pressable onPress={() => setTzModalOpen(false)} style={styles.backBtn}>
              <X size={20} color={palette.fg} />
            </Pressable>
          </View>

          <View style={[styles.modalSearchWrap, { borderBottomColor: palette.border }]}>
            <TextInput
              value={tzQuery}
              onChangeText={setTzQuery}
              placeholder={copy.settings.profile.timezoneSearch}
              placeholderTextColor={palette.mutedFg}
              autoCapitalize="none"
              autoCorrect={false}
              style={[
                styles.input,
                { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
              ]}
            />
          </View>

          <ScrollView keyboardShouldPersistTaps="handled">
            <Pressable
              onPress={() => {
                setTimezone("");
                setFeedback(null);
                setTzModalOpen(false);
              }}
              style={({ pressed }) => [
                styles.tzRow,
                {
                  borderBottomColor: palette.border,
                  backgroundColor: !timezone || pressed ? palette.muted : palette.bg,
                },
              ]}
            >
              <Text style={[styles.rowTitle, { color: palette.fg }]}>
                {copy.settings.profile.timezoneAuto(detectedTz)}
              </Text>
              {!timezone ? <Check size={17} color={palette.fg} /> : null}
            </Pressable>

            {filteredZones.map((zone) => {
              const selected = timezone === zone;
              return (
                <Pressable
                  key={zone}
                  onPress={() => {
                    setTimezone(zone);
                    setFeedback(null);
                    setTzModalOpen(false);
                  }}
                  style={({ pressed }) => [
                    styles.tzRow,
                    {
                      borderBottomColor: palette.border,
                      backgroundColor: selected || pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>{zone}</Text>
                  {selected ? <Check size={17} color={palette.fg} /> : null}
                </Pressable>
              );
            })}
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </KeyboardAvoidingView>
  );
}

// ============================================================================
// 2. Memories Section
// ============================================================================
function MemoriesSection({
  palette,
  userId,
  onRegisterHeaderAction,
}: {
  palette: Palette;
  userId: string;
  onRegisterHeaderAction: (action: { label: string; onPress: () => void; danger?: boolean } | null) => void;
}) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [mems, chars] = await Promise.all([listMemories(), listCharacters()]);
      setMemories(mems);
      setCharacters(withAppearance(chars, loadAppearance(userId)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取记忆失败");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const handleClearAll = useCallback(() => {
    Alert.alert(
      copy.memories.clearTitle,
      copy.memories.clearDescription(memories.length),
      [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: copy.memories.clearConfirm,
          style: "destructive",
          onPress: () => {
            void (async () => {
              try {
                await clearMemories();
                setMemories([]);
              } catch (e) {
                Alert.alert("清空失败", e instanceof Error ? e.message : "请稍后再试");
              }
            })();
          },
        },
      ],
    );
  }, [memories.length]);

  useEffect(() => {
    if (memories.length > 0) {
      onRegisterHeaderAction({ label: "清空", onPress: handleClearAll, danger: true });
    } else {
      onRegisterHeaderAction(null);
    }
    return () => onRegisterHeaderAction(null);
  }, [handleClearAll, memories.length, onRegisterHeaderAction]);

  const handleDeleteOne = useCallback((mem: Memory) => {
    Alert.alert(copy.memories.removeTitle, copy.memories.removeDescription(mem.text), [
      { text: copy.common.cancel, style: "cancel" },
      {
        text: copy.memories.remove,
        style: "destructive",
        onPress: () => {
          void (async () => {
            try {
              await deleteMemory(mem.id);
              setMemories((prev) => prev.filter((m) => m.id !== mem.id));
            } catch (e) {
              Alert.alert("删除失败", e instanceof Error ? e.message : "请稍后再试");
            }
          })();
        },
      },
    ]);
  }, []);

  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="small" color={palette.fg} />
      </View>
    );
  }

  if (error) {
    return (
      <View style={styles.center}>
        <Text style={[styles.hintText, { color: palette.danger }]}>{error}</Text>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={[styles.hintText, { color: palette.mutedFg }]}>{copy.memories.intro}</Text>

      {memories.length === 0 ? (
        <View style={styles.emptyBlock}>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.memories.empty}
          </Text>
        </View>
      ) : (
        <View>
          {memories.map((mem, idx) => {
            const c = charById.get(mem.source_character_id);
            const avatarSrc = resolveMediaSource(c?.avatar_url);
            const sourceName = c?.name ?? mem.source_character_name;
            return (
              <View
                key={mem.id}
                style={[
                  styles.memoryRow,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                  mem.superseded && { opacity: 0.5 },
                ]}
              >
                {avatarSrc ? (
                  <Image
                    source={avatarSrc}
                    cachePolicy={mediaCachePolicy(avatarSrc)}
                    contentFit="cover"
                    style={[styles.memAvatar, { backgroundColor: palette.muted }]}
                  />
                ) : (
                  <View style={[styles.memAvatar, { backgroundColor: palette.muted }]} />
                )}

                <View style={styles.memBody}>
                  <Text style={[styles.memText, { color: palette.fg }]}>{mem.text}</Text>
                  <View style={styles.memMetaRow}>
                    <Text style={[styles.memMeta, { color: palette.mutedFg }]}>
                      {sourceName ? copy.memories.toldTo(sourceName) : copy.memories.goneCharacter}
                      {" · "}
                      {formatMemoryDate(mem.created_at)}
                    </Text>
                    {mem.superseded ? (
                      <View style={[styles.tagPill, { backgroundColor: palette.muted }]}>
                        <Text style={[styles.tagPillText, { color: palette.mutedFg }]}>
                          {copy.memories.superseded}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                </View>

                <Pressable
                  onPress={() => handleDeleteOne(mem)}
                  accessibilityRole="button"
                  accessibilityLabel={copy.memories.removeLabel(mem.text)}
                  style={styles.iconActionBtn}
                >
                  <Trash2 size={16} color={palette.mutedFg} />
                </Pressable>
              </View>
            );
          })}
        </View>
      )}
    </ScrollView>
  );
}

// ============================================================================
// 3. Stats Section
// ============================================================================
function StatsSection({ palette, userId }: { palette: Palette; userId: string }) {
  const router = useRouter();
  const [range, setRange] = useState<StatsRange>("all");
  const [stats, setStats] = useState<Stats | null>(null);
  const [characters, setCharacters] = useState<Character[]>([]);
  const [loading, setLoading] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pickedHeat, setPickedHeat] = useState<HeatCell | null>(null);
  const [pickedHour, setPickedHour] = useState<number | null>(null);
  const [expandedTiers, setExpandedTiers] = useState<Record<string, boolean>>({});
  const heatScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  const load = useCallback(
    async (targetRange: StatsRange, isRangeSwitch: boolean) => {
      if (isRangeSwitch) setSwitching(true);
      setError(null);
      try {
        const [st, chars] = await Promise.all([getStats(targetRange), listCharacters()]);
        setStats(st);
        setCharacters(withAppearance(chars, loadAppearance(userId)));
      } catch (e) {
        setError(e instanceof Error ? e.message : "读取统计数据失败");
      } finally {
        setLoading(false);
        setSwitching(false);
      }
    },
    [userId],
  );

  useFocusEffect(
    useCallback(() => {
      void load(range, false);
    }, [load, range]),
  );

  const handleChangeRange = useCallback(
    (next: StatsRange) => {
      if (next === range) return;
      setRange(next);
      setPickedHour(null);
      void load(next, true);
    },
    [load, range],
  );

  const charById = useMemo(() => new Map(characters.map((c) => [c.id, c])), [characters]);

  if (loading && !stats) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="small" color={palette.fg} />
      </View>
    );
  }

  if (!stats) {
    return (
      <View style={styles.center}>
        <Text style={[styles.hintText, { color: palette.danger }]}>
          {error || "暂无统计数据"}
        </Text>
        <Pressable
          onPress={() => void load(range, false)}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: palette.border, backgroundColor: pressed ? palette.muted : palette.bg },
          ]}
        >
          <Text style={[styles.outlineBtnText, { color: palette.fg }]}>重试</Text>
        </Pressable>
      </View>
    );
  }

  const sections = statsSections(stats);
  if (sections.isEmpty) {
    return (
      <View style={styles.center}>
        <Text style={[styles.rowTitle, { color: palette.fg }]}>{copy.settings.stats.empty}</Text>
        <Pressable
          onPress={() => router.replace("/(tabs)/conversations")}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: palette.border, backgroundColor: pressed ? palette.muted : palette.bg },
          ]}
        >
          <Text style={[styles.outlineBtnText, { color: palette.fg }]}>
            {copy.settings.stats.toConversations}
          </Text>
        </Pressable>
      </View>
    );
  }

  const portraitLine = portrait(stats.all_hours);
  const weeks = heatmapWeeks(stats.heatmap);
  const monthLabels = heatmapMonths(weeks, 4);
  const cameDays = stats.heatmap.counts.filter((n) => n > 0).length;
  const groups = affinityGroups(stats.affinity);
  const topTalked = mostTalked(stats.range.characters);
  const topCalled = mostCalled(stats.range.characters);
  const hoursMax = Math.max(1, ...stats.range.by_hour);
  const hoursTotal = stats.range.by_hour.reduce((sum, n) => sum + n, 0);

  return (
    <ScrollView contentContainerStyle={styles.statsContent}>
      {error ? (
        <Text style={[styles.feedbackText, { color: palette.danger }]}>{error}</Text>
      ) : null}

      {/* Upper half: All-time */}
      {sections.portrait && portraitLine ? (
        <Text style={[styles.statsPortrait, { color: palette.fg }]}>{portraitLine}</Text>
      ) : null}

      <View style={styles.threeColRow}>
        <View style={styles.statCol}>
          <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
            {copy.settings.stats.daysKnown}
          </Text>
          <Text style={[styles.statNum, { color: palette.fg }]}>
            {stats.days_known}
            <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
              {" "}
              {copy.settings.stats.days}
            </Text>
          </Text>
        </View>
        {sections.visits ? (
          <>
            <View style={styles.statCol}>
              <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                {copy.settings.stats.currentVisits}
              </Text>
              <Text style={[styles.statNum, { color: palette.fg }]}>
                {stats.visits.current}
                <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
                  {" "}
                  {copy.settings.stats.days}
                </Text>
              </Text>
            </View>
            <View style={styles.statCol}>
              <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                {copy.settings.stats.longestVisits}
              </Text>
              <Text style={[styles.statNum, { color: palette.fg }]}>
                {stats.visits.longest}
                <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
                  {" "}
                  {copy.settings.stats.days}
                </Text>
              </Text>
            </View>
          </>
        ) : null}
      </View>

      {/* Heatmap */}
      {sections.heatmap ? (
        <View style={styles.statsBlock}>
          <Text style={[styles.statsHeading, { color: palette.fg }]}>
            {copy.settings.stats.heatmap}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {pickedHeat
              ? copy.settings.stats.dayCount(pickedHeat.month, pickedHeat.day, pickedHeat.count)
              : copy.settings.stats.cameOn(cameDays)}
          </Text>
          <ScrollView
            ref={heatScrollRef}
            horizontal
            showsHorizontalScrollIndicator={false}
            onContentSizeChange={() => heatScrollRef.current?.scrollToEnd({ animated: false })}
          >
            <View style={styles.heatWrap}>
              <View style={styles.heatMonthRow}>
                {weeks.map((_, colIdx) => (
                  <View key={colIdx} style={styles.heatMonthCell}>
                    <Text style={[styles.heatMonthText, { color: palette.mutedFg }]}>
                      {monthLabels.get(colIdx) ?? ""}
                    </Text>
                  </View>
                ))}
              </View>
              <View style={styles.heatGrid}>
                {weeks.map((week, colIdx) => (
                  <View key={colIdx} style={styles.heatCol}>
                    {week.map((cell) => {
                      const isPicked = pickedHeat?.date === cell.date;
                      return (
                        <Pressable
                          key={cell.date}
                          onPress={() => setPickedHeat(cell)}
                          style={[
                            styles.heatSquare,
                            {
                              backgroundColor: palette.fg,
                              opacity: HEAT_OPACITIES[cell.level],
                              borderWidth: isPicked ? 1.5 : 0,
                              borderColor: palette.fg,
                            },
                          ]}
                        />
                      );
                    })}
                  </View>
                ))}
              </View>
            </View>
          </ScrollView>
        </View>
      ) : null}

      {/* Affinity Groups */}
      {sections.affinity ? (
        <View style={styles.statsBlock}>
          <Text style={[styles.statsHeading, { color: palette.fg }]}>
            {copy.settings.stats.affinity}
          </Text>
          <View style={styles.tierList}>
            {groups.map((group) => {
              const isExpanded = Boolean(expandedTiers[group.tier]);
              const shownCount = isExpanded
                ? group.characters.length
                : tierPreview(group.characters.length);
              const hiddenCount = group.characters.length - shownCount;
              return (
                <View key={group.tier} style={styles.tierRow}>
                  <Text style={[styles.tierName, { color: palette.mutedFg }]}>
                    {copy.conversation.affinity.tiers[group.tier]}
                  </Text>
                  <View style={styles.tierAvatars}>
                    {group.characters.slice(0, shownCount).map((cid) => {
                      const c = charById.get(cid);
                      const scale = safeScale(c?.color ?? "#1c2a4a");
                      const src = resolveMediaSource(c?.avatar_url);
                      return (
                        <View
                          key={cid}
                          style={[
                            styles.tierAvatarRing,
                            { borderColor: scale.mark[palette.mode], backgroundColor: palette.bg },
                          ]}
                        >
                          {src ? (
                            <Image
                              source={src}
                              cachePolicy={mediaCachePolicy(src)}
                              contentFit="cover"
                              style={styles.tierAvatar}
                            />
                          ) : (
                            <View style={[styles.tierAvatar, { backgroundColor: palette.muted }]} />
                          )}
                        </View>
                      );
                    })}
                    {hiddenCount > 0 ? (
                      <Pressable
                        onPress={() =>
                          setExpandedTiers((prev) => ({ ...prev, [group.tier]: true }))
                        }
                        hitSlop={4}
                        style={[styles.tierMoreBtn, { backgroundColor: palette.muted }]}
                      >
                        <Text style={[styles.tierMoreText, { color: palette.mutedFg }]}>
                          {copy.settings.stats.tierMore(hiddenCount)}
                        </Text>
                      </Pressable>
                    ) : isExpanded && group.characters.length > tierPreview(group.characters.length) ? (
                      <Pressable
                        onPress={() =>
                          setExpandedTiers((prev) => ({ ...prev, [group.tier]: false }))
                        }
                        hitSlop={4}
                        style={[styles.tierMoreBtn, { backgroundColor: palette.muted }]}
                      >
                        <ChevronUp size={16} color={palette.mutedFg} />
                      </Pressable>
                    ) : null}
                  </View>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Achievements */}
      {sections.achievements && stats.achievements ? (
        <View style={styles.statsBlock}>
          <Text style={[styles.statsHeading, { color: palette.fg }]}>
            {copy.settings.stats.achievements}
          </Text>
          <View style={styles.twoColRow}>
            <View style={styles.statCol}>
              <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                {copy.settings.stats.stagesUnlocked}
              </Text>
              <Text style={[styles.statNum, { color: palette.fg }]}>
                {stats.achievements.stages}
                <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
                  {" "}
                  {copy.settings.stats.stagesUnit}
                </Text>
              </Text>
            </View>
            <View style={styles.statCol}>
              <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                {copy.settings.stats.charactersComplete}
              </Text>
              <Text style={[styles.statNum, { color: palette.fg }]}>
                {stats.achievements.complete}
                <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
                  {" "}
                  {copy.settings.stats.charactersUnit}
                </Text>
              </Text>
            </View>
          </View>
        </View>
      ) : null}

      {/* Range Segmented Control */}
      <View style={[styles.segmentBar, { backgroundColor: palette.muted }]}>
        {STATS_RANGES.map((r) => {
          const active = r === range;
          return (
            <Pressable
              key={r}
              onPress={() => handleChangeRange(r)}
              style={[styles.segmentItem, active && { backgroundColor: palette.bg }]}
            >
              <Text
                style={[
                  styles.segmentText,
                  { color: active ? palette.fg : palette.mutedFg, fontWeight: active ? "600" : "400" },
                ]}
              >
                {copy.settings.stats.ranges[r]}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* Lower half: Range-dependent */}
      <View style={[styles.rangeBody, switching && { opacity: 0.45 }]}>
        {/* Totals */}
        <View style={styles.totalsGrid}>
          <View style={styles.totalCell}>
            <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
              {copy.settings.stats.turns}
            </Text>
            <Text style={[styles.statNum, { color: palette.fg }]}>{stats.range.turns}</Text>
          </View>
          <View style={styles.totalCell}>
            <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
              {copy.settings.stats.calls}
            </Text>
            <Text style={[styles.statNum, { color: palette.fg }]}>{stats.range.calls.count}</Text>
          </View>
          <View style={styles.totalCell}>
            <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
              {copy.settings.stats.callTime}
            </Text>
            <Text style={[styles.statNum, { color: palette.fg }]}>
              {stats.range.calls.seconds > 0 ? callTimeText(stats.range.calls.seconds) : "0 分"}
            </Text>
          </View>
          {sections.giftsGiven && stats.range.gifts ? (
            <View style={styles.totalCell}>
              <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                {copy.settings.stats.giftsGiven}
              </Text>
              <Text style={[styles.statNum, { color: palette.fg }]}>{stats.range.gifts.given}</Text>
            </View>
          ) : null}
        </View>

        {/* Most Talked Top 5 */}
        {sections.mostTalked ? (
          <View style={styles.statsBlock}>
            <Text style={[styles.statsHeading, { color: palette.fg }]}>
              {copy.settings.stats.mostTalked}
            </Text>
            <View style={styles.rankList}>
              {topTalked.map((row) => {
                const c = charById.get(row.character_id);
                const scale = safeScale(c?.color ?? "#1c2a4a");
                const src = resolveMediaSource(c?.avatar_url);
                return (
                  <View key={row.character_id} style={styles.rankRow}>
                    {src ? (
                      <Image
                        source={src}
                        cachePolicy={mediaCachePolicy(src)}
                        contentFit="cover"
                        style={[styles.rankAvatar, { backgroundColor: palette.muted }]}
                      />
                    ) : (
                      <View style={[styles.rankAvatar, { backgroundColor: palette.muted }]} />
                    )}
                    <View style={styles.rankBody}>
                      <View style={styles.rankTopLine}>
                        <Text style={[styles.rankName, { color: palette.fg }]} numberOfLines={1}>
                          {c?.name ?? row.character_id}
                        </Text>
                        <Text style={[styles.rankMeta, { color: palette.mutedFg }]}>
                          {copy.settings.stats.talked(row.turns, row.days_known)}
                        </Text>
                      </View>
                      <View style={[styles.barTrack, { backgroundColor: palette.muted }]}>
                        <View
                          style={[
                            styles.barFill,
                            {
                              width: `${Math.max(4, Math.round(row.share * 100))}%`,
                              backgroundColor: scale.bar[palette.mode],
                            },
                          ]}
                        />
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Most Called Top 5 */}
        {sections.mostCalled ? (
          <View style={styles.statsBlock}>
            <Text style={[styles.statsHeading, { color: palette.fg }]}>
              {copy.settings.stats.mostCalled}
            </Text>
            <View style={styles.rankList}>
              {topCalled.map((row) => {
                const c = charById.get(row.character_id);
                const scale = safeScale(c?.color ?? "#1c2a4a");
                const src = resolveMediaSource(c?.avatar_url);
                return (
                  <View key={row.character_id} style={styles.rankRow}>
                    {src ? (
                      <Image
                        source={src}
                        cachePolicy={mediaCachePolicy(src)}
                        contentFit="cover"
                        style={[styles.rankAvatar, { backgroundColor: palette.muted }]}
                      />
                    ) : (
                      <View style={[styles.rankAvatar, { backgroundColor: palette.muted }]} />
                    )}
                    <View style={styles.rankBody}>
                      <View style={styles.rankTopLine}>
                        <Text style={[styles.rankName, { color: palette.fg }]} numberOfLines={1}>
                          {c?.name ?? row.character_id}
                        </Text>
                        <Text style={[styles.rankMeta, { color: palette.mutedFg }]}>
                          {callTimeText(row.call_seconds)}
                        </Text>
                      </View>
                      <View style={[styles.barTrack, { backgroundColor: palette.muted }]}>
                        <View
                          style={[
                            styles.barFill,
                            {
                              width: `${Math.max(4, Math.round(row.share * 100))}%`,
                              backgroundColor: scale.bar[palette.mode],
                            },
                          ]}
                        />
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* 24-Hour Distribution Chart */}
        {sections.hours ? (
          <View style={styles.statsBlock}>
            <Text style={[styles.statsHeading, { color: palette.fg }]}>
              {copy.settings.stats.hours}
            </Text>
            <Text style={[styles.hintText, { color: palette.mutedFg }]}>
              {pickedHour !== null
                ? copy.settings.stats.hourCount(pickedHour, stats.range.by_hour[pickedHour] ?? 0)
                : copy.settings.stats.hoursTotal(hoursTotal)}
            </Text>
            <View style={[styles.hoursChart, { borderBottomColor: palette.border }]}>
              {stats.range.by_hour.map((count, hour) => {
                const heightPct = count > 0 ? Math.max(6, Math.round((count / hoursMax) * 100)) : 0;
                const active = pickedHour === hour;
                return (
                  <Pressable
                    key={hour}
                    onPress={() => setPickedHour((prev) => (prev === hour ? null : hour))}
                    style={[
                      styles.hourSlot,
                      active && { backgroundColor: palette.muted },
                    ]}
                  >
                    <View
                      style={[
                        styles.hourBar,
                        {
                          height: `${heightPct}%`,
                          backgroundColor: palette.fg,
                          opacity: pickedHour === null || active ? 1 : 0.4,
                        },
                      ]}
                    />
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.hoursAxis}>
              {[0, 6, 12, 18].map((h) => (
                <Text key={h} style={[styles.axisLabel, { color: palette.mutedFg }]}>
                  {copy.settings.stats.hour(h)}
                </Text>
              ))}
            </View>
          </View>
        ) : null}

        {/* Gifts Stats */}
        {sections.gifts && stats.range.gifts ? (
          <View style={styles.statsBlock}>
            <Text style={[styles.statsHeading, { color: palette.fg }]}>
              {copy.settings.stats.gifts}
            </Text>
            <View style={styles.twoColRow}>
              {stats.range.gifts.most ? (
                <View style={styles.statCol}>
                  <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                    {copy.settings.stats.mostGiven}
                  </Text>
                  <View style={styles.giftMostRow}>
                    {resolveMediaSource(
                      charById.get(stats.range.gifts.most.character_id)?.avatar_url,
                    ) ? (
                      <Image
                        source={resolveMediaSource(
                          charById.get(stats.range.gifts.most.character_id)?.avatar_url,
                        )}
                        contentFit="cover"
                        style={styles.rankAvatar}
                      />
                    ) : null}
                    <Text style={[styles.rankName, { color: palette.fg }]} numberOfLines={1}>
                      {charById.get(stats.range.gifts.most.character_id)?.name ??
                        stats.range.gifts.most.character_id}
                    </Text>
                    <Text style={[styles.rankMeta, { color: palette.mutedFg }]}>
                      {copy.settings.stats.times(stats.range.gifts.most.given)}
                    </Text>
                  </View>
                </View>
              ) : null}
              <View style={styles.statCol}>
                <Text style={[styles.statLabel, { color: palette.mutedFg }]}>
                  {copy.settings.stats.likedGiven}
                </Text>
                <Text style={[styles.statNum, { color: palette.fg }]}>
                  {stats.range.gifts.liked}
                  <Text style={[styles.statUnit, { color: palette.mutedFg }]}>
                    {" "}
                    {copy.settings.stats.timesUnit}
                  </Text>
                </Text>
              </View>
            </View>
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

// ============================================================================
// 4. Call Preferences Section
// ============================================================================
function CallSection({ palette }: { palette: Palette }) {
  const [prefs, setPrefs] = useState<CallPreferences>(() => loadCallPreferences());

  const handleQuality = useCallback((quality: Quality) => {
    setPrefs(saveCallPreferences({ quality }));
  }, []);

  const handleTexture = useCallback((phoneTexture: boolean) => {
    setPrefs(saveCallPreferences({ phoneTexture }));
  }, []);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.fieldBlock}>
        <Text style={[styles.fieldLabel, { color: palette.fg }]}>
          {copy.settings.call.quality}
        </Text>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          {copy.settings.call.qualityHint}
        </Text>
        <View style={styles.chipRow}>
          {(["low", "standard", "high"] as const).map((q) => {
            const selected = prefs.quality === q;
            return (
              <Pressable
                key={q}
                onPress={() => handleQuality(q)}
                style={[
                  styles.chip,
                  styles.flex,
                  {
                    backgroundColor: selected ? palette.fg : palette.muted,
                    borderColor: selected ? palette.fg : palette.border,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.chipText,
                    { color: selected ? palette.bg : palette.fg },
                  ]}
                >
                  {QUALITY_LABELS[q]}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View
        style={[
          styles.switchRow,
          { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
        ]}
      >
        <View style={styles.switchBody}>
          <Text style={[styles.rowTitle, { color: palette.fg }]}>
            {copy.settings.call.phoneTexture}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            {copy.settings.call.phoneTextureHint}
          </Text>
        </View>
        <Switch value={prefs.phoneTexture} onValueChange={handleTexture} />
      </View>
    </ScrollView>
  );
}

// ============================================================================
// 5. Switch Sections (reach-outs, moments, cycles)
// ============================================================================
function AccountSwitchSection({
  kind,
  palette,
}: {
  kind: "reach-outs" | "moments" | "cycles";
  palette: Palette;
}) {
  const [value, setValue] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const acc = await getAccount();
      const current =
        kind === "reach-outs"
          ? acc.reach_outs
          : kind === "moments"
            ? acc.moments
            : acc.cycles;
      setValue(current);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取开关状态失败");
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load]),
  );

  const handleToggle = useCallback(
    async (next: boolean) => {
      if (saving || value === null) return;
      const prev = value;
      setValue(next);
      setError(null);
      setSaving(true);
      try {
        if (kind === "reach-outs") await switchReachOuts(next);
        else if (kind === "moments") await switchMoments(next);
        else await switchCycles(next);
        emitAppEvent("account");
      } catch (e) {
        setValue(prev);
        setError(e instanceof Error ? e.message : "保存失败，已恢复原状态");
      } finally {
        setSaving(false);
      }
    },
    [kind, saving, value],
  );

  const label =
    kind === "reach-outs"
      ? copy.settings.reachOuts.on
      : kind === "moments"
        ? copy.settings.moments.on
        : copy.settings.cycles.on;
  const hint = kind === "cycles" ? copy.settings.cycles.hint : null;

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="small" color={palette.fg} />
      </View>
    );
  }

  if (value === null) {
    return (
      <View style={styles.center}>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          当前环境未开启此功能。
        </Text>
      </View>
    );
  }

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.switchRow}>
        <View style={styles.switchBody}>
          <Text style={[styles.rowTitle, { color: palette.fg }]}>{label}</Text>
          {hint ? <Text style={[styles.hintText, { color: palette.mutedFg }]}>{hint}</Text> : null}
        </View>
        <Switch value={value} disabled={saving} onValueChange={(v) => void handleToggle(v)} />
      </View>
      {error ? <Text style={[styles.feedbackText, { color: palette.danger }]}>{error}</Text> : null}
    </ScrollView>
  );
}

// ============================================================================
// 6. Appearance Section
// ============================================================================
function AppearanceSection({ palette, userId }: { palette: Palette; userId: string }) {
  const [scspAvatars, setScspAvatars] = useState(() => loadAppearance(userId).scspAvatars);

  useEffect(() => {
    setScspAvatars(loadAppearance(userId).scspAvatars);
  }, [userId]);

  const handleToggle = useCallback(
    (next: boolean) => {
      setScspAvatars(next);
      keepAppearance(userId, { scspAvatars: next });
      emitAppEvent("appearance");
    },
    [userId],
  );

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.switchRow}>
        <View style={styles.switchBody}>
          <Text style={[styles.rowTitle, { color: palette.fg }]}>
            {copy.settings.appearance.scspAvatars}
          </Text>
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>
            打开后，对话列表、对话页与玩法中的角色头像会切换为 SCSP 风格头像。
          </Text>
        </View>
        <Switch value={scspAvatars} onValueChange={handleToggle} />
      </View>
    </ScrollView>
  );
}

// ============================================================================
// 7. Own Keys Section (Unified Local + Remote, 5 Service Cards)
// ============================================================================
type LlmDraft = {
  providerId: string;
  protocol: LLMProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoningEffort: ReasoningEffort | null;
};

function toMobileProtocol(protocol: LLMProtocol): LlmProtocol {
  return protocol === "anthropic" ? "anthropic" : "openai";
}

function fromMobileProtocol(protocol: LlmProtocol): LLMProtocol {
  return protocol === "anthropic" ? "anthropic" : "chat-completions";
}

function OwnKeysSection({ palette, userId }: { palette: Palette; userId: string }) {
  const appMode = getAppMode();
  const isLocal = appMode === "local";

  const [keys, setKeys] = useState<LocalOwnKeys>(() => localOwnKeys(userId));
  const [localLlm, setLocalLlm] = useState<LocalLlmSettings | null>(() =>
    isLocal ? getLocalLlmSettings() : null,
  );
  const [expanded, setExpanded] = useState<string | null>(null);

  // LLM draft
  const [llmDraft, setLlmDraft] = useState<LlmDraft>(() => {
    const stored = isLocal ? getLocalLlmSettings()?.chat : undefined;
    const saved = localOwnKeys(userId).llm;
    const first = LLM_PROVIDER_PRESETS[0];
    if (stored) {
      return {
        providerId: stored.providerId,
        protocol: fromMobileProtocol(stored.protocol),
        baseUrl: stored.baseUrl,
        apiKey: stored.apiKey,
        model: stored.model,
        reasoningEffort: stored.reasoningEffort ?? null,
      };
    }
    if (saved) {
      return {
        providerId: "custom",
        protocol: saved.protocol,
        baseUrl: saved.base_url,
        apiKey: saved.api_key,
        model: saved.model,
        reasoningEffort: (saved.reasoning_effort as ReasoningEffort | undefined) ?? null,
      };
    }
    return {
      providerId: first?.id ?? "deepseek",
      protocol: fromMobileProtocol(first?.protocol ?? "openai"),
      baseUrl: first?.baseUrl ?? "",
      apiKey: "",
      model: first?.defaultModel ?? "",
      reasoningEffort: null,
    };
  });
  const [llmAdvOpen, setLlmAdvOpen] = useState(false);
  const [llmShowKey, setLlmShowKey] = useState(false);
  const [llmFetched, setLlmFetched] = useState<string[]>([]);
  const [llmFilter, setLlmFilter] = useState("");
  const [llmFetching, setLlmFetching] = useState(false);
  const [llmBusy, setLlmBusy] = useState(false);
  const [llmMsg, setLlmMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Background LLM draft
  const [bgDraft, setBgDraft] = useState<LlmDraft>(() => {
    const stored = isLocal ? getLocalLlmSettings()?.background : undefined;
    const saved = localOwnKeys(userId).memory_llm;
    const first = LLM_PROVIDER_PRESETS[0];
    if (stored) {
      return {
        providerId: stored.providerId,
        protocol: fromMobileProtocol(stored.protocol),
        baseUrl: stored.baseUrl,
        apiKey: stored.apiKey,
        model: stored.model,
        reasoningEffort: stored.reasoningEffort ?? null,
      };
    }
    if (saved) {
      return {
        providerId: "custom",
        protocol: saved.protocol,
        baseUrl: saved.base_url,
        apiKey: saved.api_key,
        model: saved.model,
        reasoningEffort: (saved.reasoning_effort as ReasoningEffort | undefined) ?? null,
      };
    }
    return {
      providerId: first?.id ?? "deepseek",
      protocol: fromMobileProtocol(first?.protocol ?? "openai"),
      baseUrl: first?.baseUrl ?? "",
      apiKey: "",
      model: first?.defaultModel ?? "",
      reasoningEffort: null,
    };
  });
  const [bgShowKey, setBgShowKey] = useState(false);
  const [bgBusy, setBgBusy] = useState(false);
  const [bgMsg, setBgMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // TTS draft
  const [ttsModel, setTtsModel] = useState<FishAudioModel>(
    () => localOwnKeys(userId).tts?.model ?? DEFAULT_FISH_AUDIO_MODEL,
  );
  const [ttsKey, setTtsKey] = useState(() => localOwnKeys(userId).tts?.api_key ?? "");
  const [ttsShowKey, setTtsShowKey] = useState(false);
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsMsg, setTtsMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // STT draft
  const [sttProvider, setSttProvider] = useState<SttProvider>(
    () => localOwnKeys(userId).stt?.provider ?? "bailian",
  );
  const [sttKey, setSttKey] = useState(() => localOwnKeys(userId).stt?.api_key ?? "");
  const [sttShowKey, setSttShowKey] = useState(false);
  const [sttBusy, setSttBusy] = useState(false);
  const [sttMsg, setSttMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Image draft
  const [imgFormat, setImgFormat] = useState<ImageFormat>(
    () => localOwnKeys(userId).image?.api_format ?? "novelai",
  );
  const [imgBaseUrl, setImgBaseUrl] = useState(
    () => localOwnKeys(userId).image?.base_url ?? DEFAULT_IMAGE_BASE_URL,
  );
  const [imgKey, setImgKey] = useState(() => localOwnKeys(userId).image?.api_key ?? "");
  const [imgModel, setImgModel] = useState(
    () => localOwnKeys(userId).image?.model ?? IMAGE_MODELS[0],
  );
  const [imgShowKey, setImgShowKey] = useState(false);
  const [imgBusy, setImgBusy] = useState(false);
  const [imgMsg, setImgMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const syncKeys = useCallback(() => {
    setKeys(localOwnKeys(userId));
    if (isLocal) setLocalLlm(getLocalLlmSettings());
    emitAppEvent("own-keys");
  }, [isLocal, userId]);

  const activeLlmPreset = useMemo(
    () => findProviderPreset(llmDraft.providerId),
    [llmDraft.providerId],
  );
  const llmUrlCheck = useMemo(() => normalizeLlmBaseUrl(llmDraft.baseUrl), [llmDraft.baseUrl]);

  const visibleLlmFetched = useMemo(() => {
    const q = llmFilter.trim().toLowerCase();
    const list = q ? llmFetched.filter((m) => m.toLowerCase().includes(q)) : llmFetched;
    return list.slice(0, 30);
  }, [llmFetched, llmFilter]);

  const handleFetchLlmModels = useCallback(async () => {
    if (llmFetching) return;
    setLlmMsg(null);
    const urlCheck = normalizeLlmBaseUrl(llmDraft.baseUrl);
    if (!urlCheck.ok) {
      setLlmMsg({ kind: "err", text: urlCheck.reason });
      return;
    }
    const apiKey = llmDraft.apiKey.trim();
    if (!apiKey) {
      setLlmMsg({ kind: "err", text: "请先填写 API Key 再获取可用模型。" });
      return;
    }
    setLlmFetching(true);
    try {
      const list = isLocal
        ? await listLlmModels(toMobileProtocol(llmDraft.protocol), urlCheck.url, apiKey)
        : await listOwnLLMModels(llmDraft.protocol, urlCheck.url, apiKey);
      setLlmFetched(list);
      setLlmFilter("");
      setLlmMsg({
        kind: "ok",
        text: list.length > 0 ? copy.llmPicker.fetched(list.length) : "未返回可用模型，请直接手填。",
      });
    } catch (e) {
      setLlmMsg({
        kind: "err",
        text: e instanceof Error ? e.message : "获取模型列表失败，可直接手填模型名。",
      });
    } finally {
      setLlmFetching(false);
    }
  }, [isLocal, llmDraft.apiKey, llmDraft.baseUrl, llmDraft.protocol, llmFetching]);

  const saveLlm = useCallback(
    async (runTest: boolean) => {
      if (llmBusy) return;
      setLlmMsg(null);
      const urlCheck = normalizeLlmBaseUrl(llmDraft.baseUrl);
      if (!urlCheck.ok) {
        setLlmMsg({ kind: "err", text: urlCheck.reason });
        return;
      }
      const apiKey = llmDraft.apiKey.trim();
      const model = llmDraft.model.trim();
      if (!apiKey) {
        setLlmMsg({ kind: "err", text: "请填写 API Key" });
        return;
      }
      if (!model) {
        setLlmMsg({ kind: "err", text: "请选择或填写模型名" });
        return;
      }

      setLlmBusy(true);
      try {
        let finalUrl = urlCheck.url;
        let finalModel = model;

        if (runTest) {
          if (isLocal) {
            const res = await testLlmConnection({
              providerId: llmDraft.providerId,
              protocol: toMobileProtocol(llmDraft.protocol),
              baseUrl: finalUrl,
              apiKey,
              model: finalModel,
              reasoningEffort: llmDraft.reasoningEffort,
            });
            finalUrl = res.baseUrl;
            finalModel = res.model;
          } else {
            const res = await checkOwnLLM({
              api_key: apiKey,
              base_url: finalUrl,
              model: finalModel,
              protocol: llmDraft.protocol,
              ...(llmDraft.reasoningEffort ? { reasoning_effort: llmDraft.reasoningEffort } : {}),
            });
            finalUrl = res.base_url;
            finalModel = res.model;
          }
        }

        const existingKeys = localOwnKeys(userId);
        if (isLocal) {
          const prev = getLocalLlmSettings();
          const chatConfig: LlmEndpointConfig = {
            providerId: llmDraft.providerId,
            protocol: toMobileProtocol(llmDraft.protocol),
            baseUrl: finalUrl,
            apiKey,
            model: finalModel,
            reasoningEffort: llmDraft.reasoningEffort,
          };
          saveLocalLlmSettings({ ...(prev ?? { chat: chatConfig }), chat: chatConfig });
        }
        keepOwnKey(userId, "llm", {
          api_key: apiKey,
          base_url: finalUrl,
          model: finalModel,
          protocol: llmDraft.protocol,
          ...(llmDraft.reasoningEffort ? { reasoning_effort: llmDraft.reasoningEffort } : {}),
          ...(existingKeys.llm?.call_reasoning_effort
            ? { call_reasoning_effort: existingKeys.llm.call_reasoning_effort }
            : {}),
          ...(existingKeys.llm?.extra_body ? { extra_body: existingKeys.llm.extra_body } : {}),
        });
        setLlmDraft((prev) => ({ ...prev, baseUrl: finalUrl, model: finalModel }));
        syncKeys();
        setLlmMsg({ kind: "ok", text: runTest ? "测试通过并已加密保存。" : "已保存。" });
      } catch (e) {
        setLlmMsg({
          kind: "err",
          text: e instanceof Error ? e.message : "测试或保存失败，请检查密钥与地址",
        });
      } finally {
        setLlmBusy(false);
      }
    },
    [isLocal, llmBusy, llmDraft, syncKeys, userId],
  );

  const deleteLlm = useCallback(() => {
    Alert.alert("删除 LLM 密钥？", "删除后关联的后台轻量模型也会一并清除。", [
      { text: copy.common.cancel, style: "cancel" },
      {
        text: copy.settings.ownKeys.remove,
        style: "destructive",
        onPress: () => {
          if (isLocal) clearLocalLlmSettings();
          forgetOwnKey(userId, "llm");
          setLlmDraft((prev) => ({ ...prev, apiKey: "" }));
          syncKeys();
          setLlmMsg({ kind: "ok", text: "已删除 LLM 密钥。" });
        },
      },
    ]);
  }, [isLocal, syncKeys, userId]);

  const saveBgLlm = useCallback(
    async (runTest: boolean) => {
      if (bgBusy) return;
      setBgMsg(null);
      if (!keys.llm && !localLlm?.chat) {
        setBgMsg({ kind: "err", text: "请先保存上方的主大语言模型配置。" });
        return;
      }
      const urlCheck = normalizeLlmBaseUrl(bgDraft.baseUrl);
      if (!urlCheck.ok) {
        setBgMsg({ kind: "err", text: urlCheck.reason });
        return;
      }
      const apiKey = bgDraft.apiKey.trim();
      const model = bgDraft.model.trim();
      if (!apiKey || !model) {
        setBgMsg({ kind: "err", text: "请填写 API Key 和模型名" });
        return;
      }

      setBgBusy(true);
      try {
        let finalUrl = urlCheck.url;
        let finalModel = model;
        if (runTest) {
          if (isLocal) {
            const res = await testLlmConnection({
              providerId: bgDraft.providerId,
              protocol: toMobileProtocol(bgDraft.protocol),
              baseUrl: finalUrl,
              apiKey,
              model: finalModel,
            });
            finalUrl = res.baseUrl;
            finalModel = res.model;
          } else {
            const res = await checkOwnMemoryLLM({
              api_key: apiKey,
              base_url: finalUrl,
              model: finalModel,
              protocol: bgDraft.protocol,
            });
            finalUrl = res.base_url;
            finalModel = res.model;
          }
        }
        if (isLocal) {
          const prev = getLocalLlmSettings();
          if (prev) {
            saveLocalLlmSettings({
              ...prev,
              background: {
                providerId: bgDraft.providerId,
                protocol: toMobileProtocol(bgDraft.protocol),
                baseUrl: finalUrl,
                apiKey,
                model: finalModel,
              },
            });
          }
        }
        keepOwnKey(userId, "memory_llm", {
          api_key: apiKey,
          base_url: finalUrl,
          model: finalModel,
          protocol: bgDraft.protocol,
        });
        syncKeys();
        setBgMsg({ kind: "ok", text: runTest ? "后台模型测试通过并已保存。" : "后台模型已保存。" });
      } catch (e) {
        setBgMsg({
          kind: "err",
          text: e instanceof Error ? e.message : "后台模型测试失败",
        });
      } finally {
        setBgBusy(false);
      }
    },
    [bgBusy, bgDraft, isLocal, keys.llm, localLlm?.chat, syncKeys, userId],
  );

  const clearBgLlm = useCallback(() => {
    if (isLocal) {
      const prev = getLocalLlmSettings();
      if (prev) saveLocalLlmSettings({ ...prev, background: null });
    }
    forgetOwnKey(userId, "memory_llm");
    syncKeys();
    setBgMsg({ kind: "ok", text: "已清除后台模型，将沿用主模型起标题。" });
  }, [isLocal, syncKeys, userId]);

  const saveTts = useCallback(
    async (runTest: boolean) => {
      if (ttsBusy) return;
      setTtsMsg(null);
      const apiKey = ttsKey.trim();
      if (!apiKey) {
        setTtsMsg({ kind: "err", text: "请填写 Fish Audio API Key" });
        return;
      }
      setTtsBusy(true);
      try {
        if (runTest) {
          await checkOwnSpeechKey("tts", apiKey, { model: ttsModel });
        }
        keepOwnKey(userId, "tts", { api_key: apiKey, model: ttsModel });
        syncKeys();
        setTtsMsg({ kind: "ok", text: runTest ? "语音合成密钥测试通过并已保存。" : "已保存。" });
      } catch (e) {
        setTtsMsg({
          kind: "err",
          text: e instanceof Error ? e.message : "语音合成密钥测试失败",
        });
      } finally {
        setTtsBusy(false);
      }
    },
    [syncKeys, ttsBusy, ttsKey, ttsModel, userId],
  );

  const saveStt = useCallback(
    async (runTest: boolean) => {
      if (sttBusy) return;
      setSttMsg(null);
      const apiKey = sttKey.trim();
      if (!apiKey) {
        setSttMsg({ kind: "err", text: "请填写语音识别 API Key" });
        return;
      }
      setSttBusy(true);
      try {
        const existingKeys = localOwnKeys(userId);
        let region: BailianRegion | undefined;
        if (runTest) {
          const checked = await checkOwnSpeechKey("stt", apiKey, { provider: sttProvider });
          if (checked.region === "beijing" || checked.region === "singapore") {
            region = checked.region;
          }
        } else if (
          sttProvider === existingKeys.stt?.provider &&
          apiKey === existingKeys.stt?.api_key
        ) {
          region = existingKeys.stt?.region;
        }
        keepOwnKey(userId, "stt", {
          api_key: apiKey,
          provider: sttProvider,
          ...(region ? { region } : {}),
        });
        syncKeys();
        const regionText = region ? `（地域：${region === "beijing" ? "北京" : "新加坡"}）` : "";
        setSttMsg({
          kind: "ok",
          text: runTest ? `语音识别密钥测试通过并已保存${regionText}。` : "已保存。",
        });
      } catch (e) {
        setSttMsg({
          kind: "err",
          text: e instanceof Error ? e.message : "语音识别密钥测试失败",
        });
      } finally {
        setSttBusy(false);
      }
    },
    [sttBusy, sttKey, sttProvider, syncKeys, userId],
  );

  const saveImage = useCallback(
    async (runTest: boolean) => {
      if (imgBusy) return;
      setImgMsg(null);
      const urlCheck = normalizeLlmBaseUrl(imgBaseUrl);
      if (!urlCheck.ok) {
        setImgMsg({ kind: "err", text: urlCheck.reason });
        return;
      }
      const apiKey = imgKey.trim();
      const model = imgModel.trim();
      if (!apiKey || !model) {
        setImgMsg({ kind: "err", text: "请填写 API Key 和模型名" });
        return;
      }
      setImgBusy(true);
      try {
        let finalUrl = urlCheck.url;
        let finalModel = model;
        if (runTest) {
          const res = await checkOwnImage({
            api_format: imgFormat,
            base_url: finalUrl,
            api_key: apiKey,
            model: finalModel,
          });
          finalUrl = res.base_url;
          finalModel = res.model;
        }
        keepOwnKey(userId, "image", {
          api_format: imgFormat,
          base_url: finalUrl,
          api_key: apiKey,
          model: finalModel,
        });
        setImgBaseUrl(finalUrl);
        setImgModel(finalModel);
        syncKeys();
        setImgMsg({ kind: "ok", text: runTest ? "生图密钥测试通过并已保存。" : "已保存。" });
      } catch (e) {
        setImgMsg({
          kind: "err",
          text: e instanceof Error ? e.message : "生图测试失败",
        });
      } finally {
        setImgBusy(false);
      }
    },
    [imgBaseUrl, imgBusy, imgFormat, imgKey, imgModel, syncKeys, userId],
  );

  const llmSummary = keys.llm
    ? `${keys.llm.model} · ****${last4(keys.llm.api_key)}`
    : localLlm?.chat?.apiKey
      ? `${localLlm.chat.model} · ****${last4(localLlm.chat.apiKey)}`
      : copy.settings.ownKeys.notSet;

  const bgSummary = keys.memory_llm
    ? `${keys.memory_llm.model} · ****${last4(keys.memory_llm.api_key)}`
    : localLlm?.background?.apiKey
      ? `${localLlm.background.model} · ****${last4(localLlm.background.apiKey)}`
      : copy.settings.ownKeys.memoryLlmNotSet;

  const ttsSummary = keys.tts
    ? `${copy.settings.ownKeys.ttsModels[keys.tts.model ?? DEFAULT_FISH_AUDIO_MODEL]} · ****${last4(keys.tts.api_key)}`
    : isLocal
      ? "未填写（纯本地通话与朗读必需）"
      : copy.settings.ownKeys.notSet;

  const sttSummary = keys.stt
    ? `${copy.settings.ownKeys.sttProviders[keys.stt.provider]}${
        keys.stt.region ? ` (${keys.stt.region === "beijing" ? "北京" : "新加坡"})` : ""
      } · ****${last4(keys.stt.api_key)}`
    : isLocal
      ? "未填写（纯本地语音通话必需）"
      : copy.settings.ownKeys.notSet;

  const imgSummary = keys.image
    ? `${keys.image.model} · ****${last4(keys.image.api_key)}`
    : copy.settings.ownKeys.imageNotSet;

  const toggle = (id: string) => setExpanded((prev) => (prev === id ? null : id));

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          {mobileMessages.settings.ownKeys.summary}
        </Text>

        {/* Card 1: Primary LLM */}
        <View style={[styles.card, { borderColor: palette.border }]}>
          <Pressable
            onPress={() => toggle("llm")}
            style={({ pressed }) => [
              styles.cardHeader,
              { backgroundColor: pressed ? palette.muted : palette.bg },
            ]}
          >
            <View style={styles.cardHeaderBody}>
              <Text style={[styles.rowTitle, { color: palette.fg }]}>大语言模型（LLM）</Text>
              <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                {llmSummary}
              </Text>
            </View>
            {expanded === "llm" ? (
              <ChevronUp size={18} color={palette.mutedFg} />
            ) : (
              <ChevronDown size={18} color={palette.mutedFg} />
            )}
          </Pressable>

          {expanded === "llm" ? (
            <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>服务商预设</Text>
                <View style={styles.chipRow}>
                  {LLM_PROVIDER_PRESETS.map((preset) => {
                    const selected = preset.id === llmDraft.providerId;
                    return (
                      <Pressable
                        key={preset.id}
                        disabled={llmBusy}
                        onPress={() => {
                          setLlmDraft((prev) => ({
                            ...prev,
                            providerId: preset.id,
                            protocol: fromMobileProtocol(preset.protocol),
                            baseUrl: preset.baseUrl,
                            model: preset.defaultModel,
                          }));
                          setLlmFetched([]);
                          setLlmMsg(null);
                        }}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? palette.fg : palette.muted,
                            borderColor: selected ? palette.fg : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.bg : palette.fg },
                          ]}
                        >
                          {preset.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>API Key</Text>
                <View
                  style={[
                    styles.secretRow,
                    { backgroundColor: palette.muted, borderColor: palette.border },
                  ]}
                >
                  <TextInput
                    value={llmDraft.apiKey}
                    onChangeText={(apiKey) => {
                      setLlmDraft((prev) => ({ ...prev, apiKey }));
                      setLlmMsg(null);
                    }}
                    placeholder={activeLlmPreset?.placeholderKey || "sk-..."}
                    placeholderTextColor={palette.mutedFg}
                    secureTextEntry={!llmShowKey}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!llmBusy}
                    style={[styles.secretInput, { color: palette.fg }]}
                  />
                  <Pressable onPress={() => setLlmShowKey((v) => !v)} style={styles.eyeBtn}>
                    {llmShowKey ? (
                      <EyeOff size={18} color={palette.mutedFg} />
                    ) : (
                      <Eye size={18} color={palette.mutedFg} />
                    )}
                  </Pressable>
                </View>
              </View>

              <View style={styles.fieldBlock}>
                <View style={styles.labelRow}>
                  <Text style={[styles.fieldLabel, { color: palette.fg }]}>模型</Text>
                  <Pressable
                    disabled={llmFetching || llmBusy}
                    onPress={() => void handleFetchLlmModels()}
                    style={({ pressed }) => [
                      styles.smallOutlineBtn,
                      {
                        borderColor: palette.border,
                        backgroundColor: pressed ? palette.muted : palette.bg,
                        opacity: llmFetching || llmBusy ? 0.5 : 1,
                      },
                    ]}
                  >
                    {llmFetching ? (
                      <ActivityIndicator size="small" color={palette.fg} />
                    ) : (
                      <RefreshCw size={14} color={palette.fg} />
                    )}
                    <Text style={[styles.chipText, { color: palette.fg }]}>
                      {llmFetching ? "拉取中…" : "拉取列表"}
                    </Text>
                  </Pressable>
                </View>

                {activeLlmPreset && activeLlmPreset.models.length > 0 ? (
                  <View style={styles.chipRow}>
                    {activeLlmPreset.models.map((m) => {
                      const selected = llmDraft.model.trim() === m.id;
                      return (
                        <Pressable
                          key={m.id}
                          onPress={() => setLlmDraft((prev) => ({ ...prev, model: m.id }))}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: selected ? palette.fg : palette.muted,
                              borderColor: selected ? palette.fg : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.chipText,
                              { color: selected ? palette.bg : palette.fg },
                            ]}
                          >
                            {m.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {llmFetched.length > 0 ? (
                  <View style={[styles.fetchedBox, { borderColor: palette.border }]}>
                    {llmFetched.length > 8 ? (
                      <TextInput
                        value={llmFilter}
                        onChangeText={setLlmFilter}
                        placeholder="筛选拉取的模型…"
                        placeholderTextColor={palette.mutedFg}
                        autoCapitalize="none"
                        autoCorrect={false}
                        style={[
                          styles.input,
                          {
                            backgroundColor: palette.muted,
                            color: palette.fg,
                            borderColor: palette.border,
                          },
                        ]}
                      />
                    ) : null}
                    <View style={styles.chipRow}>
                      {visibleLlmFetched.map((id) => {
                        const selected = llmDraft.model.trim() === id;
                        return (
                          <Pressable
                            key={id}
                            onPress={() => setLlmDraft((prev) => ({ ...prev, model: id }))}
                            style={[
                              styles.chip,
                              {
                                backgroundColor: selected ? palette.fg : palette.muted,
                                borderColor: selected ? palette.fg : palette.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.chipText,
                                { color: selected ? palette.bg : palette.fg },
                              ]}
                              numberOfLines={1}
                            >
                              {id}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <TextInput
                  value={llmDraft.model}
                  onChangeText={(model) => setLlmDraft((prev) => ({ ...prev, model }))}
                  placeholder="手填模型 ID"
                  placeholderTextColor={palette.mutedFg}
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!llmBusy}
                  style={[
                    styles.input,
                    { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                  ]}
                />
              </View>

              {/* Advanced settings collapsible */}
              <Pressable
                onPress={() => setLlmAdvOpen((v) => !v)}
                style={styles.advToggle}
              >
                <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                  高级设置（接口地址 / 协议 / 思考力度）
                </Text>
                {llmAdvOpen ? (
                  <ChevronUp size={15} color={palette.mutedFg} />
                ) : (
                  <ChevronDown size={15} color={palette.mutedFg} />
                )}
              </Pressable>

              {llmAdvOpen ? (
                <View style={styles.advStack}>
                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>
                      {copy.settings.ownKeys.baseUrl}
                    </Text>
                    <TextInput
                      value={llmDraft.baseUrl}
                      onChangeText={(baseUrl) => setLlmDraft((prev) => ({ ...prev, baseUrl }))}
                      placeholder="https://api.openai.com/v1"
                      placeholderTextColor={palette.mutedFg}
                      autoCapitalize="none"
                      autoCorrect={false}
                      keyboardType="url"
                      style={[
                        styles.input,
                        {
                          backgroundColor: palette.muted,
                          color: palette.fg,
                          borderColor:
                            llmDraft.baseUrl.trim() && !llmUrlCheck.ok
                              ? palette.danger
                              : palette.border,
                        },
                      ]}
                    />
                    {llmDraft.baseUrl.trim() ? (
                      <Text
                        style={[
                          styles.hintText,
                          { color: llmUrlCheck.ok ? palette.mutedFg : palette.danger },
                        ]}
                      >
                        {llmUrlCheck.ok ? `规范地址：${llmUrlCheck.url}` : llmUrlCheck.reason}
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>
                      {copy.settings.ownKeys.protocol}
                    </Text>
                    <View style={styles.chipRow}>
                      {(isLocal
                        ? (["chat-completions", "anthropic"] as const)
                        : LLM_PROTOCOLS
                      ).map((p) => {
                        const selected = llmDraft.protocol === p;
                        return (
                          <Pressable
                            key={p}
                            onPress={() => setLlmDraft((prev) => ({ ...prev, protocol: p }))}
                            style={[
                              styles.chip,
                              {
                                backgroundColor: selected ? palette.fg : palette.muted,
                                borderColor: selected ? palette.fg : palette.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.chipText,
                                { color: selected ? palette.bg : palette.fg },
                              ]}
                            >
                              {copy.settings.ownKeys.protocols[p]}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>思考力度（可选）</Text>
                    <View style={styles.chipRow}>
                      {REASONING_OPTIONS.filter(
                        (opt) => !(opt.openaiOnly && llmDraft.protocol === "anthropic"),
                      ).map((opt) => {
                        const selected = llmDraft.reasoningEffort === opt.value;
                        return (
                          <Pressable
                            key={opt.value ?? "unset"}
                            onPress={() =>
                              setLlmDraft((prev) => ({ ...prev, reasoningEffort: opt.value }))
                            }
                            style={[
                              styles.chip,
                              {
                                backgroundColor: selected ? palette.fg : palette.muted,
                                borderColor: selected ? palette.fg : palette.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.chipText,
                                { color: selected ? palette.bg : palette.fg },
                              ]}
                            >
                              {opt.label}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>
                </View>
              ) : null}

              {llmMsg ? (
                <Text
                  style={[
                    styles.feedbackText,
                    { color: llmMsg.kind === "ok" ? palette.success : palette.danger },
                  ]}
                >
                  {llmMsg.text}
                </Text>
              ) : null}

              <View style={styles.inlineRow}>
                <Pressable
                  disabled={llmBusy}
                  onPress={() => void saveLlm(true)}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flex,
                    { backgroundColor: palette.fg, opacity: llmBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  {llmBusy ? (
                    <ActivityIndicator size="small" color={palette.bg} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: palette.bg }]}>测试并保存</Text>
                  )}
                </Pressable>
                <Pressable
                  disabled={llmBusy}
                  onPress={() => void saveLlm(false)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flex,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                      opacity: llmBusy ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: palette.fg }]}>跳过测试保存</Text>
                </Pressable>
              </View>

              {keys.llm || localLlm?.chat ? (
                <Pressable
                  disabled={llmBusy}
                  onPress={deleteLlm}
                  style={[styles.dangerBtn, { borderColor: palette.border }]}
                >
                  <Trash2 size={15} color={palette.danger} />
                  <Text style={[styles.dangerBtnText, { color: palette.danger }]}>删除 LLM 密钥</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Card 2: Background Lightweight LLM */}
        <View style={[styles.card, { borderColor: palette.border }]}>
          <Pressable
            onPress={() => toggle("bg")}
            style={({ pressed }) => [
              styles.cardHeader,
              { backgroundColor: pressed ? palette.muted : palette.bg },
            ]}
          >
            <View style={styles.cardHeaderBody}>
              <Text style={[styles.rowTitle, { color: palette.fg }]}>
                后台轻量模型（可选，起标题用）
              </Text>
              <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                {bgSummary}
              </Text>
            </View>
            {expanded === "bg" ? (
              <ChevronUp size={18} color={palette.mutedFg} />
            ) : (
              <ChevronDown size={18} color={palette.mutedFg} />
            )}
          </Pressable>

          {expanded === "bg" ? (
            <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
              <View style={styles.chipRow}>
                {LLM_PROVIDER_PRESETS.slice(0, 6).map((preset) => {
                  const selected = preset.id === bgDraft.providerId;
                  return (
                    <Pressable
                      key={preset.id}
                      onPress={() =>
                        setBgDraft((prev) => ({
                          ...prev,
                          providerId: preset.id,
                          protocol: fromMobileProtocol(preset.protocol),
                          baseUrl: preset.baseUrl,
                          model: preset.defaultModel,
                        }))
                      }
                      style={[
                        styles.chip,
                        {
                          backgroundColor: selected ? palette.fg : palette.muted,
                          borderColor: selected ? palette.fg : palette.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.chipText,
                          { color: selected ? palette.bg : palette.fg },
                        ]}
                      >
                        {preset.name}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <TextInput
                value={bgDraft.baseUrl}
                onChangeText={(baseUrl) => setBgDraft((prev) => ({ ...prev, baseUrl }))}
                placeholder="Base URL"
                placeholderTextColor={palette.mutedFg}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                ]}
              />

              <View
                style={[
                  styles.secretRow,
                  { backgroundColor: palette.muted, borderColor: palette.border },
                ]}
              >
                <TextInput
                  value={bgDraft.apiKey}
                  onChangeText={(apiKey) => setBgDraft((prev) => ({ ...prev, apiKey }))}
                  placeholder="API Key"
                  placeholderTextColor={palette.mutedFg}
                  secureTextEntry={!bgShowKey}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.secretInput, { color: palette.fg }]}
                />
                <Pressable onPress={() => setBgShowKey((v) => !v)} style={styles.eyeBtn}>
                  {bgShowKey ? (
                    <EyeOff size={18} color={palette.mutedFg} />
                  ) : (
                    <Eye size={18} color={palette.mutedFg} />
                  )}
                </Pressable>
              </View>

              <TextInput
                value={bgDraft.model}
                onChangeText={(model) => setBgDraft((prev) => ({ ...prev, model }))}
                placeholder="轻量模型 ID（如 deepseek-chat / gpt-4.1-mini）"
                placeholderTextColor={palette.mutedFg}
                autoCapitalize="none"
                autoCorrect={false}
                style={[
                  styles.input,
                  { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                ]}
              />

              {bgMsg ? (
                <Text
                  style={[
                    styles.feedbackText,
                    { color: bgMsg.kind === "ok" ? palette.success : palette.danger },
                  ]}
                >
                  {bgMsg.text}
                </Text>
              ) : null}

              <View style={styles.inlineRow}>
                <Pressable
                  disabled={bgBusy}
                  onPress={() => void saveBgLlm(true)}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flex,
                    { backgroundColor: palette.fg, opacity: bgBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  {bgBusy ? (
                    <ActivityIndicator size="small" color={palette.bg} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: palette.bg }]}>测试并保存</Text>
                  )}
                </Pressable>
                <Pressable
                  disabled={bgBusy}
                  onPress={() => void saveBgLlm(false)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flex,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: palette.fg }]}>跳过测试保存</Text>
                </Pressable>
              </View>

              {keys.memory_llm || localLlm?.background ? (
                <Pressable
                  disabled={bgBusy}
                  onPress={clearBgLlm}
                  style={[styles.dangerBtn, { borderColor: palette.border }]}
                >
                  <Trash2 size={15} color={palette.danger} />
                  <Text style={[styles.dangerBtnText, { color: palette.danger }]}>清除后台模型</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Card 3: Fish Audio TTS */}
        <View style={[styles.card, { borderColor: palette.border }]}>
          <Pressable
            onPress={() => toggle("tts")}
            style={({ pressed }) => [
              styles.cardHeader,
              { backgroundColor: pressed ? palette.muted : palette.bg },
            ]}
          >
            <View style={styles.cardHeaderBody}>
              <Text style={[styles.rowTitle, { color: palette.fg }]}>
                {copy.settings.ownKeys.ttsTitle}
              </Text>
              <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                {ttsSummary}
              </Text>
            </View>
            {expanded === "tts" ? (
              <ChevronUp size={18} color={palette.mutedFg} />
            ) : (
              <ChevronDown size={18} color={palette.mutedFg} />
            )}
          </Pressable>

          {expanded === "tts" ? (
            <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>
                  {copy.settings.ownKeys.ttsModel}
                </Text>
                <View style={styles.chipRow}>
                  {FISH_AUDIO_MODELS.map((m) => {
                    const selected = ttsModel === m;
                    return (
                      <Pressable
                        key={m}
                        onPress={() => setTtsModel(m)}
                        style={[
                          styles.chip,
                          {
                            backgroundColor: selected ? palette.fg : palette.muted,
                            borderColor: selected ? palette.fg : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.bg : palette.fg },
                          ]}
                        >
                          {copy.settings.ownKeys.ttsModels[m]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>Fish Audio API Key</Text>
                <View
                  style={[
                    styles.secretRow,
                    { backgroundColor: palette.muted, borderColor: palette.border },
                  ]}
                >
                  <TextInput
                    value={ttsKey}
                    onChangeText={(v) => {
                      setTtsKey(v);
                      setTtsMsg(null);
                    }}
                    placeholder="填写 Fish Audio API Key"
                    placeholderTextColor={palette.mutedFg}
                    secureTextEntry={!ttsShowKey}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.secretInput, { color: palette.fg }]}
                  />
                  <Pressable onPress={() => setTtsShowKey((v) => !v)} style={styles.eyeBtn}>
                    {ttsShowKey ? (
                      <EyeOff size={18} color={palette.mutedFg} />
                    ) : (
                      <Eye size={18} color={palette.mutedFg} />
                    )}
                  </Pressable>
                </View>
              </View>

              {ttsMsg ? (
                <Text
                  style={[
                    styles.feedbackText,
                    { color: ttsMsg.kind === "ok" ? palette.success : palette.danger },
                  ]}
                >
                  {ttsMsg.text}
                </Text>
              ) : null}

              <View style={styles.inlineRow}>
                <Pressable
                  disabled={ttsBusy}
                  onPress={() => void saveTts(true)}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flex,
                    { backgroundColor: palette.fg, opacity: ttsBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  {ttsBusy ? (
                    <ActivityIndicator size="small" color={palette.bg} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: palette.bg }]}>测试并保存</Text>
                  )}
                </Pressable>
                <Pressable
                  disabled={ttsBusy}
                  onPress={() => void saveTts(false)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flex,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: palette.fg }]}>跳过测试保存</Text>
                </Pressable>
              </View>

              {keys.tts ? (
                <Pressable
                  disabled={ttsBusy}
                  onPress={() => {
                    forgetOwnKey(userId, "tts");
                    setTtsKey("");
                    syncKeys();
                    setTtsMsg({ kind: "ok", text: "已删除语音合成密钥。" });
                  }}
                  style={[styles.dangerBtn, { borderColor: palette.border }]}
                >
                  <Trash2 size={15} color={palette.danger} />
                  <Text style={[styles.dangerBtnText, { color: palette.danger }]}>删除语音合成密钥</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Card 4: STT */}
        <View style={[styles.card, { borderColor: palette.border }]}>
          <Pressable
            onPress={() => toggle("stt")}
            style={({ pressed }) => [
              styles.cardHeader,
              { backgroundColor: pressed ? palette.muted : palette.bg },
            ]}
          >
            <View style={styles.cardHeaderBody}>
              <Text style={[styles.rowTitle, { color: palette.fg }]}>
                {copy.settings.ownKeys.sttTitle}
              </Text>
              <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                {sttSummary}
              </Text>
            </View>
            {expanded === "stt" ? (
              <ChevronUp size={18} color={palette.mutedFg} />
            ) : (
              <ChevronDown size={18} color={palette.mutedFg} />
            )}
          </Pressable>

          {expanded === "stt" ? (
            <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>
                  {copy.settings.ownKeys.sttProvider}
                </Text>
                <View style={styles.chipRow}>
                  {([...STT_PROVIDERS].reverse() as SttProvider[]).map((prov) => {
                    const selected = sttProvider === prov;
                    return (
                      <Pressable
                        key={prov}
                        onPress={() => setSttProvider(prov)}
                        style={[
                          styles.chip,
                          styles.flex,
                          {
                            backgroundColor: selected ? palette.fg : palette.muted,
                            borderColor: selected ? palette.fg : palette.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            { color: selected ? palette.bg : palette.fg },
                          ]}
                        >
                          {copy.settings.ownKeys.sttProviders[prov]}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.fieldBlock}>
                <Text style={[styles.fieldLabel, { color: palette.fg }]}>API Key</Text>
                <View
                  style={[
                    styles.secretRow,
                    { backgroundColor: palette.muted, borderColor: palette.border },
                  ]}
                >
                  <TextInput
                    value={sttKey}
                    onChangeText={(v) => {
                      setSttKey(v);
                      setSttMsg(null);
                    }}
                    placeholder={
                      sttProvider === "bailian"
                        ? "填写阿里云百炼 DashScope Key"
                        : "填写 Soniox API Key"
                    }
                    placeholderTextColor={palette.mutedFg}
                    secureTextEntry={!sttShowKey}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.secretInput, { color: palette.fg }]}
                  />
                  <Pressable onPress={() => setSttShowKey((v) => !v)} style={styles.eyeBtn}>
                    {sttShowKey ? (
                      <EyeOff size={18} color={palette.mutedFg} />
                    ) : (
                      <Eye size={18} color={palette.mutedFg} />
                    )}
                  </Pressable>
                </View>
              </View>

              {sttMsg ? (
                <Text
                  style={[
                    styles.feedbackText,
                    { color: sttMsg.kind === "ok" ? palette.success : palette.danger },
                  ]}
                >
                  {sttMsg.text}
                </Text>
              ) : null}

              <View style={styles.inlineRow}>
                <Pressable
                  disabled={sttBusy}
                  onPress={() => void saveStt(true)}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flex,
                    { backgroundColor: palette.fg, opacity: sttBusy ? 0.5 : pressed ? 0.85 : 1 },
                  ]}
                >
                  {sttBusy ? (
                    <ActivityIndicator size="small" color={palette.bg} />
                  ) : (
                    <Text style={[styles.primaryBtnText, { color: palette.bg }]}>测试并保存</Text>
                  )}
                </Pressable>
                <Pressable
                  disabled={sttBusy}
                  onPress={() => void saveStt(false)}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    styles.flex,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: palette.fg }]}>跳过测试保存</Text>
                </Pressable>
              </View>

              {keys.stt ? (
                <Pressable
                  disabled={sttBusy}
                  onPress={() => {
                    forgetOwnKey(userId, "stt");
                    setSttKey("");
                    syncKeys();
                    setSttMsg({ kind: "ok", text: "已删除语音识别密钥。" });
                  }}
                  style={[styles.dangerBtn, { borderColor: palette.border }]}
                >
                  <Trash2 size={15} color={palette.danger} />
                  <Text style={[styles.dangerBtnText, { color: palette.danger }]}>删除语音识别密钥</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Card 5: Image Generation */}
        {isLocal ? (
          <View style={[styles.card, { borderColor: palette.border }]}>
            <View style={styles.infoRow}>
              <View style={styles.cardHeaderBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>
                  {copy.settings.ownKeys.imageTitle}
                </Text>
                <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                  照片生图功能在纯本地模式下暂未开启，可切换至自托管服务器模式使用
                </Text>
              </View>
            </View>
          </View>
        ) : (
          <View style={[styles.card, { borderColor: palette.border }]}>
            <Pressable
              onPress={() => toggle("image")}
              style={({ pressed }) => [
                styles.cardHeader,
                { backgroundColor: pressed ? palette.muted : palette.bg },
              ]}
            >
              <View style={styles.cardHeaderBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>
                  {copy.settings.ownKeys.imageTitle}
                </Text>
                <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                  {imgSummary}
                </Text>
              </View>
              {expanded === "image" ? (
                <ChevronUp size={18} color={palette.mutedFg} />
              ) : (
                <ChevronDown size={18} color={palette.mutedFg} />
              )}
            </Pressable>

            {expanded === "image" ? (
              <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
                <View style={styles.fieldBlock}>
                  <Text style={[styles.fieldLabel, { color: palette.fg }]}>
                    {copy.settings.ownKeys.imageFormat}
                  </Text>
                  <View style={styles.chipRow}>
                    {IMAGE_FORMATS.map((fmt) => {
                      const selected = imgFormat === fmt;
                      return (
                        <Pressable
                          key={fmt}
                          onPress={() => {
                            setImgFormat(fmt);
                            if (fmt === "novelai" && !imgBaseUrl.trim()) {
                              setImgBaseUrl(DEFAULT_IMAGE_BASE_URL);
                            }
                          }}
                          style={[
                            styles.chip,
                            styles.flex,
                            {
                              backgroundColor: selected ? palette.fg : palette.muted,
                              borderColor: selected ? palette.fg : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.chipText,
                              { color: selected ? palette.bg : palette.fg },
                            ]}
                          >
                            {copy.admin.config.imageFormats[fmt]}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <TextInput
                  value={imgBaseUrl}
                  onChangeText={setImgBaseUrl}
                  placeholder={DEFAULT_IMAGE_BASE_URL}
                  placeholderTextColor={palette.mutedFg}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    styles.input,
                    { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                  ]}
                />

                <View
                  style={[
                    styles.secretRow,
                    { backgroundColor: palette.muted, borderColor: palette.border },
                  ]}
                >
                  <TextInput
                    value={imgKey}
                    onChangeText={setImgKey}
                    placeholder="API Key"
                    placeholderTextColor={palette.mutedFg}
                    secureTextEntry={!imgShowKey}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.secretInput, { color: palette.fg }]}
                  />
                  <Pressable onPress={() => setImgShowKey((v) => !v)} style={styles.eyeBtn}>
                    {imgShowKey ? (
                      <EyeOff size={18} color={palette.mutedFg} />
                    ) : (
                      <Eye size={18} color={palette.mutedFg} />
                    )}
                  </Pressable>
                </View>

                {imgFormat === "novelai" ? (
                  <View style={styles.chipRow}>
                    {IMAGE_MODELS.map((m) => {
                      const selected = imgModel === m;
                      return (
                        <Pressable
                          key={m}
                          onPress={() => setImgModel(m)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: selected ? palette.fg : palette.muted,
                              borderColor: selected ? palette.fg : palette.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.chipText,
                              { color: selected ? palette.bg : palette.fg },
                            ]}
                          >
                            {copy.admin.config.imageModels[m] ?? m}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                <TextInput
                  value={imgModel}
                  onChangeText={setImgModel}
                  placeholder="生图模型名"
                  placeholderTextColor={palette.mutedFg}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[
                    styles.input,
                    { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
                  ]}
                />

                {imgMsg ? (
                  <Text
                    style={[
                      styles.feedbackText,
                      { color: imgMsg.kind === "ok" ? palette.success : palette.danger },
                    ]}
                  >
                    {imgMsg.text}
                  </Text>
                ) : null}

                <View style={styles.inlineRow}>
                  <Pressable
                    disabled={imgBusy}
                    onPress={() => void saveImage(true)}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      styles.flex,
                      { backgroundColor: palette.fg, opacity: imgBusy ? 0.5 : pressed ? 0.85 : 1 },
                    ]}
                  >
                    {imgBusy ? (
                      <ActivityIndicator size="small" color={palette.bg} />
                    ) : (
                      <Text style={[styles.primaryBtnText, { color: palette.bg }]}>测试并保存</Text>
                    )}
                  </Pressable>
                  <Pressable
                    disabled={imgBusy}
                    onPress={() => void saveImage(false)}
                    style={({ pressed }) => [
                      styles.outlineBtn,
                      styles.flex,
                      {
                        borderColor: palette.border,
                        backgroundColor: pressed ? palette.muted : palette.bg,
                      },
                    ]}
                  >
                    <Text style={[styles.outlineBtnText, { color: palette.fg }]}>跳过测试保存</Text>
                  </Pressable>
                </View>

                {keys.image ? (
                  <Pressable
                    disabled={imgBusy}
                    onPress={() => {
                      forgetOwnKey(userId, "image");
                      setImgKey("");
                      syncKeys();
                      setImgMsg({ kind: "ok", text: "已删除生图密钥。" });
                    }}
                    style={[styles.dangerBtn, { borderColor: palette.border }]}
                  >
                    <Trash2 size={15} color={palette.danger} />
                    <Text style={[styles.dangerBtnText, { color: palette.danger }]}>删除生图密钥</Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

// ============================================================================
// 8. Sign-In & Data Section
// ============================================================================
function SignInSection({ palette }: { palette: Palette }) {
  const router = useRouter();
  const appMode = getAppMode();
  const origin = getActiveServerOrigin();
  const savedOrigins = getBootState().savedOrigins.filter((item) => item !== origin);

  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(appMode === "remote");
  const [busy, setBusy] = useState(false);

  // Local optional asset source URL
  const [assetSourceUrl, setAssetSourceUrl] = useState(
    () => getLocalLlmSettings()?.assetSourceUrl ?? "",
  );
  const [assetFeedback, setAssetFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

  const loadAccount = useCallback(async () => {
    if (appMode !== "remote") return;
    try {
      setAccount(await getAccount());
    } finally {
      setLoading(false);
    }
  }, [appMode]);

  useFocusEffect(
    useCallback(() => {
      void loadAccount();
    }, [loadAccount]),
  );

  const handleSaveAssetSource = useCallback(() => {
    setAssetFeedback(null);
    const prev = getLocalLlmSettings();
    if (!prev) {
      setAssetFeedback({
        kind: "err",
        text: "请先在「自带密钥」中保存主对话模型后再保存资源源地址。",
      });
      return;
    }
    const trimmed = assetSourceUrl.trim();
    if (!trimmed) {
      saveLocalLlmSettings({ ...prev, assetSourceUrl: null });
      setAssetFeedback({ kind: "ok", text: "已清除扩展静态资源源地址。" });
      return;
    }
    const checked = normalizeLlmBaseUrl(trimmed);
    if (!checked.ok) {
      setAssetFeedback({ kind: "err", text: checked.reason });
      return;
    }
    saveLocalLlmSettings({ ...prev, assetSourceUrl: checked.url });
    setAssetSourceUrl(checked.url);
    setAssetFeedback({ kind: "ok", text: "扩展静态资源源地址已保存。" });
  }, [assetSourceUrl]);

  const handleWipeLocalData = useCallback(() => {
    Alert.alert(
      "清空本机全部数据？",
      "将彻底清空本机 SQLite 中的全部对话、记忆、制作人档案与玩法记录，无法恢复。自带 API 密钥也会从本机清除。",
      [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: "确认清空",
          style: "destructive",
          onPress: () => {
            void (async () => {
              if (busy) return;
              setBusy(true);
              try {
                const res = await api("/api/account/delete", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({ confirm: true }),
                });
                if (!res.ok) {
                  const errBody = await res.json().catch(() => null);
                  throw new Error(errBody?.detail ?? `清空失败（${res.status}）`);
                }
                clearLocalLlmSettings();
                forgetOwnKeys(LOCAL_USER_ID);
                try {
                  localStorage.clear();
                } catch {
                  // Ignore storage clear errors.
                }
                await clearPrivateMediaCache().catch(() => {});
                emitAppEvent("appearance");
                emitAppEvent("own-keys");
                emitAppEvent("rewards");
                emitAppEvent("achievements");
                emitAppEvent("profile");
                emitAppEvent("conversations");
                emitAppEvent("account");
                bumpRuntimeEpoch();
                router.replace("/");
              } catch (e) {
                Alert.alert(
                  "清空失败",
                  e instanceof Error ? e.message : "请稍后再试",
                );
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  }, [busy, router]);

  const handleSwitchOrigin = useCallback(
    (nextOrigin: string) => {
      Alert.alert(
        "切换服务器",
        `将清除当前服务器的本地私有媒体缓存并重载应用，切换到：\n${nextOrigin}`,
        [
          { text: copy.common.cancel, style: "cancel" },
          {
            text: "切换并重载",
            onPress: () => {
              void (async () => {
                if (busy) return;
                setBusy(true);
                try {
                  await clearPrivateMediaCache(account?.id).catch(() => {});
                  await setActiveServerOrigin(nextOrigin);
                  await reloadAppForContextSwitch().catch(() => {});
                } finally {
                  setBusy(false);
                }
              })();
            },
          },
        ],
      );
    },
    [account?.id, busy],
  );

  const handleSwitchToLocal = useCallback(() => {
    Alert.alert(
      "切回纯本地独立模式",
      "将退出当前自托管服务器视图，切回本机内置的 29 位角色与本地对话库（服务器数据不受影响）。",
      [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: "切回本地模式",
          onPress: () => {
            void (async () => {
              if (busy) return;
              setBusy(true);
              try {
                await switchAppModeWithReset("local");
                router.replace("/");
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  }, [busy, router]);

  const handleLogout = useCallback(
    (everywhere: boolean) => {
      Alert.alert(
        everywhere ? copy.settings.signOut.everywhereTitle : copy.settings.signOut.title,
        everywhere
          ? mobileMessages.settings.signOut.everywhereHint
          : "退出后将清除本设备上的当前登录令牌与本地私有媒体缓存。",
        [
          { text: copy.common.cancel, style: "cancel" },
          {
            text: everywhere ? copy.settings.signOut.everywhere : copy.settings.signOut.button,
            style: "destructive",
            onPress: () => {
              void (async () => {
                if (busy) return;
                setBusy(true);
                try {
                  if (everywhere) {
                    await logoutEverywhere(account?.id).catch(() => {});
                  } else {
                    await logout(account?.id).catch(() => {});
                  }
                  await setActiveBearerToken(null);
                  await clearPrivateMediaCache(account?.id).catch(() => {});
                  router.replace("/login");
                } finally {
                  setBusy(false);
                }
              })();
            },
          },
        ],
      );
    },
    [account?.id, busy, router],
  );

  const handleDeleteRemoteAccount = useCallback(() => {
    if (!account) return;
    Alert.alert(
      copy.settings.deleteAccount.confirmTitle,
      mobileMessages.settings.deleteAccount.confirmHint,
      [
        { text: copy.common.cancel, style: "cancel" },
        {
          text: copy.settings.deleteAccount.exportFirst,
          onPress: () => router.push("/settings/data-package"),
        },
        {
          text: copy.settings.deleteAccount.confirm,
          style: "destructive",
          onPress: () => {
            void (async () => {
              if (busy) return;
              setBusy(true);
              try {
                await deleteAccount(account.id);
                await setActiveBearerToken(null);
                await clearPrivateMediaCache(account.id).catch(() => {});
                router.replace("/login");
              } catch (e) {
                Alert.alert("删除失败", e instanceof Error ? e.message : "请稍后再试");
              } finally {
                setBusy(false);
              }
            })();
          },
        },
      ],
    );
  }, [account, busy, router]);

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      {/* Section 1: Mode & Server */}
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionHeading, { color: palette.fg }]}>运行模式与服务器</Text>

        {appMode === "local" ? (
          <>
            <View style={[styles.card, { borderColor: palette.border }]}>
              <View style={styles.infoRow}>
                <Smartphone size={20} color={palette.mutedFg} />
                <View style={styles.cardHeaderBody}>
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>
                    纯本地独立模式 · 29 位角色内置
                  </Text>
                  <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                    对话记录、制作人档案与密钥均保存在本机。
                  </Text>
                </View>
              </View>

              <Pressable
                onPress={() => router.push("/server")}
                style={({ pressed }) => [
                  styles.actionRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <View style={styles.inlineIconTitle}>
                  <Server size={18} color={palette.mutedFg} />
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>连接自托管服务器</Text>
                </View>
                <ChevronRight size={16} color={palette.mutedFg} />
              </Pressable>
            </View>

            {/* Optional external asset source */}
            <View style={[styles.card, { borderColor: palette.border }]}>
              <View style={styles.infoRow}>
                <FolderSync size={20} color={palette.mutedFg} />
                <View style={styles.cardHeaderBody}>
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>
                    扩展静态资源源 URL（可选）
                  </Text>
                  <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                    用于同步剧情库、立绘或语音扩展包地址。
                  </Text>
                </View>
              </View>
              <View style={[styles.cardBody, { borderTopColor: palette.border }]}>
                <TextInput
                  value={assetSourceUrl}
                  onChangeText={(t) => {
                    setAssetSourceUrl(t);
                    setAssetFeedback(null);
                  }}
                  placeholder="https://assets.example.com（留空不设置）"
                  placeholderTextColor={palette.mutedFg}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    styles.input,
                    {
                      backgroundColor: palette.muted,
                      color: palette.fg,
                      borderColor: palette.border,
                    },
                  ]}
                />
                {assetFeedback ? (
                  <Text
                    style={[
                      styles.feedbackText,
                      { color: assetFeedback.kind === "ok" ? palette.success : palette.danger },
                    ]}
                  >
                    {assetFeedback.text}
                  </Text>
                ) : null}
                <Pressable
                  onPress={handleSaveAssetSource}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <Text style={[styles.outlineBtnText, { color: palette.fg }]}>保存资源源地址</Text>
                </Pressable>
              </View>
            </View>
          </>
        ) : (
          <>
            {/* Remote Account Info */}
            <View style={[styles.card, { borderColor: palette.border }]}>
              <View style={styles.infoRow}>
                <User size={20} color={palette.mutedFg} />
                <View style={styles.cardHeaderBody}>
                  {loading ? (
                    <ActivityIndicator size="small" color={palette.fg} />
                  ) : (
                    <>
                      <Text style={[styles.rowTitle, { color: palette.fg }]}>
                        {account?.name ?? "已登录用户"}
                      </Text>
                      <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                        {account && account.sign_in_methods.length > 0
                          ? account.sign_in_methods
                              .map((m) => `${PROVIDER_LABELS[m.provider]}（${m.display_name}）`)
                              .join("、")
                          : "开发登录"}
                      </Text>
                    </>
                  )}
                </View>
              </View>

              {account && account.sign_in_methods.length > 1
                ? account.sign_in_methods.map((method) => (
                    <View
                      key={method.provider}
                      style={[
                        styles.actionRow,
                        {
                          borderTopWidth: StyleSheet.hairlineWidth,
                          borderTopColor: palette.border,
                        },
                      ]}
                    >
                      <Text style={[styles.hintText, { color: palette.fg }]}>
                        {PROVIDER_LABELS[method.provider]} · {method.display_name}
                      </Text>
                      <Pressable
                        onPress={() => {
                          Alert.alert(
                            copy.settings.signIn.unlinkLabel(PROVIDER_LABELS[method.provider]),
                            "解绑后将不能再使用该身份登录此账号。",
                            [
                              { text: copy.common.cancel, style: "cancel" },
                              {
                                text: copy.settings.signIn.unlink,
                                style: "destructive",
                                onPress: () => {
                                  void unlinkSignInMethod(method.provider)
                                    .then(() => loadAccount())
                                    .catch((e) =>
                                      Alert.alert(
                                        "解绑失败",
                                        e instanceof Error ? e.message : "请重试",
                                      ),
                                    );
                                },
                              },
                            ],
                          );
                        }}
                      >
                        <Text style={[styles.chipText, { color: palette.danger }]}>
                          {copy.settings.signIn.unlink}
                        </Text>
                      </Pressable>
                    </View>
                  ))
                : null}
            </View>

            {/* Server Switch Card */}
            <View style={[styles.card, { borderColor: palette.border }]}>
              <View style={styles.infoRow}>
                <Server size={20} color={palette.mutedFg} />
                <View style={styles.cardHeaderBody}>
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>当前服务器</Text>
                  <Text style={[styles.hintText, { color: palette.mutedFg }]} numberOfLines={1}>
                    {origin ?? "未配置"}
                  </Text>
                </View>
              </View>

              <Pressable
                disabled={busy}
                onPress={() => router.push("/server")}
                style={({ pressed }) => [
                  styles.actionRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <Text style={[styles.rowTitle, { color: palette.fg }]}>连接或切换其他服务器</Text>
                <ChevronRight size={16} color={palette.mutedFg} />
              </Pressable>

              {savedOrigins.map((saved) => (
                <Pressable
                  key={saved}
                  disabled={busy}
                  onPress={() => handleSwitchOrigin(saved)}
                  style={({ pressed }) => [
                    styles.actionRow,
                    {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                    },
                  ]}
                >
                  <View style={styles.cardHeaderBody}>
                    <Text style={[styles.rowTitle, { color: palette.fg }]} numberOfLines={1}>
                      {saved}
                    </Text>
                    <Text style={[styles.hintText, { color: palette.mutedFg }]}>点击切换并重载</Text>
                  </View>
                  <ChevronRight size={16} color={palette.mutedFg} />
                </Pressable>
              ))}

              <Pressable
                disabled={busy}
                onPress={handleSwitchToLocal}
                style={({ pressed }) => [
                  styles.actionRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <View style={styles.inlineIconTitle}>
                  <Smartphone size={18} color={palette.mutedFg} />
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>切回纯本地独立模式</Text>
                </View>
                <ChevronRight size={16} color={palette.mutedFg} />
              </Pressable>
            </View>

            {/* Sign out controls */}
            <View style={[styles.card, { borderColor: palette.border }]}>
              <Pressable
                disabled={busy}
                onPress={() => handleLogout(false)}
                style={({ pressed }) => [
                  styles.actionRow,
                  { backgroundColor: pressed ? palette.muted : palette.bg },
                ]}
              >
                <View style={styles.inlineIconTitle}>
                  <LogOut size={18} color={palette.fg} />
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>
                    {copy.settings.signOut.button}
                  </Text>
                </View>
              </Pressable>
              <Pressable
                disabled={busy}
                onPress={() => handleLogout(true)}
                style={({ pressed }) => [
                  styles.actionRow,
                  {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <Text style={[styles.rowTitle, { color: palette.fg }]}>
                  {copy.settings.signOut.everywhere}
                </Text>
              </Pressable>
            </View>
          </>
        )}
      </View>

      {/* Danger Zone */}
      <View
        style={[
          styles.sectionBlock,
          { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border, paddingTop: 18 },
        ]}
      >
        <Text style={[styles.sectionHeading, { color: palette.danger }]}>危险操作</Text>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          {appMode === "local"
            ? "清空本机 SQLite 中的全部对话、记忆、档案、好感度与玩法数据，操作不可恢复。"
            : copy.settings.deleteAccount.hint}
        </Text>
        <Pressable
          disabled={busy}
          onPress={appMode === "local" ? handleWipeLocalData : handleDeleteRemoteAccount}
          style={({ pressed }) => [
            styles.dangerSolidBtn,
            { backgroundColor: palette.danger, opacity: busy ? 0.5 : pressed ? 0.85 : 1 },
          ]}
        >
          {busy ? (
            <ActivityIndicator size="small" color="#ffffff" />
          ) : (
            <Text style={styles.dangerSolidText}>
              {appMode === "local" ? "清空本机全部数据" : copy.settings.deleteAccount.start}
            </Text>
          )}
        </Pressable>
      </View>
    </ScrollView>
  );
}

// ============================================================================
// 9. Data Package Section
// ============================================================================
function DataPackageSection({ palette }: { palette: Palette }) {
  const appMode = getAppMode();
  const origin = getActiveServerOrigin();
  const [selected, setSelected] = useState<string[]>([
    "conversations",
    "photos",
    "memories",
    "profile",
    "cycles",
    "letters",
  ]);
  const [checking, setChecking] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const toggleItem = useCallback((key: string) => {
    setSelected((prev) => {
      if (prev.includes(key)) {
        const next = prev.filter((k) => k !== key);
        return key === "conversations" ? next.filter((k) => k !== "photos") : next;
      }
      return [...prev, key];
    });
  }, []);

  const handleCheckExport = useCallback(async () => {
    if (checking || selected.length === 0) return;
    setChecking(true);
    setStatusMsg(null);
    try {
      await checkDataPackageExport(selected);
      setStatusMsg({
        kind: "ok",
        text: "服务器已就绪，可以导出数据包。点击下方按钮可在系统浏览器中打开导出与导入页面。",
      });
    } catch (e) {
      setStatusMsg({
        kind: "err",
        text: e instanceof Error ? e.message : "暂时无法导出数据包",
      });
    } finally {
      setChecking(false);
    }
  }, [checking, selected]);

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.sectionBlock}>
        <Text style={[styles.sectionHeading, { color: palette.fg }]}>数据包包含的 6 类数据</Text>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          {copy.settings.dataPackage.exportHint}
        </Text>

        <View style={[styles.card, { borderColor: palette.border }]}>
          {DATA_PACKAGE_ITEMS.map((item, idx) => {
            const isPhotosDisabled = item.key === "photos" && !selected.includes("conversations");
            const checked = !isPhotosDisabled && selected.includes(item.key);
            return (
              <Pressable
                key={item.key}
                disabled={appMode === "local" || isPhotosDisabled}
                onPress={() => toggleItem(item.key)}
                style={[
                  styles.pkgRow,
                  idx > 0 && {
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: palette.border,
                  },
                  isPhotosDisabled && { opacity: 0.45 },
                ]}
              >
                <View style={styles.cardHeaderBody}>
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>{item.label}</Text>
                  <Text style={[styles.hintText, { color: palette.mutedFg }]}>{item.desc}</Text>
                </View>
                {appMode === "remote" ? (
                  <View
                    style={[
                      styles.checkbox,
                      {
                        borderColor: checked ? palette.fg : palette.border,
                        backgroundColor: checked ? palette.fg : "transparent",
                      },
                    ]}
                  >
                    {checked ? <Check size={13} color={palette.bg} /> : null}
                  </View>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      {appMode === "remote" ? (
        <View style={styles.sectionBlock}>
          {statusMsg ? (
            <Text
              style={[
                styles.feedbackText,
                { color: statusMsg.kind === "ok" ? palette.success : palette.danger },
              ]}
            >
              {statusMsg.text}
            </Text>
          ) : null}

          <Pressable
            disabled={checking || selected.length === 0}
            onPress={() => void handleCheckExport()}
            style={({ pressed }) => [
              styles.primaryBtn,
              {
                backgroundColor: palette.fg,
                opacity: checking || selected.length === 0 ? 0.45 : pressed ? 0.85 : 1,
              },
            ]}
          >
            {checking ? (
              <ActivityIndicator size="small" color={palette.bg} />
            ) : (
              <Text style={[styles.primaryBtnText, { color: palette.bg }]}>检查导出状态</Text>
            )}
          </Pressable>

          {origin ? (
            <Pressable
              onPress={() =>
                void WebBrowser.openBrowserAsync(`${origin}/settings/data-package`).catch(() => {})
              }
              style={({ pressed }) => [
                styles.outlineBtn,
                {
                  borderColor: palette.border,
                  backgroundColor: pressed ? palette.muted : palette.bg,
                },
              ]}
            >
              <Text style={[styles.outlineBtnText, { color: palette.fg }]}>
                在浏览器中下载 / 导入数据包
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <View style={[styles.noticeCard, { backgroundColor: palette.muted }]}>
          <Package size={20} color={palette.mutedFg} />
          <View style={styles.cardHeaderBody}>
            <Text style={[styles.rowTitle, { color: palette.fg }]}>离线数据包迁移即将推出</Text>
            <Text style={[styles.hintText, { color: palette.mutedFg }]}>
              纯本地独立模式下，你的对话、档案与玩法记录已安全保存在本机 SQLite 数据库中。后续版本将支持离线 `.eidolonpkg` 导出导入，以及与自托管服务器之间的无缝云端同步迁移。
            </Text>
          </View>
        </View>
      )}
    </ScrollView>
  );
}

// ============================================================================
// 10. About Section
// ============================================================================
function AboutSection({ palette }: { palette: Palette }) {
  const appMode = getAppMode();
  const appVersion = Constants.expoConfig?.version ?? "0.2.0";
  const [docModal, setDocModal] = useState<"privacy" | "terms" | null>(null);

  return (
    <ScrollView contentContainerStyle={styles.aboutContent}>
      <View style={styles.aboutHero}>
        <Text style={[styles.aboutAppName, { color: palette.fg }]}>{copy.app.name}</Text>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          Eidolon-SC Mobile · v{appVersion} ·{" "}
          {appMode === "local" ? "纯本地独立模式" : "自托管服务器模式"}
        </Text>
        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
          支持零后端纯本地直连运行（29 位 283 事务所偶像内置）与连接自托管后端双模式自由切换。
        </Text>
      </View>

      <View
        style={[
          styles.aboutList,
          { borderTopColor: palette.border, borderBottomColor: palette.border },
        ]}
      >
        <Pressable
          onPress={() => void Linking.openURL(GITHUB_REPO_URL).catch(() => {})}
          style={({ pressed }) => [
            styles.aboutRow,
            { backgroundColor: pressed ? palette.muted : palette.bg },
          ]}
        >
          <Text style={[styles.rowTitle, { color: palette.fg }]}>
            {copy.settings.about.repository}
          </Text>
          <ExternalLink size={16} color={palette.mutedFg} />
        </Pressable>

        <Pressable
          onPress={() => setDocModal("privacy")}
          style={({ pressed }) => [
            styles.aboutRow,
            {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: palette.border,
              backgroundColor: pressed ? palette.muted : palette.bg,
            },
          ]}
        >
          <Text style={[styles.rowTitle, { color: palette.fg }]}>
            {copy.settings.about.privacy}
          </Text>
          <ChevronRight size={16} color={palette.mutedFg} />
        </Pressable>

        <Pressable
          onPress={() => setDocModal("terms")}
          style={({ pressed }) => [
            styles.aboutRow,
            {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: palette.border,
              backgroundColor: pressed ? palette.muted : palette.bg,
            },
          ]}
        >
          <Text style={[styles.rowTitle, { color: palette.fg }]}>
            {copy.settings.about.terms}
          </Text>
          <ChevronRight size={16} color={palette.mutedFg} />
        </Pressable>
      </View>

      <Text style={[styles.aboutDisclaimer, { color: palette.mutedFg }]}>
        {copy.settings.about.disclaimer}
      </Text>

      <Modal
        visible={docModal !== null}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setDocModal(null)}
      >
        <SafeAreaView style={[styles.safe, { backgroundColor: palette.bg }]}>
          <View style={[styles.header, { borderBottomColor: palette.border }]}>
            <Text style={[styles.headerTitle, { color: palette.fg }]}>
              {docModal === "privacy" ? mobileMessages.privacy.title : mobileMessages.terms.title}
            </Text>
            <Pressable onPress={() => setDocModal(null)} style={styles.backBtn}>
              <X size={20} color={palette.fg} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.content}>
            {docModal === "privacy" ? (
              <>
                {mobileMessages.privacy.sections.map((section) => (
                  <View key={section.title} style={styles.docSection}>
                    <Text style={[styles.sectionHeading, { color: palette.fg }]}>
                      {section.title}
                    </Text>
                    {section.items.map((item) => (
                      <View key={item.term} style={styles.docItem}>
                        <Text style={[styles.fieldLabel, { color: palette.fg }]}>{item.term}</Text>
                        <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                          {item.text.replace("{qweather}", "和风天气")}
                        </Text>
                      </View>
                    ))}
                    {section.notes.map((note, idx) => (
                      <Text key={idx} style={[styles.hintText, { color: palette.mutedFg }]}>
                        {note}
                      </Text>
                    ))}
                  </View>
                ))}
                <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                  {mobileMessages.privacy.lastUpdated}
                </Text>
              </>
            ) : docModal === "terms" ? (
              <>
                {mobileMessages.terms.items.map((item) => (
                  <View key={item.term} style={styles.docItem}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>{item.term}</Text>
                    <Text style={[styles.hintText, { color: palette.mutedFg }]}>{item.text}</Text>
                  </View>
                ))}
                <Text style={[styles.hintText, { color: palette.mutedFg }]}>
                  {mobileMessages.terms.lastUpdated}
                </Text>
              </>
            ) : null}
          </ScrollView>
        </SafeAreaView>
      </Modal>
    </ScrollView>
  );
}

// ============================================================================
// Root Screen for `/settings/[category]`
// ============================================================================
export default function SettingsCategoryScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const params = useLocalSearchParams<{ category?: string | string[] }>();
  const rawCategory = Array.isArray(params.category) ? params.category[0] : params.category;

  const [userId, setUserId] = useState<string>(LOCAL_USER_ID);
  const [accountReady, setAccountReady] = useState<boolean>(() => getAppMode() === "local");
  const [headerAction, setHeaderAction] = useState<{
    label: string;
    onPress: () => void;
    danger?: boolean;
  } | null>(null);

  const palette: Palette = useMemo(
    () => ({
      bg: isDark ? "#0a0a0a" : "#ffffff",
      fg: isDark ? "#fafafa" : "#0a0a0a",
      muted: isDark ? "#262626" : "#f5f5f5",
      mutedFg: isDark ? "#a1a1a1" : "#696969",
      border: isDark ? "#262626" : "#e5e5e5",
      danger: "#c8283c",
      success: isDark ? "#4ade80" : "#15803d",
      mode: isDark ? "dark" : "light",
    }),
    [isDark],
  );

  useEffect(() => {
    if (!isValidCategory(rawCategory)) {
      router.replace("/(tabs)/settings");
      return;
    }
    if (getAppMode() === "remote") {
      let cancelled = false;
      void getAccount()
        .then((acc) => {
          if (!cancelled) setUserId(acc.id);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setAccountReady(true);
        });
      return () => {
        cancelled = true;
      };
    }
    setUserId(LOCAL_USER_ID);
    setAccountReady(true);
  }, [rawCategory, router]);

  if (!isValidCategory(rawCategory)) {
    return null;
  }

  const title = copy.settings.categories[rawCategory];

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: palette.bg }]}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <Pressable
          onPress={() => router.back()}
          accessibilityRole="button"
          accessibilityLabel={copy.common.back}
          style={styles.backBtn}
        >
          <ChevronLeft size={22} color={palette.fg} />
        </Pressable>
        <Text style={[styles.headerTitle, { color: palette.fg }]} numberOfLines={1}>
          {title}
        </Text>
        <View style={styles.headerRight}>
          {headerAction ? (
            <Pressable onPress={headerAction.onPress} style={styles.headerActionBtn}>
              <Text
                style={[
                  styles.headerActionText,
                  { color: headerAction.danger ? palette.danger : palette.fg },
                ]}
              >
                {headerAction.label}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {!accountReady ? (
        <View style={styles.center}>
          <ActivityIndicator size="small" color={palette.fg} />
        </View>
      ) : rawCategory === "profile" ? (
        <ProfileSection palette={palette} />
      ) : rawCategory === "memories" ? (
        <MemoriesSection
          key={userId}
          palette={palette}
          userId={userId}
          onRegisterHeaderAction={setHeaderAction}
        />
      ) : rawCategory === "stats" ? (
        <StatsSection key={userId} palette={palette} userId={userId} />
      ) : rawCategory === "call" ? (
        <CallSection palette={palette} />
      ) : rawCategory === "reach-outs" ||
        rawCategory === "moments" ||
        rawCategory === "cycles" ? (
        <AccountSwitchSection kind={rawCategory} palette={palette} />
      ) : rawCategory === "appearance" ? (
        <AppearanceSection key={userId} palette={palette} userId={userId} />
      ) : rawCategory === "own-keys" ? (
        <OwnKeysSection key={userId} palette={palette} userId={userId} />
      ) : rawCategory === "sign-in" ? (
        <SignInSection palette={palette} />
      ) : rawCategory === "data-package" ? (
        <DataPackageSection palette={palette} />
      ) : (
        <AboutSection palette={palette} />
      )}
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
    flex: 1,
    fontSize: 17,
    fontWeight: "600",
    textAlign: "center",
  },
  headerRight: {
    minWidth: 44,
    alignItems: "flex-end",
  },
  headerActionBtn: {
    minHeight: 44,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  headerActionText: {
    fontSize: 14,
    fontWeight: "600",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 12,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 40,
    gap: 18,
  },
  sectionBlock: {
    gap: 10,
  },
  sectionHeading: {
    fontSize: 16,
    fontWeight: "600",
  },
  fieldBlock: {
    gap: 8,
  },
  fieldLabel: {
    fontSize: 14,
    fontWeight: "600",
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  hintText: {
    fontSize: 12,
    lineHeight: 18,
  },
  feedbackText: {
    fontSize: 13,
    lineHeight: 18,
  },
  input: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  selectBox: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  selectBoxText: {
    flex: 1,
    fontSize: 15,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontSize: 13,
    fontWeight: "500",
  },
  birthdayRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  cityPill: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 12,
    paddingRight: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  cityPillText: {
    flex: 1,
    fontSize: 14,
  },
  cityClearBtn: {
    minHeight: 44,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  inlineRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  manualBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  listBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  listRow: {
    minHeight: 46,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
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
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  outlineBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  smallOutlineBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  dangerBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  dangerBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  dangerSolidBtn: {
    minHeight: 46,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  dangerSolidText: {
    color: "#ffffff",
    fontSize: 14,
    fontWeight: "600",
  },
  modalSearchWrap: {
    padding: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  tzRow: {
    minHeight: 50,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  emptyBlock: {
    paddingVertical: 40,
    alignItems: "center",
  },
  memoryRow: {
    paddingVertical: 14,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  memAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    marginTop: 2,
  },
  memBody: {
    flex: 1,
    gap: 4,
  },
  memText: {
    fontSize: 15,
    lineHeight: 22,
  },
  memMetaRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  memMeta: {
    fontSize: 11,
  },
  tagPill: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  tagPillText: {
    fontSize: 10,
    fontWeight: "500",
  },
  iconActionBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  statsContent: {
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 44,
    gap: 24,
  },
  statsPortrait: {
    fontSize: 18,
    fontWeight: "600",
  },
  threeColRow: {
    flexDirection: "row",
    gap: 12,
  },
  twoColRow: {
    flexDirection: "row",
    gap: 16,
  },
  statCol: {
    flex: 1,
    gap: 4,
  },
  statLabel: {
    fontSize: 12,
  },
  statNum: {
    fontSize: 22,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  statUnit: {
    fontSize: 12,
    fontWeight: "400",
  },
  statsBlock: {
    gap: 10,
  },
  statsHeading: {
    fontSize: 17,
    fontWeight: "600",
  },
  heatWrap: {
    gap: 4,
    paddingVertical: 4,
  },
  heatMonthRow: {
    flexDirection: "row",
    gap: 2,
  },
  heatMonthCell: {
    width: 12,
    overflow: "visible",
  },
  heatMonthText: {
    fontSize: 10,
    width: 32,
  },
  heatGrid: {
    flexDirection: "row",
    gap: 2,
  },
  heatCol: {
    gap: 2,
  },
  heatSquare: {
    width: 12,
    height: 12,
    borderRadius: 2,
  },
  tierList: {
    gap: 12,
  },
  tierRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  tierName: {
    width: 34,
    fontSize: 12,
    marginTop: 10,
  },
  tierAvatars: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  tierAvatarRing: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 2,
    padding: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  tierAvatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
  },
  tierMoreBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  tierMoreText: {
    fontSize: 12,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
  },
  segmentBar: {
    flexDirection: "row",
    borderRadius: 10,
    padding: 3,
  },
  segmentItem: {
    flex: 1,
    minHeight: 44,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentText: {
    fontSize: 13,
  },
  rangeBody: {
    gap: 24,
  },
  totalsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: 14,
  },
  totalCell: {
    width: "50%",
    gap: 4,
  },
  rankList: {
    gap: 12,
  },
  rankRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  rankAvatar: {
    width: 26,
    height: 26,
    borderRadius: 13,
  },
  rankBody: {
    flex: 1,
    gap: 5,
  },
  rankTopLine: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rankName: {
    fontSize: 14,
    fontWeight: "500",
    flexShrink: 1,
  },
  rankMeta: {
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
  barTrack: {
    height: 8,
    borderRadius: 4,
    overflow: "hidden",
  },
  barFill: {
    height: 8,
    borderRadius: 4,
  },
  hoursChart: {
    height: 110,
    flexDirection: "row",
    alignItems: "flex-end",
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  hourSlot: {
    flex: 1,
    height: "100%",
    justifyContent: "flex-end",
    paddingHorizontal: 1,
    borderTopLeftRadius: 3,
    borderTopRightRadius: 3,
  },
  hourBar: {
    width: "100%",
    borderTopLeftRadius: 3,
    borderTopRightRadius: 3,
  },
  hoursAxis: {
    flexDirection: "row",
    justifyContent: "space-between",
  },
  axisLabel: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  giftMostRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 2,
  },
  switchRow: {
    minHeight: 56,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 14,
  },
  switchBody: {
    flex: 1,
    gap: 3,
  },
  card: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  cardHeader: {
    minHeight: 58,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  cardHeaderBody: {
    flex: 1,
    gap: 2,
  },
  cardBody: {
    padding: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  secretRow: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 12,
    paddingRight: 4,
  },
  secretInput: {
    flex: 1,
    minHeight: 44,
    fontSize: 16,
  },
  eyeBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  fetchedBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  advToggle: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  advStack: {
    gap: 12,
  },
  infoRow: {
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  actionRow: {
    minHeight: 50,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  inlineIconTitle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
  },
  pkgRow: {
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
  },
  noticeCard: {
    borderRadius: 12,
    padding: 14,
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  aboutContent: {
    paddingTop: 20,
    paddingBottom: 40,
    gap: 20,
  },
  aboutHero: {
    paddingHorizontal: 16,
    gap: 6,
  },
  aboutAppName: {
    fontSize: 20,
    fontWeight: "700",
  },
  aboutList: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  aboutRow: {
    minHeight: 54,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  aboutDisclaimer: {
    paddingHorizontal: 16,
    fontSize: 12,
    lineHeight: 18,
  },
  docSection: {
    gap: 10,
  },
  docItem: {
    gap: 4,
  },
});
