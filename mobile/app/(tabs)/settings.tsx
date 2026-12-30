import {
  getAccount,
  getProfile,
  logout,
  saveProfile,
  searchCities,
  type Account,
  type Birthday,
  type City,
  type Gender,
  type SavedProfile,
} from "@/lib/api";
import { PROVIDER_LABELS } from "@/lib/signIn";
import { detectTimezone } from "@/lib/timezone";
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
import { switchAppModeWithReset } from "@mobile/runtime/engineContainer";
import {
  getActiveServerOrigin,
  getAppMode,
  getBootState,
  getLocalLlmSettings,
  saveLocalLlmSettings,
  setActiveBearerToken,
  setActiveServerOrigin,
} from "@mobile/runtime/storage";
import Constants from "expo-constants";
import { useFocusEffect, useRouter } from "expo-router";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  FolderSync,
  KeyRound,
  LogOut,
  MapPin,
  RefreshCw,
  Search,
  Server,
  Smartphone,
  Trash2,
  User,
  X,
} from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type ThemePalette = {
  bg: string;
  fg: string;
  muted: string;
  mutedFg: string;
  border: string;
  danger: string;
  success: string;
};

const REASONING_OPTIONS: Array<{ value: ReasoningEffort | null; label: string; openaiOnly?: boolean }> = [
  { value: null, label: "不设置" },
  { value: "none", label: "关闭" },
  { value: "minimal", label: "极低", openaiOnly: true },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
];

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function maskKeyTail(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "未填写";
  if (trimmed.length <= 4) return "****";
  return `****${trimmed.slice(-4)}`;
}

