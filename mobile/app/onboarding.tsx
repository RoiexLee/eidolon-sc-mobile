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
import { emitAppEvent } from "@mobile/runtime/appEvents";
import { getLocalLlmSettings, saveLocalLlmSettings } from "@mobile/runtime/storage";
import { useRouter } from "expo-router";
import {
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  RefreshCw,
  Server,
  Sparkles,
} from "lucide-react-native";
import { useCallback, useMemo, useState } from "react";
import {
  ActivityIndicator,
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

const REASONING_OPTIONS: Array<{ value: ReasoningEffort | null; label: string; openaiOnly?: boolean }> = [
  { value: null, label: "不设置" },
  { value: "none", label: "关闭" },
  { value: "minimal", label: "极低", openaiOnly: true },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "xhigh", label: "极高" },
];

export default function OnboardingScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();

  const existing = useMemo(() => getLocalLlmSettings(), []);
  const initialPreset = useMemo(
    () =>
      (existing?.chat.providerId ? findProviderPreset(existing.chat.providerId) : undefined) ??
      LLM_PROVIDER_PRESETS[0],
    [existing?.chat.providerId],
  );

  const [providerId, setProviderId] = useState<string>(
    existing?.chat.providerId ?? initialPreset?.id ?? "custom",
  );
  const [protocol, setProtocol] = useState<LlmProtocol>(
    existing?.chat.protocol ?? initialPreset?.protocol ?? "openai",
  );
  const [baseUrl, setBaseUrl] = useState<string>(
    existing?.chat.baseUrl ?? initialPreset?.baseUrl ?? "",
  );
  const [apiKey, setApiKey] = useState<string>(existing?.chat.apiKey ?? "");
  const [showKey, setShowKey] = useState(false);
  const [model, setModel] = useState<string>(
    existing?.chat.model ?? initialPreset?.defaultModel ?? "",
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort | null>(
    existing?.chat.reasoningEffort ?? null,
  );

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [modelFilter, setModelFilter] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchNotice, setFetchNotice] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const activePreset = useMemo(() => findProviderPreset(providerId), [providerId]);
  const urlCheck = useMemo(() => normalizeLlmBaseUrl(baseUrl), [baseUrl]);

  const visibleFetchedModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    const filtered = q
      ? fetchedModels.filter((id) => id.toLowerCase().includes(q))
      : fetchedModels;
    return filtered.slice(0, 40);
  }, [fetchedModels, modelFilter]);

  const handleSelectPreset = useCallback((id: string) => {
    const preset = findProviderPreset(id);
    if (!preset) return;
    setProviderId(preset.id);
    setProtocol(preset.protocol);
    setBaseUrl(preset.baseUrl);
    setModel(preset.defaultModel);
    if (preset.protocol === "anthropic") {
      setReasoningEffort((prev) => (prev === "minimal" ? null : prev));
    }
    if (!preset.baseUrl) {
      setAdvancedOpen(true);
    }
    setFetchedModels([]);
    setModelFilter("");
    setFetchNotice(null);
    setError(null);
  }, []);

  const handleFetchModels = useCallback(async () => {
    if (fetchingModels || testing) return;
    setFetchNotice(null);
    const check = normalizeLlmBaseUrl(baseUrl);
    if (!check.ok) {
      setAdvancedOpen(true);
      setFetchNotice(`请先修正接口地址：${check.reason}`);
      return;
    }
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setFetchNotice("请先填写 API Key 再拉取可用模型列表。");
      return;
    }

    setFetchingModels(true);
    try {
      const models = await listLlmModels(protocol, check.url, trimmedKey);
      setFetchedModels(models);
      setModelFilter("");
      if (models.length === 0) {
        setFetchNotice("服务商返回了空模型列表，请直接手填模型 ID。");
      } else {
        setFetchNotice(`已拉取 ${models.length} 个模型，点击即可选用。`);
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : "网络或接口异常";
      setFetchNotice(`拉取模型列表失败（${reason}），可直接手填模型 ID 保存。`);
    } finally {
      setFetchingModels(false);
    }
  }, [apiKey, baseUrl, fetchingModels, protocol, testing]);

  const buildValidatedConfig = useCallback((): LlmEndpointConfig | null => {
    setError(null);
    const check = normalizeLlmBaseUrl(baseUrl);
    if (!check.ok) {
      setAdvancedOpen(true);
      setError(`接口地址无效：${check.reason}`);
      return null;
    }
    const trimmedKey = apiKey.trim();
    if (!trimmedKey) {
      setError("请填写 API Key");
      return null;
    }
    const trimmedModel = model.trim();
    if (!trimmedModel) {
      setError("请选择或填写模型 ID");
      return null;
    }
    return {
      providerId,
      protocol,
      baseUrl: check.url,
      apiKey: trimmedKey,
      model: trimmedModel,
      reasoningEffort: reasoningEffort ?? null,
    };
  }, [apiKey, baseUrl, model, protocol, providerId, reasoningEffort]);

  const persistAndEnter = useCallback(
    (chatConfig: LlmEndpointConfig) => {
      const prev = getLocalLlmSettings();
      const next: LocalLlmSettings = {
        ...(prev ?? { chat: chatConfig }),
        chat: chatConfig,
      };
      saveLocalLlmSettings(next);
      emitAppEvent("own-keys");
      router.replace("/(tabs)/conversations");
    },
    [router],
  );

  const handleTestAndEnter = useCallback(async () => {
    if (testing) return;
    const config = buildValidatedConfig();
    if (!config) return;

    setTesting(true);
    try {
      const result = await testLlmConnection(config);
      persistAndEnter({
        ...config,
        baseUrl: result.baseUrl,
        model: result.model,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "连接测试失败，请检查密钥、地址或模型 ID");
    } finally {
      setTesting(false);
    }
  }, [buildValidatedConfig, persistAndEnter, testing]);

  const handleSkipTestAndSave = useCallback(() => {
    if (testing) return;
    const config = buildValidatedConfig();
    if (!config) return;
    persistAndEnter(config);
  }, [buildValidatedConfig, persistAndEnter, testing]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.headerBlock}>
            <View style={[styles.iconCircle, { backgroundColor: muted }]}>
              <Sparkles size={22} color={fg} />
            </View>
            <Text style={[styles.title, { color: fg }]}>欢迎使用 Eidolon-SC</Text>
            <Text style={[styles.subtitle, { color: mutedFg }]}>
              29 位角色已内置，对话与记忆仅存于本机。填写一个大语言模型 API Key 即可直接开始聊天。
            </Text>
          </View>

          {/* Provider presets */}
          <View style={styles.section}>
            <Text style={[styles.label, { color: fg }]}>选择模型服务商</Text>
            <View style={styles.chipGrid}>
              {LLM_PROVIDER_PRESETS.map((preset) => {
                const selected = preset.id === providerId;
                return (
                  <Pressable
                    key={preset.id}
                    disabled={testing}
                    onPress={() => handleSelectPreset(preset.id)}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.chip,
                      {
                        backgroundColor: selected ? fg : muted,
                        borderColor: selected ? fg : border,
                        opacity: pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.chipText,
                        { color: selected ? bg : fg },
                      ]}
                    >
                      {preset.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {activePreset?.note ? (
              <Text style={[styles.hintText, { color: mutedFg }]}>{activePreset.note}</Text>
            ) : null}
          </View>

          {/* API Key */}
          <View style={styles.section}>
            <Text style={[styles.label, { color: fg }]}>API Key</Text>
            <View style={[styles.secretRow, { backgroundColor: muted, borderColor: border }]}>
              <TextInput
                value={apiKey}
                onChangeText={(text) => {
                  setApiKey(text);
                  if (error) setError(null);
                }}
                placeholder={activePreset?.placeholderKey || "sk-..."}
                placeholderTextColor={mutedFg}
                secureTextEntry={!showKey}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!testing}
                style={[styles.secretInput, { color: fg }]}
              />
              <Pressable
                onPress={() => setShowKey((v) => !v)}
                accessibilityRole="button"
                accessibilityLabel={showKey ? "隐藏密钥" : "显示密钥"}
                style={styles.eyeBtn}
              >
                {showKey ? (
                  <EyeOff size={18} color={mutedFg} />
                ) : (
                  <Eye size={18} color={mutedFg} />
                )}
              </Pressable>
            </View>
            <Text style={[styles.hintText, { color: mutedFg }]}>
              密钥将加密保存在设备本机，仅在发消息时直连你选择的服务商。
            </Text>
          </View>

          {/* Model selection (3 tiers: recommended chips / fetch / manual) */}
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.label, { color: fg }]}>模型</Text>
              <Pressable
                disabled={fetchingModels || testing}
                onPress={() => void handleFetchModels()}
                accessibilityRole="button"
                style={({ pressed }) => [
                  styles.fetchBtn,
                  {
                    borderColor: border,
                    backgroundColor: pressed ? muted : bg,
                    opacity: fetchingModels || testing ? 0.5 : 1,
                  },
                ]}
              >
                {fetchingModels ? (
                  <ActivityIndicator size="small" color={fg} />
                ) : (
                  <RefreshCw size={14} color={fg} />
                )}
                <Text style={[styles.fetchBtnText, { color: fg }]}>
                  {fetchingModels ? "拉取中…" : "拉取模型列表"}
                </Text>
              </Pressable>
            </View>

            {activePreset && activePreset.models.length > 0 ? (
              <View style={styles.chipGrid}>
                {activePreset.models.map((option) => {
                  const selected = model.trim() === option.id;
                  return (
                    <Pressable
                      key={option.id}
                      disabled={testing}
                      onPress={() => {
                        setModel(option.id);
                        if (error) setError(null);
                      }}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.chip,
                        {
                          backgroundColor: selected ? fg : muted,
                          borderColor: selected ? fg : border,
                          opacity: pressed ? 0.8 : 1,
                        },
                      ]}
                    >
                      <Text style={[styles.chipText, { color: selected ? bg : fg }]}>
                        {option.label}
                        {option.recommended ? " · 推荐" : ""}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {fetchNotice ? (
              <Text style={[styles.hintText, { color: mutedFg }]}>{fetchNotice}</Text>
            ) : null}

            {fetchedModels.length > 0 ? (
              <View style={[styles.fetchedBox, { borderColor: border, backgroundColor: bg }]}>
                {fetchedModels.length > 12 ? (
                  <TextInput
                    value={modelFilter}
                    onChangeText={setModelFilter}
                    placeholder="输入关键词筛选拉取的模型…"
                    placeholderTextColor={mutedFg}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={[styles.filterInput, { backgroundColor: muted, color: fg }]}
                  />
                ) : null}
                <View style={styles.chipGrid}>
                  {visibleFetchedModels.map((id) => {
                    const selected = model.trim() === id;
                    return (
                      <Pressable
                        key={id}
                        disabled={testing}
                        onPress={() => {
                          setModel(id);
                          if (error) setError(null);
                        }}
                        style={({ pressed }) => [
                          styles.chip,
                          {
                            backgroundColor: selected ? fg : muted,
                            borderColor: selected ? fg : border,
                            opacity: pressed ? 0.8 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[styles.chipText, { color: selected ? bg : fg }]}
                          numberOfLines={1}
                        >
                          {id}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                {fetchedModels.length > visibleFetchedModels.length ? (
                  <Text style={[styles.hintText, { color: mutedFg }]}>
                    仅显示前 {visibleFetchedModels.length} 项，可通过上方输入框搜索更多模型。
                  </Text>
                ) : null}
              </View>
            ) : null}

            <TextInput
              value={model}
              onChangeText={(text) => {
                setModel(text);
                if (error) setError(null);
              }}
              placeholder="直接填写模型 ID（例如 deepseek-chat / claude-sonnet-4-5）"
              placeholderTextColor={mutedFg}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!testing}
              style={[styles.input, { backgroundColor: muted, color: fg, borderColor: border }]}
            />
          </View>

          {/* Collapsible Advanced Configuration */}
          <View style={[styles.advancedCard, { borderColor: border }]}>
            <Pressable
              onPress={() => setAdvancedOpen((v) => !v)}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.advancedToggle,
                { backgroundColor: pressed ? muted : bg },
              ]}
            >
              <Text style={[styles.advancedToggleText, { color: fg }]}>高级配置</Text>
              <View style={styles.advancedToggleRight}>
                <Text style={[styles.advancedSummary, { color: mutedFg }]} numberOfLines={1}>
                  {protocol === "anthropic" ? "Anthropic" : "OpenAI 兼容"}
                </Text>
                {advancedOpen ? (
                  <ChevronUp size={18} color={mutedFg} />
                ) : (
                  <ChevronDown size={18} color={mutedFg} />
                )}
              </View>
            </Pressable>

            {advancedOpen ? (
              <View style={[styles.advancedBody, { borderTopColor: border }]}>
                <View style={styles.subField}>
                  <Text style={[styles.subLabel, { color: fg }]}>接口地址（Base URL）</Text>
                  <TextInput
                    value={baseUrl}
                    onChangeText={(text) => {
                      setBaseUrl(text);
                      if (error) setError(null);
                    }}
                    placeholder="https://api.openai.com/v1"
                    placeholderTextColor={mutedFg}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    editable={!testing}
                    style={[
                      styles.input,
                      {
                        backgroundColor: muted,
                        color: fg,
                        borderColor: baseUrl.trim() && !urlCheck.ok ? danger : border,
                      },
                    ]}
                  />
                  {baseUrl.trim() ? (
                    urlCheck.ok ? (
                      <Text style={[styles.hintText, { color: mutedFg }]}>
                        实际请求地址：{urlCheck.url}
                      </Text>
                    ) : (
                      <Text style={[styles.errorInline, { color: danger }]}>
                        {urlCheck.reason}
                      </Text>
                    )
                  ) : null}
                </View>

                <View style={styles.subField}>
                  <Text style={[styles.subLabel, { color: fg }]}>接口协议</Text>
                  <View style={styles.chipGrid}>
                    {(
                      [
                        { id: "openai", label: "OpenAI 兼容" },
                        { id: "anthropic", label: "Anthropic" },
                      ] as const
                    ).map((item) => {
                      const selected = protocol === item.id;
                      return (
                        <Pressable
                          key={item.id}
                          disabled={testing}
                          onPress={() => {
                            setProtocol(item.id);
                            if (item.id === "anthropic" && reasoningEffort === "minimal") {
                              setReasoningEffort(null);
                            }
                          }}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: selected ? fg : muted,
                              borderColor: selected ? fg : border,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: selected ? bg : fg }]}>
                            {item.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                <View style={styles.subField}>
                  <Text style={[styles.subLabel, { color: fg }]}>思考力度（可选）</Text>
                  <View style={styles.chipGrid}>
                    {REASONING_OPTIONS.filter(
                      (opt) => !(opt.openaiOnly && protocol === "anthropic"),
                    ).map((opt) => {
                      const selected = reasoningEffort === opt.value;
                      return (
                        <Pressable
                          key={opt.value ?? "unset"}
                          disabled={testing}
                          onPress={() => setReasoningEffort(opt.value)}
                          style={[
                            styles.chip,
                            {
                              backgroundColor: selected ? fg : muted,
                              borderColor: selected ? fg : border,
                            },
                          ]}
                        >
                          <Text style={[styles.chipText, { color: selected ? bg : fg }]}>
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </View>
            ) : null}
          </View>

          {error ? <Text style={[styles.errorText, { color: danger }]}>{error}</Text> : null}

          {/* Primary & Secondary CTAs */}
          <View style={styles.actions}>
            <Pressable
              disabled={testing}
              onPress={() => void handleTestAndEnter()}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: fg,
                  opacity: testing ? 0.65 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {testing ? (
                <View style={styles.btnLoadingRow}>
                  <ActivityIndicator size="small" color={bg} />
                  <Text style={[styles.primaryBtnText, { color: bg }]}>正在测试连接…</Text>
                </View>
              ) : (
                <Text style={[styles.primaryBtnText, { color: bg }]}>测试连接并开始聊天</Text>
              )}
            </Pressable>

            <Pressable
              disabled={testing}
              onPress={handleSkipTestAndSave}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.secondaryBtn,
                {
                  borderColor: border,
                  backgroundColor: pressed ? muted : bg,
                  opacity: testing ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[styles.secondaryBtnText, { color: fg }]}>
                跳过测试，直接保存进入
              </Text>
            </Pressable>
          </View>

          {/* Subtle Remote server entry */}
          <View style={styles.footerArea}>
            <Pressable
              disabled={testing}
              onPress={() => router.push("/server")}
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.serverEntryBtn,
                { opacity: pressed ? 0.65 : 1 },
              ]}
            >
              <Server size={15} color={mutedFg} />
              <Text style={[styles.serverEntryText, { color: mutedFg }]}>
                连接已部署的 Eidolon-SC 自托管服务器
              </Text>
            </Pressable>

            <Text style={[styles.disclaimer, { color: mutedFg }]}>
              非官方粉丝作品，与版权方无关；角色由 AI 扮演。
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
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
  content: {
    paddingHorizontal: 20,
    paddingTop: 28,
    paddingBottom: 36,
    gap: 20,
  },
  headerBlock: {
    gap: 8,
  },
  iconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 4,
  },
  title: {
    fontSize: 24,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
  },
  section: {
    gap: 8,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  label: {
    fontSize: 14,
    fontWeight: "600",
  },
  subField: {
    gap: 8,
  },
  subLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  chipGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    minHeight: 44,
    paddingHorizontal: 14,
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
    minHeight: 48,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 14,
    paddingRight: 4,
  },
  secretInput: {
    flex: 1,
    minHeight: 46,
    fontSize: 16,
  },
  eyeBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  input: {
    minHeight: 48,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  fetchBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  fetchBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  fetchedBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
    gap: 10,
  },
  filterInput: {
    minHeight: 44,
    borderRadius: 8,
    paddingHorizontal: 12,
    fontSize: 15,
  },
  advancedCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  advancedToggle: {
    minHeight: 48,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  advancedToggleText: {
    fontSize: 14,
    fontWeight: "500",
  },
  advancedToggleRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  advancedSummary: {
    fontSize: 12,
  },
  advancedBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: 14,
    gap: 16,
  },
  hintText: {
    fontSize: 12,
    lineHeight: 17,
  },
  errorInline: {
    fontSize: 12,
    lineHeight: 17,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 19,
  },
  actions: {
    gap: 10,
    marginTop: 4,
  },
  primaryBtn: {
    height: 48,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  btnLoadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  secondaryBtn: {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
  footerArea: {
    marginTop: 8,
    alignItems: "center",
    gap: 12,
  },
  serverEntryBtn: {
    minHeight: 44,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  serverEntryText: {
    fontSize: 13,
    textDecorationLine: "underline",
  },
  disclaimer: {
    fontSize: 11,
    lineHeight: 16,
    textAlign: "center",
  },
});
