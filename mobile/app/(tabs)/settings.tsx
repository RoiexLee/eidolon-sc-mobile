import { getAccount, logout, type Account } from "@/lib/api";
import { PROVIDER_LABELS } from "@/lib/signIn";
import {
  clearPrivateMediaCache,
  reloadAppForContextSwitch,
} from "@mobile/adapters/mobileApi";
import {
  getActiveServerOrigin,
  getBootState,
  setActiveBearerToken,
  setActiveServerOrigin,
} from "@mobile/runtime/storage";
import Constants from "expo-constants";
import { useFocusEffect, useRouter } from "expo-router";
import { ChevronRight, LogOut, Server, User } from "lucide-react-native";
import { useCallback, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

export default function SettingsScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();

  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const origin = getActiveServerOrigin();
  const savedOrigins = getBootState().savedOrigins.filter((item) => item !== origin);
  const appVersion = Constants.expoConfig?.version ?? "0.1.0";

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const hangUpRed = "#c8283c";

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

  const signInSummary =
    account && account.sign_in_methods.length > 0
      ? account.sign_in_methods
          .map((m) => `${PROVIDER_LABELS[m.provider]}（${m.display_name}）`)
          .join("、")
      : account
        ? "开发登录"
        : "";

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Text style={[styles.listTitle, { color: fg }]}>设置</Text>
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: mutedFg }]}>账号</Text>
          <View style={[styles.group, { borderColor: border }]}>
            <View style={styles.infoRow}>
              <User size={20} color={mutedFg} />
              <View style={styles.infoBody}>
                {loading && !account ? (
                  <ActivityIndicator size="small" color={fg} style={styles.inlineSpinner} />
                ) : (
                  <>
                    <Text style={[styles.rowTitle, { color: fg }]}>
                      {account?.name ?? "未获取到身份"}
                    </Text>
                    <Text style={[styles.rowSub, { color: mutedFg }]} numberOfLines={2}>
                      {error || signInSummary || "—"}
                    </Text>
                  </>
                )}
              </View>
            </View>
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: mutedFg }]}>服务器</Text>
          <View style={[styles.group, { borderColor: border }]}>
            <View style={styles.infoRow}>
              <Server size={20} color={mutedFg} />
              <View style={styles.infoBody}>
                <Text style={[styles.rowTitle, { color: fg }]}>当前服务器</Text>
                <Text style={[styles.rowSub, { color: mutedFg }]} numberOfLines={1}>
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
                  borderTopColor: border,
                  backgroundColor: pressed ? muted : bg,
                },
              ]}
            >
              <Text style={[styles.rowTitle, { color: fg }]}>连接或切换其他服务器</Text>
              <ChevronRight size={18} color={mutedFg} />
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
                    borderTopColor: border,
                    backgroundColor: pressed ? muted : bg,
                  },
                ]}
              >
                <View style={styles.infoBody}>
                  <Text style={[styles.rowTitle, { color: fg }]} numberOfLines={1}>
                    {saved}
                  </Text>
                  <Text style={[styles.rowSub, { color: mutedFg }]}>点击切换并重载上下文</Text>
                </View>
                <ChevronRight size={18} color={mutedFg} />
              </Pressable>
            ))}
          </View>
        </View>

        <View style={styles.section}>
          <Text style={[styles.sectionTitle, { color: mutedFg }]}>登录会话</Text>
          <View style={[styles.group, { borderColor: border }]}>
            <Pressable
              disabled={busy}
              onPress={confirmLogout}
              style={({ pressed }) => [
                styles.actionRow,
                { backgroundColor: pressed ? muted : bg, opacity: busy ? 0.5 : 1 },
              ]}
            >
              <View style={styles.logoutLabel}>
                <LogOut size={18} color={hangUpRed} />
                <Text style={[styles.logoutText, { color: hangUpRed }]}>退出登录</Text>
              </View>
              {busy ? <ActivityIndicator size="small" color={hangUpRed} /> : null}
            </Pressable>
          </View>
        </View>

        <View style={styles.footerBlock}>
          <Text style={[styles.footerText, { color: mutedFg }]}>Eidolon-SC Mobile · v{appVersion}</Text>
          <Text style={[styles.footerText, { color: mutedFg }]}>
            非官方粉丝作品，与版权方无关；角色由 AI 扮演。
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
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
    paddingBottom: 32,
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
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
  },
  rowSub: {
    fontSize: 12,
    lineHeight: 17,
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