function formatCityLabel(city: City): string {
  const parts = [city.name, city.adm1, city.country].filter(
    (part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx,
  );
  return parts.join(" · ") || city.name;
}

type EndpointDraft = {
  providerId: string;
  protocol: LlmProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoningEffort: ReasoningEffort | null;
};

function draftFromConfig(config: LlmEndpointConfig | null | undefined): EndpointDraft {
  if (config) {
    return {
      providerId: config.providerId,
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      model: config.model,
      reasoningEffort: config.reasoningEffort ?? null,
    };
  }
  const fallback = LLM_PROVIDER_PRESETS[0];
  return {
    providerId: fallback?.id ?? "custom",
    protocol: fallback?.protocol ?? "openai",
    baseUrl: fallback?.baseUrl ?? "",
    apiKey: "",
    model: fallback?.defaultModel ?? "",
    reasoningEffort: null,
  };
}

function validateEndpointDraft(draft: EndpointDraft):
  | { ok: true; config: LlmEndpointConfig }
  | { ok: false; reason: string } {
  const urlCheck = normalizeLlmBaseUrl(draft.baseUrl);
  if (!urlCheck.ok) return { ok: false, reason: `接口地址无效：${urlCheck.reason}` };
  const apiKey = draft.apiKey.trim();
  if (!apiKey) return { ok: false, reason: "请填写 API Key" };
  const model = draft.model.trim();
  if (!model) return { ok: false, reason: "请选择或填写模型 ID" };
  return {
    ok: true,
    config: {
      providerId: draft.providerId,
      protocol: draft.protocol,
      baseUrl: urlCheck.url,
      apiKey,
      model,
      reasoningEffort: draft.reasoningEffort ?? null,
    },
  };
}

function LlmEndpointFields({
  draft,
  onChange,
  palette,
  disabled,
  showReasoning = true,
}: {
  draft: EndpointDraft;
  onChange: (next: EndpointDraft) => void;
  palette: ThemePalette;
  disabled: boolean;
  showReasoning?: boolean;
}) {
  const [showKey, setShowKey] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchNotice, setFetchNotice] = useState<string | null>(null);

  const activePreset = useMemo(() => findProviderPreset(draft.providerId), [draft.providerId]);
  const urlCheck = useMemo(() => normalizeLlmBaseUrl(draft.baseUrl), [draft.baseUrl]);

  const visibleFetched = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const list = q
      ? fetchedModels.filter((id) => id.toLowerCase().includes(q))
      : fetchedModels;
    return list.slice(0, 30);
  }, [fetchedModels, modelFilter]);

  const handleSelectPreset = useCallback(
    (id: string) => {
      const preset = findProviderPreset(id);
      if (!preset) return;
      onChange({
        ...draft,
        providerId: preset.id,
        protocol: preset.protocol,
        baseUrl: preset.baseUrl,
        model: preset.defaultModel,
        reasoningEffort:
          preset.protocol === "anthropic" && draft.reasoningEffort === "minimal"
            ? null
            : draft.reasoningEffort,
      });
      setFetchedModels([]);
      setModelFilter("");
      setFetchNotice(null);
    },
    [draft, onChange],
  );

  const handleFetchModels = useCallback(async () => {
    if (fetchingModels || disabled) return;
    setFetchNotice(null);
    const check = normalizeLlmBaseUrl(draft.baseUrl);
    if (!check.ok) {
      setFetchNotice(`请先修正接口地址：${check.reason}`);
      return;
    }
    const key = draft.apiKey.trim();
    if (!key) {
      setFetchNotice("请先填写 API Key 再拉取模型列表。");
      return;
    }
    setFetchingModels(true);
    try {
      const list = await listLlmModels(draft.protocol, check.url, key);
      setFetchedModels(list);
      setModelFilter("");
      setFetchNotice(
        list.length > 0
          ? `已拉取 ${list.length} 个可用模型，点击即可填入。`
          : "服务商返回了空列表，请直接手填模型 ID。",
      );
    } catch (e) {
      const reason = e instanceof Error ? e.message : "网络或接口异常";
      setFetchNotice(`未能拉取模型列表（${reason}），可直接手填模型 ID。`);
    } finally {
      setFetchingModels(false);
    }
  }, [disabled, draft.apiKey, draft.baseUrl, draft.protocol, fetchingModels]);

  return (
    <View style={styles.fieldStack}>
      <View style={styles.fieldBlock}>
        <Text style={[styles.fieldLabel, { color: palette.fg }]}>服务商预设</Text>
        <View style={styles.chipGrid}>
          {LLM_PROVIDER_PRESETS.map((preset) => {
            const selected = preset.id === draft.providerId;
            return (
              <Pressable
                key={preset.id}
                disabled={disabled}
                onPress={() => handleSelectPreset(preset.id)}
                style={[
                  styles.chip,
                  {
                    backgroundColor: selected ? palette.fg : palette.muted,
                    borderColor: selected ? palette.fg : palette.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: selected ? palette.bg : palette.fg }]}>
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
            value={draft.apiKey}
            onChangeText={(apiKey) => onChange({ ...draft, apiKey })}
            placeholder={activePreset?.placeholderKey || "sk-..."}
            placeholderTextColor={palette.mutedFg}
            secureTextEntry={!showKey}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!disabled}
            style={[styles.secretInput, { color: palette.fg }]}
          />
          <Pressable
            onPress={() => setShowKey((v) => !v)}
            accessibilityRole="button"
            accessibilityLabel={showKey ? "隐藏密钥" : "显示密钥"}
            style={styles.eyeBtn}
          >
            {showKey ? (
              <EyeOff size={18} color={palette.mutedFg} />
            ) : (
              <Eye size={18} color={palette.mutedFg} />
            )}
          </Pressable>
        </View>
      </View>

      <View style={styles.fieldBlock}>
        <Text style={[styles.fieldLabel, { color: palette.fg }]}>接口协议</Text>
        <View style={styles.chipGrid}>
          {(
            [
              { id: "openai", label: "OpenAI 兼容" },
              { id: "anthropic", label: "Anthropic" },
            ] as const
          ).map((item) => {
            const selected = draft.protocol === item.id;
            return (
              <Pressable
                key={item.id}
                disabled={disabled}
                onPress={() =>
                  onChange({
                    ...draft,
                    protocol: item.id,
                    reasoningEffort:
                      item.id === "anthropic" && draft.reasoningEffort === "minimal"
                        ? null
                        : draft.reasoningEffort,
                  })
                }
                style={[
                  styles.chip,
                  {
                    backgroundColor: selected ? palette.fg : palette.muted,
                    borderColor: selected ? palette.fg : palette.border,
                  },
                ]}
              >
                <Text style={[styles.chipText, { color: selected ? palette.bg : palette.fg }]}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.fieldBlock}>
        <Text style={[styles.fieldLabel, { color: palette.fg }]}>接口地址（Base URL）</Text>
        <TextInput
          value={draft.baseUrl}
          onChangeText={(baseUrl) => onChange({ ...draft, baseUrl })}
          placeholder="https://api.openai.com/v1"
          placeholderTextColor={palette.mutedFg}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={!disabled}
          style={[
            styles.input,
            {
              backgroundColor: palette.muted,
              color: palette.fg,
              borderColor: draft.baseUrl.trim() && !urlCheck.ok ? palette.danger : palette.border,
            },
          ]}
        />
        {draft.baseUrl.trim() ? (
          urlCheck.ok ? (
            <Text style={[styles.hintText, { color: palette.mutedFg }]}>
              实际请求地址：{urlCheck.url}
            </Text>
          ) : (
            <Text style={[styles.errorText, { color: palette.danger }]}>{urlCheck.reason}</Text>
          )
        ) : null}
      </View>

      <View style={styles.fieldBlock}>
        <View style={styles.labelRow}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>模型</Text>
          <Pressable
            disabled={fetchingModels || disabled}
            onPress={() => void handleFetchModels()}
            style={({ pressed }) => [
              styles.inlineBtn,
              {
                borderColor: palette.border,
                backgroundColor: pressed ? palette.muted : palette.bg,
                opacity: fetchingModels || disabled ? 0.5 : 1,
              },
            ]}
          >
            {fetchingModels ? (
              <ActivityIndicator size="small" color={palette.fg} />
            ) : (
              <RefreshCw size={14} color={palette.fg} />
            )}
            <Text style={[styles.inlineBtnText, { color: palette.fg }]}>
              {fetchingModels ? "拉取中…" : "拉取模型列表"}
            </Text>
          </Pressable>
        </View>

        {activePreset && activePreset.models.length > 0 ? (
          <View style={styles.chipGrid}>
            {activePreset.models.map((opt) => {
              const selected = draft.model.trim() === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  disabled={disabled}
                  onPress={() => onChange({ ...draft, model: opt.id })}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? palette.fg : palette.muted,
                      borderColor: selected ? palette.fg : palette.border,
                    },
                  ]}
                >
                  <Text style={[styles.chipText, { color: selected ? palette.bg : palette.fg }]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {fetchNotice ? (
          <Text style={[styles.hintText, { color: palette.mutedFg }]}>{fetchNotice}</Text>
        ) : null}

        {fetchedModels.length > 0 ? (
          <View style={[styles.fetchedBox, { borderColor: palette.border }]}>
            {fetchedModels.length > 10 ? (
              <TextInput
                value={modelFilter}
                onChangeText={setModelFilter}
                placeholder="筛选拉取的模型…"
                placeholderTextColor={palette.mutedFg}
                autoCapitalize="none"
                autoCorrect={false}
                style={[styles.filterInput, { backgroundColor: palette.muted, color: palette.fg }]}
              />
            ) : null}
            <View style={styles.chipGrid}>
              {visibleFetched.map((id) => {
                const selected = draft.model.trim() === id;
                return (
                  <Pressable
                    key={id}
                    disabled={disabled}
                    onPress={() => onChange({ ...draft, model: id })}
                    style={[
                      styles.chip,
                      {
                        backgroundColor: selected ? palette.fg : palette.muted,
                        borderColor: selected ? palette.fg : palette.border,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.chipText, { color: selected ? palette.bg : palette.fg }]}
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
          value={draft.model}
          onChangeText={(model) => onChange({ ...draft, model })}
          placeholder="模型 ID"
          placeholderTextColor={palette.mutedFg}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          style={[
            styles.input,
            { backgroundColor: palette.muted, color: palette.fg, borderColor: palette.border },
          ]}
        />
      </View>

      {showReasoning ? (
        <View style={styles.fieldBlock}>
          <Text style={[styles.fieldLabel, { color: palette.fg }]}>思考力度（可选）</Text>
          <View style={styles.chipGrid}>
            {REASONING_OPTIONS.filter(
              (opt) => !(opt.openaiOnly && draft.protocol === "anthropic"),
            ).map((opt) => {
              const selected = draft.reasoningEffort === opt.value;
              return (
                <Pressable
                  key={opt.value ?? "unset"}
                  disabled={disabled}
                  onPress={() => onChange({ ...draft, reasoningEffort: opt.value })}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: selected ? palette.fg : palette.muted,
                      borderColor: selected ? palette.fg : palette.border,
                    },
                  ]}
                >
                  <Text style={[styles.chipText, { color: selected ? palette.bg : palette.fg }]}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function LocalSettingsView({
  palette,
  appVersion,
}: {
  palette: ThemePalette;
  appVersion: string;
}) {
  const router = useRouter();

  const initialStored = useMemo(() => getLocalLlmSettings(), []);

  // Primary LLM state
  const [chatDraft, setChatDraft] = useState<EndpointDraft>(() =>
    draftFromConfig(initialStored?.chat),
  );
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmFeedback, setLlmFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Optional background LLM state
  const [bgExpanded, setBgExpanded] = useState(Boolean(initialStored?.background));
  const [hasBackground, setHasBackground] = useState(Boolean(initialStored?.background));
  const [bgDraft, setBgDraft] = useState<EndpointDraft>(() =>
    draftFromConfig(initialStored?.background ?? initialStored?.chat),
  );
  const [bgTesting, setBgTesting] = useState(false);
  const [bgFeedback, setBgFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Producer profile state
  const [profileLoading, setProfileLoading] = useState(true);
  const [loadedProfile, setLoadedProfile] = useState<SavedProfile | null>(null);
  const [formOfAddress, setFormOfAddress] = useState("");
  const [gender, setGender] = useState<Gender | null>(null);
  const [birthMonth, setBirthMonth] = useState("");
  const [birthDay, setBirthDay] = useState("");
  const [city, setCity] = useState<City | null>(null);
  const [cityQuery, setCityQuery] = useState("");
  const [cityResults, setCityResults] = useState<City[]>([]);
  const [citySearching, setCitySearching] = useState(false);
  const [cityNotice, setCityNotice] = useState<string | null>(null);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

  // Optional external static resource source URL
  const [assetSourceUrl, setAssetSourceUrl] = useState(initialStored?.assetSourceUrl ?? "");
  const [assetFeedback, setAssetFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(
    null,
  );

  const loadLocalState = useCallback(async () => {
    const latestLlm = getLocalLlmSettings();
    if (latestLlm) {
      setChatDraft(draftFromConfig(latestLlm.chat));
      setHasBackground(Boolean(latestLlm.background));
      if (latestLlm.background) {
        setBgDraft(draftFromConfig(latestLlm.background));
      }
      setAssetSourceUrl(latestLlm.assetSourceUrl ?? "");
    }

    setProfileLoading(true);
    try {
      const p = await getProfile();
      setLoadedProfile(p);
      setFormOfAddress(p.form_of_address ?? "");
      setGender(p.gender ?? null);
      setBirthMonth(p.birthday ? String(p.birthday.month) : "");
      setBirthDay(p.birthday ? String(p.birthday.day) : "");
      setCity(p.city ?? null);
    } catch {
      // Keep editable defaults even if initial local profile read fails.
    } finally {
      setProfileLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadLocalState();
    }, [loadLocalState]),
  );

  const currentSummary = useMemo(() => {
    const preset = findProviderPreset(chatDraft.providerId);
    const providerLabel = preset?.name ?? chatDraft.providerId;
    const modelLabel = chatDraft.model.trim() || "未填模型";
    return `${providerLabel} · ${modelLabel} · ${maskKeyTail(chatDraft.apiKey)}`;
  }, [chatDraft.apiKey, chatDraft.model, chatDraft.providerId]);

  const handleTestChatLlm = useCallback(async () => {
    if (llmTesting) return;
    setLlmFeedback(null);
    const checked = validateEndpointDraft(chatDraft);
    if (!checked.ok) {
      setLlmFeedback({ kind: "err", text: checked.reason });
      return;
    }
    setLlmTesting(true);
    try {
      const res = await testLlmConnection(checked.config);
      setChatDraft((prev) => ({ ...prev, baseUrl: res.baseUrl, model: res.model }));
      setLlmFeedback({
        kind: "ok",
        text: `连接成功（${res.model}，耗时 ${res.latencyMs} ms）`,
      });
    } catch (e) {
      setLlmFeedback({
        kind: "err",
        text: e instanceof Error ? e.message : "连接测试失败，请检查密钥与地址",
      });
    } finally {
      setLlmTesting(false);
    }
  }, [chatDraft, llmTesting]);

  const handleSaveChatLlm = useCallback(() => {
    setLlmFeedback(null);
    const checked = validateEndpointDraft(chatDraft);
    if (!checked.ok) {
      setLlmFeedback({ kind: "err", text: checked.reason });
      return;
    }
    const prev = getLocalLlmSettings();
    const next: LocalLlmSettings = {
      ...(prev ?? { chat: checked.config }),
      chat: checked.config,
    };
    saveLocalLlmSettings(next);
    setChatDraft(draftFromConfig(checked.config));
    setLlmFeedback({ kind: "ok", text: "主模型配置已加密保存，下次对话立即生效。" });
  }, [chatDraft]);

  const handleTestBackgroundLlm = useCallback(async () => {
    if (bgTesting) return;
    setBgFeedback(null);
    const checked = validateEndpointDraft(bgDraft);
    if (!checked.ok) {
      setBgFeedback({ kind: "err", text: checked.reason });
      return;
    }
    setBgTesting(true);
    try {
      const res = await testLlmConnection(checked.config);
      setBgDraft((prev) => ({ ...prev, baseUrl: res.baseUrl, model: res.model }));
      setBgFeedback({
        kind: "ok",
        text: `后台模型连接成功（${res.model}，耗时 ${res.latencyMs} ms）`,
      });
    } catch (e) {
      setBgFeedback({
        kind: "err",
        text: e instanceof Error ? e.message : "后台模型连接失败",
      });
    } finally {
      setBgTesting(false);
    }
  }, [bgDraft, bgTesting]);

  const handleSaveBackgroundLlm = useCallback(() => {
    setBgFeedback(null);
    const prev = getLocalLlmSettings();
    if (!prev) {
      setBgFeedback({ kind: "err", text: "请先保存上方的主对话模型配置。" });
      return;
    }
    const checked = validateEndpointDraft(bgDraft);
    if (!checked.ok) {
      setBgFeedback({ kind: "err", text: checked.reason });
      return;
    }
    saveLocalLlmSettings({ ...prev, background: checked.config });
    setHasBackground(true);
    setBgDraft(draftFromConfig(checked.config));
    setBgFeedback({ kind: "ok", text: "后台轻量模型已保存。" });
  }, [bgDraft]);

  const handleClearBackgroundLlm = useCallback(() => {
    setBgFeedback(null);
    const prev = getLocalLlmSettings();
    if (prev) {
      saveLocalLlmSettings({ ...prev, background: null });
    }
    setHasBackground(false);
    setBgFeedback({ kind: "ok", text: "已清除后台模型，将自动沿用主模型起标题。" });
  }, []);

  const handleSearchCity = useCallback(async () => {
    const q = cityQuery.trim();
    if (!q || citySearching) return;
    setCitySearching(true);
    setCityNotice(null);
    try {
      const list = await searchCities(q);
      setCityResults(list);
      if (list.length === 0) {
        setCityNotice("未找到匹配城市，你可以直接点击下方「使用输入名称」手动设置。");
      }
    } catch (e) {
      setCityResults([]);
      setCityNotice(
        e instanceof Error
          ? `城市搜索暂不可用（${e.message}），可直接点击下方手动使用输入名称。`
          : "城市搜索暂不可用，可直接手动使用输入名称。",
      );
    } finally {
      setCitySearching(false);
    }
  }, [cityQuery, citySearching]);

  const handleUseManualCity = useCallback(() => {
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
    setProfileFeedback(null);
  }, [cityQuery]);

  const handleSaveProfile = useCallback(async () => {
    if (profileSaving) return;
    setProfileFeedback(null);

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
        setProfileFeedback({ kind: "err", text: "请填写有效的生日月份与日期（或同时留空）。" });
        return;
      }
      birthday = { month: m, day: d };
    }

    setProfileSaving(true);
    try {
      const saved = await saveProfile({
        form_of_address: formOfAddress.trim() || null,
        gender,
        timezone: loadedProfile?.timezone ?? detectTimezone(),
        birthday,
        city,
      });
      setLoadedProfile(saved);
      setProfileFeedback({ kind: "ok", text: "制作人档案已保存。" });
    } catch (e) {
      setProfileFeedback({
        kind: "err",
        text: e instanceof Error ? e.message : "保存档案失败，请重试",
      });
    } finally {
      setProfileSaving(false);
    }
  }, [birthDay, birthMonth, city, formOfAddress, gender, loadedProfile?.timezone, profileSaving]);

  const handleSaveAssetSource = useCallback(() => {
    setAssetFeedback(null);
    const prev = getLocalLlmSettings();
    if (!prev) {
      setAssetFeedback({ kind: "err", text: "请先保存主对话模型配置后再保存资源源地址。" });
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

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
      >
        {/* 1. Runtime Mode */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>运行模式</Text>
          <View style={[styles.group, { borderColor: palette.border }]}>
            <View style={styles.infoRow}>
              <Smartphone size={20} color={palette.mutedFg} />
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>
                  纯本地独立模式 · 29 位角色内置
                </Text>
                <Text style={[styles.rowSub, { color: palette.mutedFg }]}>
                  对话记录、档案与密钥均保存在本机，无需自托管后端。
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
              <View style={styles.iconTitleRow}>
                <Server size={18} color={palette.mutedFg} />
                <Text style={[styles.rowTitle, { color: palette.fg }]}>连接自托管服务器</Text>
              </View>
              <ChevronRight size={18} color={palette.mutedFg} />
            </Pressable>
          </View>
        </View>

        {/* 2. LLM & API Key */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>
            大语言模型与 API Key
          </Text>
          <View style={[styles.group, { borderColor: palette.border }]}>
            <View style={styles.infoRow}>
              <KeyRound size={20} color={palette.mutedFg} />
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>主对话模型</Text>
                <Text style={[styles.rowSub, { color: palette.mutedFg }]} numberOfLines={1}>
                  {currentSummary}
                </Text>
              </View>
            </View>

            <View
              style={[
                styles.cardBody,
                { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
              ]}
            >
              <LlmEndpointFields
                draft={chatDraft}
                onChange={(next) => {
                  setChatDraft(next);
                  setLlmFeedback(null);
                }}
                palette={palette}
                disabled={llmTesting}
              />

              {llmFeedback ? (
                <Text
                  style={[
                    styles.feedbackText,
                    { color: llmFeedback.kind === "ok" ? palette.success : palette.danger },
                  ]}
                >
                  {llmFeedback.text}
                </Text>
              ) : null}

              <View style={styles.buttonRow}>
                <Pressable
                  disabled={llmTesting}
                  onPress={() => void handleTestChatLlm()}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    styles.flexBtn,
                    {
                      borderColor: palette.border,
                      backgroundColor: pressed ? palette.muted : palette.bg,
                      opacity: llmTesting ? 0.55 : 1,
                    },
                  ]}
                >
                  {llmTesting ? (
                    <ActivityIndicator size="small" color={palette.fg} />
                  ) : (
                    <Text style={[styles.secondaryBtnText, { color: palette.fg }]}>测试连接</Text>
                  )}
                </Pressable>

                <Pressable
                  disabled={llmTesting}
                  onPress={handleSaveChatLlm}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    styles.flexBtn,
                    {
                      backgroundColor: palette.fg,
                      opacity: llmTesting ? 0.55 : pressed ? 0.85 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.primaryBtnText, { color: palette.bg }]}>保存</Text>
                </Pressable>
              </View>
            </View>

            {/* Optional Background Lightweight Model */}
            <Pressable
              onPress={() => setBgExpanded((v) => !v)}
              style={({ pressed }) => [
                styles.actionRow,
                {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: palette.border,
                  backgroundColor: pressed ? palette.muted : palette.bg,
                },
              ]}
            >
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>
                  后台轻量模型（可选，用于自动起标题）
                </Text>
                <Text style={[styles.rowSub, { color: palette.mutedFg }]}>
                  {hasBackground
                    ? `已配置：${bgDraft.model || "自定义模型"}`
                    : "未单独配置，默认使用主模型"}
                </Text>
              </View>
              {bgExpanded ? (
                <ChevronUp size={18} color={palette.mutedFg} />
              ) : (
                <ChevronDown size={18} color={palette.mutedFg} />
              )}
            </Pressable>

            {bgExpanded ? (
              <View
                style={[
                  styles.cardBody,
                  { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
                ]}
              >
                <LlmEndpointFields
                  draft={bgDraft}
                  onChange={(next) => {
                    setBgDraft(next);
                    setBgFeedback(null);
                  }}
                  palette={palette}
                  disabled={bgTesting}
                  showReasoning={false}
                />

                {bgFeedback ? (
                  <Text
                    style={[
                      styles.feedbackText,
                      { color: bgFeedback.kind === "ok" ? palette.success : palette.danger },
                    ]}
                  >
                    {bgFeedback.text}
                  </Text>
                ) : null}

                <View style={styles.buttonRow}>
                  <Pressable
                    disabled={bgTesting}
                    onPress={() => void handleTestBackgroundLlm()}
                    style={({ pressed }) => [
                      styles.secondaryBtn,
                      styles.flexBtn,
                      {
                        borderColor: palette.border,
                        backgroundColor: pressed ? palette.muted : palette.bg,
                        opacity: bgTesting ? 0.55 : 1,
                      },
                    ]}
                  >
                    {bgTesting ? (
                      <ActivityIndicator size="small" color={palette.fg} />
                    ) : (
                      <Text style={[styles.secondaryBtnText, { color: palette.fg }]}>测试</Text>
                    )}
                  </Pressable>

                  <Pressable
                    disabled={bgTesting}
                    onPress={handleSaveBackgroundLlm}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      styles.flexBtn,
                      {
                        backgroundColor: palette.fg,
                        opacity: bgTesting ? 0.55 : pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.primaryBtnText, { color: palette.bg }]}>保存后台模型</Text>
                  </Pressable>
                </View>

                {hasBackground ? (
                  <Pressable
                    disabled={bgTesting}
                    onPress={handleClearBackgroundLlm}
                    style={({ pressed }) => [
                      styles.dangerOutlineBtn,
                      { borderColor: palette.border, opacity: pressed ? 0.7 : 1 },
                    ]}
                  >
                    <Trash2 size={15} color={palette.danger} />
                    <Text style={[styles.dangerOutlineText, { color: palette.danger }]}>
                      清除后台模型（改回使用主模型）
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>

        {/* 3. Producer Profile */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>制作人档案</Text>
          <View style={[styles.group, { borderColor: palette.border }]}>
            <View style={styles.cardBody}>
              {profileLoading && !loadedProfile ? (
                <ActivityIndicator size="small" color={palette.fg} style={styles.inlineSpinner} />
              ) : (
                <View style={styles.fieldStack}>
                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>称呼</Text>
                    <TextInput
                      value={formOfAddress}
                      onChangeText={(text) => {
                        setFormOfAddress(text);
                        setProfileFeedback(null);
                      }}
                      maxLength={40}
                      placeholder="留空则按各位偶像各自的习惯称呼"
                      placeholderTextColor={palette.mutedFg}
                      editable={!profileSaving}
                      style={[
                        styles.input,
                        {
                          backgroundColor: palette.muted,
                          color: palette.fg,
                          borderColor: palette.border,
                        },
                      ]}
                    />
                  </View>

                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>性别</Text>
                    <View style={styles.chipGrid}>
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
                            disabled={profileSaving}
                            onPress={() => {
                              setGender(opt.value);
                              setProfileFeedback(null);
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
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>生日（月 / 日）</Text>
                    <View style={styles.birthdayRow}>
                      <TextInput
                        value={birthMonth}
                        onChangeText={(text) => {
                          setBirthMonth(text.replace(/[^0-9]/g, "").slice(0, 2));
                          setProfileFeedback(null);
                        }}
                        placeholder="月 (1-12)"
                        placeholderTextColor={palette.mutedFg}
                        keyboardType="number-pad"
                        editable={!profileSaving}
                        style={[
                          styles.input,
                          styles.flexBtn,
                          {
                            backgroundColor: palette.muted,
                            color: palette.fg,
                            borderColor: palette.border,
                          },
                        ]}
                      />
                      <Text style={[styles.birthdaySep, { color: palette.mutedFg }]}>月</Text>
                      <TextInput
                        value={birthDay}
                        onChangeText={(text) => {
                          setBirthDay(text.replace(/[^0-9]/g, "").slice(0, 2));
                          setProfileFeedback(null);
                        }}
                        placeholder="日 (1-31)"
                        placeholderTextColor={palette.mutedFg}
                        keyboardType="number-pad"
                        editable={!profileSaving}
                        style={[
                          styles.input,
                          styles.flexBtn,
                          {
                            backgroundColor: palette.muted,
                            color: palette.fg,
                            borderColor: palette.border,
                          },
                        ]}
                      />
                      <Text style={[styles.birthdaySep, { color: palette.mutedFg }]}>日</Text>
                    </View>
                  </View>

                  <View style={styles.fieldBlock}>
                    <Text style={[styles.fieldLabel, { color: palette.fg }]}>所在城市</Text>

                    {city ? (
                      <View
                        style={[
                          styles.selectedCityBar,
                          { backgroundColor: palette.muted, borderColor: palette.border },
                        ]}
                      >
                        <MapPin size={16} color={palette.mutedFg} />
                        <Text
                          style={[styles.selectedCityText, { color: palette.fg }]}
                          numberOfLines={1}
                        >
                          {formatCityLabel(city)}
                        </Text>
                        <Pressable
                          disabled={profileSaving}
                          onPress={() => {
                            setCity(null);
                            setProfileFeedback(null);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel="清除城市"
                          style={styles.clearCityBtn}
                        >
                          <X size={16} color={palette.mutedFg} />
                          <Text style={[styles.clearCityText, { color: palette.mutedFg }]}>清除</Text>
                        </Pressable>
                      </View>
                    ) : null}

                    <View style={styles.citySearchRow}>
                      <TextInput
                        value={cityQuery}
                        onChangeText={(text) => {
                          setCityQuery(text);
                          if (cityNotice) setCityNotice(null);
                        }}
                        placeholder="输入城市名搜索或手动设定"
                        placeholderTextColor={palette.mutedFg}
                        returnKeyType="search"
                        onSubmitEditing={() => void handleSearchCity()}
                        editable={!profileSaving}
                        style={[
                          styles.input,
                          styles.flexBtn,
                          {
                            backgroundColor: palette.muted,
                            color: palette.fg,
                            borderColor: palette.border,
                          },
                        ]}
                      />
                      <Pressable
                        disabled={citySearching || !cityQuery.trim() || profileSaving}
                        onPress={() => void handleSearchCity()}
                        style={({ pressed }) => [
                          styles.searchCityBtn,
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
                        <Text style={[styles.inlineBtnText, { color: palette.fg }]}>搜索</Text>
                      </Pressable>
                    </View>

                    {cityQuery.trim() ? (
                      <Pressable
                        disabled={profileSaving}
                        onPress={handleUseManualCity}
                        style={({ pressed }) => [
                          styles.manualCityBtn,
                          {
                            borderColor: palette.border,
                            backgroundColor: pressed ? palette.muted : palette.bg,
                          },
                        ]}
                      >
                        <Check size={15} color={palette.fg} />
                        <Text style={[styles.inlineBtnText, { color: palette.fg }]}>
                          直接使用「{cityQuery.trim()}」作为所在城市
                        </Text>
                      </Pressable>
                    ) : null}

                    {cityNotice ? (
                      <Text style={[styles.hintText, { color: palette.mutedFg }]}>{cityNotice}</Text>
                    ) : null}

                    {cityResults.length > 0 ? (
                      <View style={[styles.cityResultList, { borderColor: palette.border }]}>
                        {cityResults.slice(0, 8).map((item, idx) => (
                          <Pressable
                            key={`${item.name}-${item.adm1}-${item.latitude}-${idx}`}
                            onPress={() => {
                              setCity(item);
                              setCityQuery(item.name);
                              setCityResults([]);
                              setCityNotice(null);
                              setProfileFeedback(null);
                            }}
                            style={({ pressed }) => [
                              styles.cityResultRow,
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

                  {profileFeedback ? (
                    <Text
                      style={[
                        styles.feedbackText,
                        { color: profileFeedback.kind === "ok" ? palette.success : palette.danger },
                      ]}
                    >
                      {profileFeedback.text}
                    </Text>
                  ) : null}

                  <Pressable
                    disabled={profileSaving}
                    onPress={() => void handleSaveProfile()}
                    style={({ pressed }) => [
                      styles.primaryBtn,
                      {
                        backgroundColor: palette.fg,
                        opacity: profileSaving ? 0.55 : pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    {profileSaving ? (
                      <ActivityIndicator size="small" color={palette.bg} />
                    ) : (
                      <Text style={[styles.primaryBtnText, { color: palette.bg }]}>保存档案</Text>
                    )}
                  </Pressable>
                </View>
              )}
            </View>
          </View>
        </View>

        {/* 4. Optional External Static Asset Source */}
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>
            扩展静态资源源（可选）
          </Text>
          <View style={[styles.group, { borderColor: palette.border }]}>
            <View style={styles.infoRow}>
              <FolderSync size={20} color={palette.mutedFg} />
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]}>资源源基址 URL</Text>
                <Text style={[styles.rowSub, { color: palette.mutedFg }]}>
                  用于后续版本一键同步剧情库、立绘与音频，当前已支持保存地址配置。
                </Text>
              </View>
            </View>

            <View
              style={[
                styles.cardBody,
                { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
              ]}
            >
              <TextInput
                value={assetSourceUrl}
                onChangeText={(text) => {
                  setAssetSourceUrl(text);
                  setAssetFeedback(null);
                }}
                placeholder="https://assets.example.com（留空表示不设置）"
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
                  styles.secondaryBtn,
                  {
                    borderColor: palette.border,
                    backgroundColor: pressed ? palette.muted : palette.bg,
                  },
                ]}
              >
                <Text style={[styles.secondaryBtnText, { color: palette.fg }]}>保存资源源配置</Text>
              </Pressable>
            </View>
          </View>
        </View>

        {/* 5. Version & Disclaimer */}
        <View style={styles.footerBlock}>
          <Text style={[styles.footerText, { color: palette.mutedFg }]}>
            Eidolon-SC Mobile · v{appVersion}
          </Text>
          <Text style={[styles.footerText, { color: palette.mutedFg }]}>
            非官方粉丝作品，与版权方无关；角色由 AI 扮演。
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function RemoteSettingsView({
  palette,
  appVersion,
}: {
  palette: ThemePalette;
  appVersion: string;
}) {
  const router = useRouter();

  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const origin = getActiveServerOrigin();
  const savedOrigins = getBootState().savedOrigins.filter((item) => item !== origin);

  const loadAccount = useCallback(async () => {
    setError(null);
    try {
      const next = await getAccount();
      setAccount(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取账号信息失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void loadAccount();
    }, [loadAccount]),
  );

  const executeLogout = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await logout(account?.id).catch(() => {});
      await setActiveBearerToken(null);
      await clearPrivateMediaCache(account?.id).catch(() => {});
      router.replace("/login");
    } finally {
      setBusy(false);
    }
  }, [account?.id, busy, router]);

  const confirmLogout = useCallback(() => {
    Alert.alert("退出登录", "退出后将清除本设备上的当前登录令牌与本地私有媒体缓存。", [
      { text: "取消", style: "cancel" },
      {
        text: "退出登录",
        style: "destructive",
        onPress: () => void executeLogout(),
      },
    ]);
  }, [executeLogout]);

  const executeSwitchOrigin = useCallback(
    async (nextOrigin: string) => {
      if (busy) return;
      setBusy(true);
      try {
        await clearPrivateMediaCache(account?.id).catch(() => {});
        await setActiveServerOrigin(nextOrigin);
        await reloadAppForContextSwitch().catch(() => {});
        router.replace("/");
      } finally {
        setBusy(false);
      }
    },
    [account?.id, busy, router],
  );

  const confirmQuickSwitch = useCallback(
    (nextOrigin: string) => {
      Alert.alert(
        "切换服务器",
        `将清除当前服务器的本地私有媒体缓存并重载应用，切换到：\n${nextOrigin}`,
        [
          { text: "取消", style: "cancel" },
          {
            text: "切换并重载",
            onPress: () => void executeSwitchOrigin(nextOrigin),
          },
        ],
      );
    },
    [executeSwitchOrigin],
  );

  const confirmSwitchToLocal = useCallback(() => {
    Alert.alert(
      "切回纯本地独立模式",
      "将退出当前自托管服务器视图，切回本机内置的 29 位角色与本地对话库（服务器上的账号与对话记录不受影响）。",
      [
        { text: "取消", style: "cancel" },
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

  const signInSummary =
    account && account.sign_in_methods.length > 0
      ? account.sign_in_methods
          .map((m) => `${PROVIDER_LABELS[m.provider]}（${m.display_name}）`)
          .join("、")
      : account
        ? "开发登录"
        : "";

  return (
    <ScrollView contentContainerStyle={styles.content}>
      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>账号</Text>
        <View style={[styles.group, { borderColor: palette.border }]}>
          <View style={styles.infoRow}>
            <User size={20} color={palette.mutedFg} />
            <View style={styles.infoBody}>
              {loading && !account ? (
                <ActivityIndicator size="small" color={palette.fg} style={styles.inlineSpinner} />
              ) : (
                <>
                  <Text style={[styles.rowTitle, { color: palette.fg }]}>
                    {account?.name ?? "未获取到身份"}
                  </Text>
                  <Text style={[styles.rowSub, { color: palette.mutedFg }]} numberOfLines={2}>
                    {error || signInSummary || "—"}
                  </Text>
                </>
              )}
            </View>
          </View>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>服务器与运行模式</Text>
        <View style={[styles.group, { borderColor: palette.border }]}>
          <View style={styles.infoRow}>
            <Server size={20} color={palette.mutedFg} />
            <View style={styles.infoBody}>
              <Text style={[styles.rowTitle, { color: palette.fg }]}>当前服务器</Text>
              <Text style={[styles.rowSub, { color: palette.mutedFg }]} numberOfLines={1}>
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
            <ChevronRight size={18} color={palette.mutedFg} />
          </Pressable>

          {savedOrigins.map((saved) => (
            <Pressable
              key={saved}
              disabled={busy}
              onPress={() => confirmQuickSwitch(saved)}
              style={({ pressed }) => [
                styles.actionRow,
                {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: palette.border,
                  backgroundColor: pressed ? palette.muted : palette.bg,
                },
              ]}
            >
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: palette.fg }]} numberOfLines={1}>
                  {saved}
                </Text>
                <Text style={[styles.rowSub, { color: palette.mutedFg }]}>点击切换并重载上下文</Text>
              </View>
              <ChevronRight size={18} color={palette.mutedFg} />
            </Pressable>
          ))}

          <Pressable
            disabled={busy}
            onPress={confirmSwitchToLocal}
            style={({ pressed }) => [
              styles.actionRow,
              {
                borderTopWidth: StyleSheet.hairlineWidth,
                borderTopColor: palette.border,
                backgroundColor: pressed ? palette.muted : palette.bg,
              },
            ]}
          >
            <View style={styles.iconTitleRow}>
              <Smartphone size={18} color={palette.mutedFg} />
              <Text style={[styles.rowTitle, { color: palette.fg }]}>切回纯本地独立模式</Text>
            </View>
            <ChevronRight size={18} color={palette.mutedFg} />
          </Pressable>
        </View>
      </View>

      <View style={styles.section}>
        <Text style={[styles.sectionTitle, { color: palette.mutedFg }]}>登录会话</Text>
        <View style={[styles.group, { borderColor: palette.border }]}>
          <Pressable
            disabled={busy}
            onPress={confirmLogout}
            style={({ pressed }) => [
              styles.actionRow,
              { backgroundColor: pressed ? palette.muted : palette.bg, opacity: busy ? 0.5 : 1 },
            ]}
          >
            <View style={styles.logoutLabel}>
              <LogOut size={18} color={palette.danger} />
              <Text style={[styles.logoutText, { color: palette.danger }]}>退出登录</Text>
            </View>
            {busy ? <ActivityIndicator size="small" color={palette.danger} /> : null}
          </Pressable>
        </View>
      </View>

      <View style={styles.footerBlock}>
        <Text style={[styles.footerText, { color: palette.mutedFg }]}>
          Eidolon-SC Mobile · v{appVersion}
        </Text>
        <Text style={[styles.footerText, { color: palette.mutedFg }]}>
          非官方粉丝作品，与版权方无关；角色由 AI 扮演。
        </Text>
      </View>
    </ScrollView>
  );
}

export default function SettingsScreen() {
  const isDark = useColorScheme() === "dark";
  const appMode = getAppMode();
  const appVersion = Constants.expoConfig?.version ?? "0.2.0";

  const palette: ThemePalette = {
    bg: isDark ? "#0a0a0a" : "#ffffff",
    fg: isDark ? "#fafafa" : "#0a0a0a",
    muted: isDark ? "#262626" : "#f5f5f5",
    mutedFg: isDark ? "#a1a1a1" : "#696969",
    border: isDark ? "#262626" : "#e5e5e5",
    danger: "#c8283c",
    success: isDark ? "#4ade80" : "#15803d",
  };

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: palette.bg }]}>
      <View style={[styles.header, { borderBottomColor: palette.border }]}>
        <Text style={[styles.listTitle, { color: palette.fg }]}>设置</Text>
      </View>

      {appMode === "local" ? (
        <LocalSettingsView palette={palette} appVersion={appVersion} />
      ) : (
        <RemoteSettingsView palette={palette} appVersion={appVersion} />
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
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  listTitle: {
    fontSize: 20,
    fontWeight: "700",
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 18,
    paddingBottom: 40,
    gap: 22,
  },
  section: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "500",
    paddingHorizontal: 4,
  },
  group: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  infoRow: {
    minHeight: 56,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  infoBody: {
    flex: 1,
    gap: 2,
  },
  inlineSpinner: {
    alignSelf: "flex-start",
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
  iconTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    flex: 1,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
  },
  rowSub: {
    fontSize: 12,
    lineHeight: 17,
  },
  cardBody: {
    padding: 14,
    gap: 14,
  },
  fieldStack: {
    gap: 14,
  },
  fieldBlock: {
    gap: 8,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  chipGrid: {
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
  input: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    fontSize: 16,
  },
  inlineBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  inlineBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  fetchedBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 10,
    gap: 8,
  },
  filterInput: {
    minHeight: 44,
    borderRadius: 8,
    paddingHorizontal: 10,
    fontSize: 15,
  },
  buttonRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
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
  secondaryBtn: {
    minHeight: 46,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  dangerOutlineBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
  },
  dangerOutlineText: {
    fontSize: 13,
    fontWeight: "500",
  },
  birthdayRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  birthdaySep: {
    fontSize: 14,
  },
  selectedCityBar: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingLeft: 12,
    paddingRight: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  selectedCityText: {
    flex: 1,
    fontSize: 14,
  },
  clearCityBtn: {
    minHeight: 44,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  clearCityText: {
    fontSize: 12,
  },
  citySearchRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchCityBtn: {
    minHeight: 46,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  manualCityBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  cityResultList: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  cityResultRow: {
    minHeight: 46,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  hintText: {
    fontSize: 12,
    lineHeight: 17,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
  },
  feedbackText: {
    fontSize: 13,
    lineHeight: 18,
  },
  logoutLabel: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  logoutText: {
    fontSize: 15,
    fontWeight: "600",
  },
  footerBlock: {
    paddingTop: 12,
    gap: 4,
    alignItems: "center",
  },
  footerText: {
    fontSize: 11,
    lineHeight: 16,
    textAlign: "center",
  },
});
