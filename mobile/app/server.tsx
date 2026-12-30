import {
  clearPrivateMediaCache,
  probeServer,
  reloadAppForContextSwitch,
} from "@mobile/adapters/mobileApi";
import { switchAppModeWithReset } from "@mobile/runtime/engineContainer";
import { validateServerOrigin } from "@mobile/runtime/serverOrigin";
import {
  getActiveServerOrigin,
  getAppMode,
  getBootState,
  setActiveServerOrigin,
} from "@mobile/runtime/storage";
import { useRouter } from "expo-router";
import { ArrowLeft, Check, Server } from "lucide-react-native";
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

export default function ServerScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const boot = useMemo(() => getBootState(), []);
  const currentOrigin = getActiveServerOrigin();

  const [input, setInput] = useState(currentOrigin ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probeSummary, setProbeSummary] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const canGoBack = router.canGoBack();

  const handleConnect = useCallback(
    async (rawInput?: string) => {
      if (busy) return;
      const target = rawInput ?? input;
      setError(null);
      setProbeSummary(null);

      const check = validateServerOrigin(target);
      if (!check.ok) {
        setError(check.reason);
        return;
      }

      setBusy(true);
      try {
        const info = await probeServer(check.origin);
        if (info.mobile_auth !== true) {
          setError("该服务器尚未启用移动端认证（mobile_auth），请确认服务端版本并更新后重试。");
          return;
        }
        if (info.providers.length === 0 && !info.dev_login) {
          setError("该服务器当前未配置任何可用的登录方式。");
          return;
        }

        const methods: string[] = [
          ...info.providers.map((p) => (p === "github" ? "GitHub" : "Google")),
          ...(info.dev_login ? ["开发登录"] : []),
        ];
        setProbeSummary(`已检测到登录方式：${methods.join("、")}`);

        const prevMode = getAppMode();
        const prevOrigin = getActiveServerOrigin();
        await setActiveServerOrigin(check.origin);

        if (prevOrigin && prevOrigin !== check.origin) {
          await clearPrivateMediaCache().catch(() => {});
        }

        if (prevMode !== "remote") {
          await switchAppModeWithReset("remote");
          router.replace("/login");
        } else if (prevOrigin && prevOrigin !== check.origin) {
          await reloadAppForContextSwitch().catch(() => {});
        } else {
          router.replace("/login");
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "无法连接到该服务器，请检查地址与网络");
      } finally {
        setBusy(false);
      }
    },
    [busy, input, router],
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View style={[styles.topBar, { borderBottomColor: border }]}>
          {canGoBack ? (
            <Pressable
              onPress={() => router.back()}
              accessibilityRole="button"
              accessibilityLabel="返回"
              style={styles.backBtn}
            >
              <ArrowLeft size={22} color={fg} />
            </Pressable>
          ) : (
            <View style={styles.backPlaceholder} />
          )}
          <Text style={[styles.topBarTitle, { color: fg }]}>服务器</Text>
          <View style={styles.backPlaceholder} />
        </View>

        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <View style={styles.headerBlock}>
            <View style={[styles.iconCircle, { backgroundColor: muted }]}>
              <Server size={24} color={fg} />
            </View>
            <Text style={[styles.title, { color: fg }]}>连接 Eidolon-SC 服务器</Text>
            <Text style={[styles.subtitle, { color: mutedFg }]}>
              输入你的自托管服务器地址。公网服务器必须使用 HTTPS，局域网或 Tailscale 地址可使用 HTTP。
            </Text>
          </View>

          <View style={styles.form}>
            <Text style={[styles.label, { color: fg }]}>服务器地址</Text>
            <TextInput
              value={input}
              onChangeText={(text) => {
                setInput(text);
                if (error) setError(null);
              }}
              placeholder="https://eidolon.example.com"
              placeholderTextColor={mutedFg}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              editable={!busy}
              onSubmitEditing={() => void handleConnect()}
              style={[
                styles.input,
                { backgroundColor: muted, color: fg, borderColor: error ? danger : "transparent" },
              ]}
            />

            {error ? <Text style={[styles.errorText, { color: danger }]}>{error}</Text> : null}
            {probeSummary ? (
              <Text style={[styles.probeText, { color: mutedFg }]}>{probeSummary}</Text>
            ) : null}

            <Pressable
              onPress={() => void handleConnect()}
              disabled={busy || !input.trim()}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: fg,
                  opacity: busy || !input.trim() ? 0.4 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {busy ? (
                <ActivityIndicator size="small" color={bg} />
              ) : (
                <Text style={[styles.primaryBtnText, { color: bg }]}>检测并连接</Text>
              )}
            </Pressable>
          </View>

          {boot.savedOrigins.length > 0 ? (
            <View style={styles.historySection}>
              <Text style={[styles.sectionLabel, { color: mutedFg }]}>最近使用过的服务器</Text>
              <View style={[styles.historyList, { borderColor: border }]}>
                {boot.savedOrigins.map((origin, idx) => {
                  const isActive = origin === currentOrigin && getAppMode() === "remote";
                  return (
                    <Pressable
                      key={origin}
                      disabled={busy}
                      onPress={() => {
                        setInput(origin);
                        setError(null);
                      }}
                      style={({ pressed }) => [
                        styles.historyRow,
                        idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: border },
                        { backgroundColor: pressed ? muted : bg },
                      ]}
                    >
                      <Text style={[styles.historyOrigin, { color: fg }]} numberOfLines={1}>
                        {origin}
                      </Text>
                      {isActive ? (
                        <View style={styles.activeBadge}>
                          <Check size={14} color={mutedFg} />
                          <Text style={[styles.activeBadgeText, { color: mutedFg }]}>当前</Text>
                        </View>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <Pressable
            disabled={busy}
            onPress={() => {
              void (async () => {
                setBusy(true);
                try {
                  await switchAppModeWithReset("local");
                  router.replace("/");
                } finally {
                  setBusy(false);
                }
              })();
            }}
            style={({ pressed }) => [
              styles.localEscapeBtn,
              { borderColor: border, opacity: busy ? 0.5 : pressed ? 0.75 : 1 },
            ]}
          >
            <Text style={[styles.localEscapeText, { color: mutedFg }]}>
              改用纯本地独立模式（无需服务器，填 API Key 即聊）
            </Text>
          </Pressable>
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
  topBar: {
    height: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  backPlaceholder: {
    width: 44,
    height: 44,
  },
  topBarTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 28,
    paddingBottom: 40,
    gap: 24,
  },
  headerBlock: {
    gap: 10,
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
    fontSize: 22,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
  },
  form: {
    gap: 10,
  },
  label: {
    fontSize: 14,
    fontWeight: "500",
  },
  input: {
    minHeight: 48,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  probeText: {
    fontSize: 12,
    lineHeight: 16,
  },
  primaryBtn: {
    marginTop: 6,
    height: 48,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  historySection: {
    gap: 8,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  historyList: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  historyRow: {
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  historyOrigin: {
    flex: 1,
    fontSize: 14,
  },
  activeBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  activeBadgeText: {
    fontSize: 12,
  },
  localEscapeBtn: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  localEscapeText: {
    fontSize: 13,
    textAlign: "center",
  },
});
