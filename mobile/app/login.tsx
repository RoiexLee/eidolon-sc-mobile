import { ApiError, getAccount } from "@/lib/api";
import { PROVIDER_LABELS, signInFailure, type Provider } from "@/lib/signIn";
import {
  devLoginMobile,
  probeServer,
  startMobileOAuth,
} from "@mobile/adapters/mobileApi";
import { switchAppModeWithReset } from "@mobile/runtime/engineContainer";
import { getActiveServerOrigin, setActiveBearerToken } from "@mobile/runtime/storage";
import { useRouter } from "expo-router";
import { ChevronDown, ChevronUp, RefreshCw, Server } from "lucide-react-native";
import { useCallback, useEffect, useState } from "react";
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

type ProbeResult = {
  providers: Provider[];
  dev_login: boolean;
  contact: string | null;
  mobile_auth?: boolean;
};

export default function LoginScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const origin = getActiveServerOrigin();

  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [loadingProbe, setLoadingProbe] = useState(true);
  const [probeError, setProbeError] = useState<string | null>(null);

  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteCode, setInviteCode] = useState("");
  const [devName, setDevName] = useState("producer");

  const [submitting, setSubmitting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const loadProbe = useCallback(async () => {
    if (!origin) {
      router.replace("/server");
      return;
    }
    setLoadingProbe(true);
    setProbeError(null);
    try {
      const info = await probeServer(origin);
      setProbe(info);
      if (info.mobile_auth !== true) {
        setProbeError("当前服务器未开启移动端登录（mobile_auth），请切换服务器或升级后端。");
      }
    } catch (e) {
      setProbeError(e instanceof Error ? e.message : "无法读取服务器登录配置");
    } finally {
      setLoadingProbe(false);
    }
  }, [origin, router]);

  useEffect(() => {
    void loadProbe();
  }, [loadProbe]);

  const finishSignIn = useCallback(
    async (token: string) => {
      await setActiveBearerToken(token);
      try {
        await getAccount();
        router.replace("/(tabs)/conversations");
      } catch (e) {
        if (e instanceof ApiError && e.status === 428) {
          router.replace("/consent");
          return;
        }
        throw e;
      }
    },
    [router],
  );

  const handleOAuth = useCallback(
    async (provider: Provider) => {
      if (!origin || submitting) return;
      setSubmitting(provider);
      setError(null);
      try {
        const trimmedInvite = inviteCode.trim();
        const res = await startMobileOAuth(origin, provider, {
          invite: trimmedInvite || undefined,
        });
        if (!res.ok) {
          if (res.cancelled && !res.error) {
            return;
          }
          const rawErr = res.error;
          if (!rawErr) {
            setError("登录未完成，请重试。");
            return;
          }
          const translated = signInFailure(rawErr, probe?.contact);
          // Preserve direct Chinese error messages returned from mobileApi when not an error code.
          const isCode = /^[a-z0-9_]+$/i.test(rawErr);
          setError(isCode ? (translated ?? "登录失败，请重试。") : rawErr);
          return;
        }
        await finishSignIn(res.token);
      } catch (e) {
        setError(e instanceof Error ? e.message : "登录失败，请重试");
      } finally {
        setSubmitting(null);
      }
    },
    [finishSignIn, inviteCode, origin, probe?.contact, submitting],
  );

  const handleDevLogin = useCallback(async () => {
    if (!origin || submitting) return;
    const name = devName.trim();
    if (!name) {
      setError("请输入开发登录名称");
      return;
    }
    setSubmitting("dev");
    setError(null);
    try {
      const token = await devLoginMobile(origin, name);
      await finishSignIn(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : "开发登录失败");
    } finally {
      setSubmitting(null);
    }
  }, [devName, finishSignIn, origin, submitting]);

  const handleUseLocalMode = useCallback(async () => {
    if (submitting) return;
    setSubmitting("local");
    try {
      await switchAppModeWithReset("local");
      router.replace("/");
    } finally {
      setSubmitting(null);
    }
  }, [router, submitting]);

  if (!origin) {
    return null;
  }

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
          <View style={styles.brandBlock}>
            <Text style={[styles.title, { color: fg }]}>登录 Eidolon-SC</Text>
            <Text style={[styles.subtitle, { color: mutedFg }]}>和 283 事务所的偶像说说话</Text>
          </View>

          <Pressable
            onPress={() => router.push("/server")}
            disabled={submitting !== null}
            style={({ pressed }) => [
              styles.serverBar,
              { backgroundColor: muted, opacity: pressed ? 0.75 : 1 },
            ]}
          >
            <Server size={16} color={mutedFg} />
            <Text style={[styles.serverText, { color: fg }]} numberOfLines={1}>
              {origin}
            </Text>
            <Text style={[styles.switchLabel, { color: mutedFg }]}>切换</Text>
          </Pressable>

          {loadingProbe ? (
            <View style={styles.loadingBlock}>
              <ActivityIndicator size="small" color={fg} />
              <Text style={[styles.loadingText, { color: mutedFg }]}>正在获取服务器登录方式…</Text>
            </View>
          ) : probeError ? (
            <View style={[styles.errorCard, { borderColor: border }]}>
              <Text style={[styles.errorText, { color: danger }]}>{probeError}</Text>
              <Pressable
                onPress={() => void loadProbe()}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  { borderColor: border, opacity: pressed ? 0.75 : 1 },
                ]}
              >
                <RefreshCw size={15} color={fg} />
                <Text style={[styles.outlineBtnText, { color: fg }]}>重新检测</Text>
              </Pressable>
            </View>
          ) : probe ? (
            <View style={styles.methodsBlock}>
              {probe.providers.length > 0 ? (
                <View style={styles.providerList}>
                  {probe.providers.map((provider) => {
                    const isThisBusy = submitting === provider;
                    return (
                      <Pressable
                        key={provider}
                        disabled={submitting !== null}
                        onPress={() => void handleOAuth(provider)}
                        style={({ pressed }) => [
                          styles.primaryBtn,
                          {
                            backgroundColor: fg,
                            opacity: submitting !== null && !isThisBusy ? 0.5 : pressed ? 0.85 : 1,
                          },
                        ]}
                      >
                        {isThisBusy ? (
                          <ActivityIndicator size="small" color={bg} />
                        ) : (
                          <Text style={[styles.primaryBtnText, { color: bg }]}>
                            使用 {PROVIDER_LABELS[provider]} 登录
                          </Text>
                        )}
                      </Pressable>
                    );
                  })}

                  <Pressable
                    onPress={() => setInviteOpen((v) => !v)}
                    style={styles.inviteToggle}
                  >
                    <Text style={[styles.inviteToggleText, { color: mutedFg }]}>
                      {inviteOpen ? "收起邀请码" : "有邀请码？点击展开填写"}
                    </Text>
                    {inviteOpen ? (
                      <ChevronUp size={16} color={mutedFg} />
                    ) : (
                      <ChevronDown size={16} color={mutedFg} />
                    )}
                  </Pressable>

                  {inviteOpen ? (
                    <TextInput
                      value={inviteCode}
                      onChangeText={setInviteCode}
                      placeholder="输入邀请码（仅首次受邀注册时需要）"
                      placeholderTextColor={mutedFg}
                      autoCapitalize="none"
                      autoCorrect={false}
                      editable={submitting === null}
                      style={[styles.input, { backgroundColor: muted, color: fg }]}
                    />
                  ) : null}
                </View>
              ) : null}

              {probe.dev_login ? (
                <View
                  style={[
                    styles.devBlock,
                    probe.providers.length > 0 && {
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: border,
                      paddingTop: 20,
                    },
                  ]}
                >
                  <Text style={[styles.devLabel, { color: mutedFg }]}>开发模式登录</Text>
                  <TextInput
                    value={devName}
                    onChangeText={setDevName}
                    placeholder="输入开发账号名称"
                    placeholderTextColor={mutedFg}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="go"
                    editable={submitting === null}
                    onSubmitEditing={() => void handleDevLogin()}
                    style={[styles.input, { backgroundColor: muted, color: fg }]}
                  />
                  <Pressable
                    disabled={submitting !== null || !devName.trim()}
                    onPress={() => void handleDevLogin()}
                    style={({ pressed }) => [
                      styles.outlineBtn,
                      {
                        borderColor: border,
                        backgroundColor: probe.providers.length === 0 ? fg : bg,
                        opacity:
                          submitting !== null || !devName.trim() ? 0.45 : pressed ? 0.8 : 1,
                      },
                    ]}
                  >
                    {submitting === "dev" ? (
                      <ActivityIndicator
                        size="small"
                        color={probe.providers.length === 0 ? bg : fg}
                      />
                    ) : (
                      <Text
                        style={[
                          styles.outlineBtnText,
                          { color: probe.providers.length === 0 ? bg : fg },
                        ]}
                      >
                        开发登录
                      </Text>
                    )}
                  </Pressable>
                </View>
              ) : null}

              {error ? <Text style={[styles.errorText, { color: danger }]}>{error}</Text> : null}
            </View>
          ) : null}

          <Pressable
            disabled={submitting !== null}
            onPress={() => void handleUseLocalMode()}
            style={({ pressed }) => [
              styles.localEscapeBtn,
              { borderColor: border, opacity: submitting !== null ? 0.5 : pressed ? 0.75 : 1 },
            ]}
          >
            <Text style={[styles.localEscapeText, { color: mutedFg }]}>
              改用纯本地独立模式（无需服务器，内置 29 位角色）
            </Text>
          </Pressable>

          <Text style={[styles.disclaimer, { color: mutedFg }]}>
            非官方粉丝作品，与版权方无关；角色由 AI 扮演。
          </Text>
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
    flexGrow: 1,
    paddingHorizontal: 20,
    paddingTop: 48,
    paddingBottom: 32,
    gap: 20,
  },
  brandBlock: {
    gap: 6,
  },
  title: {
    fontSize: 24,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
  },
  serverBar: {
    minHeight: 44,
    borderRadius: 10,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  serverText: {
    flex: 1,
    fontSize: 13,
  },
  switchLabel: {
    fontSize: 13,
    fontWeight: "500",
  },
  loadingBlock: {
    paddingVertical: 32,
    alignItems: "center",
    gap: 10,
  },
  loadingText: {
    fontSize: 13,
  },
  errorCard: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 16,
    gap: 12,
  },
  methodsBlock: {
    gap: 20,
  },
  providerList: {
    gap: 12,
  },
  primaryBtn: {
    height: 48,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
  inviteToggle: {
    minHeight: 36,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
  },
  inviteToggleText: {
    fontSize: 13,
  },
  devBlock: {
    gap: 10,
  },
  devLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  input: {
    minHeight: 46,
    borderRadius: 10,
    paddingHorizontal: 14,
    fontSize: 16,
  },
  outlineBtn: {
    height: 46,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  outlineBtnText: {
    fontSize: 15,
    fontWeight: "500",
  },
  errorText: {
    fontSize: 13,
    lineHeight: 19,
  },
  localEscapeBtn: {
    marginTop: 8,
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
  disclaimer: {
    marginTop: "auto",
    paddingTop: 24,
    fontSize: 11,
    lineHeight: 16,
    textAlign: "center",
  },
});
