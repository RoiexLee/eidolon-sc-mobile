import { agreeToTerms, logout } from "@/lib/api";
import { clearPrivateMediaCache } from "@mobile/adapters/mobileApi";
import { getActiveServerOrigin, setActiveBearerToken } from "@mobile/runtime/storage";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { Check, ExternalLink, ShieldCheck } from "lucide-react-native";
import { useCallback, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export default function ConsentScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const origin = getActiveServerOrigin();

  const [agreedTerms, setAgreedTerms] = useState(false);
  const [atLeast13, setAtLeast13] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const danger = "#c8283c";

  const canContinue = agreedTerms && atLeast13 && !submitting;

  const openLegalDoc = useCallback(
    async (path: "/privacy" | "/terms") => {
      if (!origin) return;
      await WebBrowser.openBrowserAsync(`${origin}${path}`).catch(() => {});
    },
    [origin],
  );

  const handleContinue = useCallback(async () => {
    if (!canContinue) return;
    setSubmitting(true);
    setError(null);
    try {
      await agreeToTerms();
      router.replace("/(tabs)/conversations");
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交确认失败，请重试");
    } finally {
      setSubmitting(false);
    }
  }, [canContinue, router]);

  const handleSignOut = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await logout().catch(() => {});
      await setActiveBearerToken(null);
      await clearPrivateMediaCache().catch(() => {});
      router.replace("/login");
    } finally {
      setSubmitting(false);
    }
  }, [router, submitting]);

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: bg }]}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerBlock}>
          <View style={[styles.iconCircle, { backgroundColor: muted }]}>
            <ShieldCheck size={24} color={fg} />
          </View>
          <Text style={[styles.title, { color: fg }]}>开始之前</Text>
          <Text style={[styles.subtitle, { color: mutedFg }]}>
            在进入对话前，请阅读并确认当前服务器的隐私政策与使用条款。
          </Text>
        </View>

        {origin ? (
          <View style={[styles.linkGroup, { borderColor: border }]}>
            <Pressable
              onPress={() => void openLegalDoc("/privacy")}
              style={({ pressed }) => [
                styles.linkRow,
                { backgroundColor: pressed ? muted : bg },
              ]}
            >
              <Text style={[styles.linkText, { color: fg }]}>查看隐私政策</Text>
              <ExternalLink size={16} color={mutedFg} />
            </Pressable>
            <Pressable
              onPress={() => void openLegalDoc("/terms")}
              style={({ pressed }) => [
                styles.linkRow,
                {
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: border,
                  backgroundColor: pressed ? muted : bg,
                },
              ]}
            >
              <Text style={[styles.linkText, { color: fg }]}>查看使用条款</Text>
              <ExternalLink size={16} color={mutedFg} />
            </Pressable>
          </View>
        ) : null}

        <View style={styles.checksBlock}>
          <Pressable
            onPress={() => setAgreedTerms((v) => !v)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: agreedTerms }}
            style={styles.checkRow}
          >
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: agreedTerms ? fg : mutedFg,
                  backgroundColor: agreedTerms ? fg : "transparent",
                },
              ]}
            >
              {agreedTerms ? <Check size={14} color={bg} strokeWidth={3} /> : null}
            </View>
            <Text style={[styles.checkLabel, { color: fg }]}>
              我已阅读并同意隐私政策与使用条款
            </Text>
          </Pressable>

          <Pressable
            onPress={() => setAtLeast13((v) => !v)}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: atLeast13 }}
            style={styles.checkRow}
          >
            <View
              style={[
                styles.checkbox,
                {
                  borderColor: atLeast13 ? fg : mutedFg,
                  backgroundColor: atLeast13 ? fg : "transparent",
                },
              ]}
            >
              {atLeast13 ? <Check size={14} color={bg} strokeWidth={3} /> : null}
            </View>
            <Text style={[styles.checkLabel, { color: fg }]}>我确认自己已年满 13 周岁</Text>
          </Pressable>
        </View>

        {error ? <Text style={[styles.errorText, { color: danger }]}>{error}</Text> : null}

        <View style={styles.actions}>
          <Pressable
            disabled={!canContinue}
            onPress={() => void handleContinue()}
            style={({ pressed }) => [
              styles.primaryBtn,
              {
                backgroundColor: fg,
                opacity: !canContinue ? 0.35 : pressed ? 0.85 : 1,
              },
            ]}
          >
            {submitting ? (
              <ActivityIndicator size="small" color={bg} />
            ) : (
              <Text style={[styles.primaryBtnText, { color: bg }]}>同意并继续</Text>
            )}
          </Pressable>

          <Pressable
            disabled={submitting}
            onPress={() => void handleSignOut()}
            style={({ pressed }) => [
              styles.ghostBtn,
              { opacity: submitting ? 0.4 : pressed ? 0.7 : 1 },
            ]}
          >
            <Text style={[styles.ghostBtnText, { color: mutedFg }]}>退出登录</Text>
          </Pressable>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: 20,
    paddingTop: 48,
    paddingBottom: 32,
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
    fontSize: 24,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
  },
  linkGroup: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  linkRow: {
    minHeight: 48,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  linkText: {
    fontSize: 15,
  },
  checksBlock: {
    gap: 8,
  },
  checkRow: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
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
  checkLabel: {
    flex: 1,
    fontSize: 15,
    lineHeight: 21,
  },
  errorText: {
    fontSize: 13,
    lineHeight: 18,
  },
  actions: {
    gap: 10,
    marginTop: 8,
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
  ghostBtn: {
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  ghostBtnText: {
    fontSize: 14,
    fontWeight: "500",
  },
});
