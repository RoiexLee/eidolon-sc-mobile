import "@mobile/runtime/polyfills";

import { registerAuthNavigator } from "@mobile/adapters/apiTransport.native";
import { registerAndroidCallForegroundService } from "@mobile/adapters/call.native";
import { registerContextResetHandler } from "@mobile/adapters/mobileApi";
import {
  bumpRuntimeEpoch,
  getRuntimeEpoch,
  subscribeRuntimeEpoch,
} from "@mobile/runtime/engineContainer";
import {
  acknowledgeVaultResetNotice,
  bootstrapMobileStorage,
  getAppMode,
  setActiveBearerToken,
} from "@mobile/runtime/storage";
import { Stack, usePathname, useRouter } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { AlertTriangle, X } from "lucide-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, useColorScheme, View } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

void SplashScreen.preventAutoHideAsync().catch(() => {});

export default function RootLayout() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const pathname = usePathname();
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;

  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [showVaultNotice, setShowVaultNotice] = useState(false);
  const [runtimeEpoch, setRuntimeEpoch] = useState<number>(() => getRuntimeEpoch());

  const runBoot = useCallback(async () => {
    setBootError(null);
    try {
      const state = await bootstrapMobileStorage();
      setShowVaultNotice(state.vaultWasReset);
      setReady(true);
    } catch (e) {
      setBootError(e instanceof Error ? e.message : "初始化本地存储失败");
    } finally {
      await SplashScreen.hideAsync().catch(() => {});
    }
  }, []);

  useEffect(() => {
    void runBoot();
  }, [runBoot]);

  useEffect(() => {
    return subscribeRuntimeEpoch(setRuntimeEpoch);
  }, []);

  useEffect(() => {
    registerAndroidCallForegroundService();
    const unregisterAuth = registerAuthNavigator((status) => {
      if (getAppMode() !== "remote") return;
      const current = pathnameRef.current;
      if (status === 401) {
        void setActiveBearerToken(null).catch(() => {});
        if (current !== "/login" && current !== "/server") {
          router.replace("/login");
        }
        return;
      }
      if (status === 428) {
        if (current !== "/consent") {
          router.replace("/consent");
        }
      }
    });
    const unregisterReset = registerContextResetHandler(() => {
      bumpRuntimeEpoch();
      router.replace("/");
    });
    return () => {
      unregisterAuth();
      unregisterReset();
    };
  }, [router]);

  const dismissVaultNotice = useCallback(() => {
    acknowledgeVaultResetNotice();
    setShowVaultNotice(false);
  }, []);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";
  const warning = isDark ? "#fe9a00" : "#e17100";

  // Boot Gate: never mount routes before MMKV + SecureStore + scoped localStorage are ready.
  if (!ready && !bootError) {
    return null;
  }

  if (bootError) {
    return (
      <SafeAreaProvider>
        <StatusBar style="auto" />
        <SafeAreaView style={[styles.errorContainer, { backgroundColor: bg }]}>
          <Text style={[styles.errorTitle, { color: fg }]}>启动初始化失败</Text>
          <Text style={[styles.errorBody, { color: mutedFg }]}>{bootError}</Text>
          <Pressable
            onPress={() => void runBoot()}
            style={({ pressed }) => [
              styles.retryBtn,
              { backgroundColor: fg, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={[styles.retryBtnText, { color: bg }]}>重试</Text>
          </Pressable>
        </SafeAreaView>
      </SafeAreaProvider>
    );
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      <View style={[styles.root, { backgroundColor: bg }]}>
        {showVaultNotice ? (
          <SafeAreaView
            edges={["top"]}
            style={[styles.noticeWrap, { backgroundColor: muted, borderBottomColor: border }]}
          >
            <View style={styles.noticeRow}>
              <AlertTriangle size={16} color={warning} />
              <Text style={[styles.noticeText, { color: fg }]}>
                本地加密存储已重置，之前保存在设备上的自带 API 密钥需要重新填写。
              </Text>
              <Pressable
                onPress={dismissVaultNotice}
                accessibilityRole="button"
                accessibilityLabel="关闭提醒"
                hitSlop={8}
                style={styles.noticeClose}
              >
                <X size={16} color={mutedFg} />
              </Pressable>
            </View>
          </SafeAreaView>
        ) : null}

        <Stack
          key={runtimeEpoch}
          screenOptions={{
            headerShown: false,
            contentStyle: { backgroundColor: bg },
          }}
        >
          <Stack.Screen name="index" />
          <Stack.Screen name="onboarding" />
          <Stack.Screen name="server" />
          <Stack.Screen name="login" />
          <Stack.Screen name="consent" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="conversation/[characterId]" />
          <Stack.Screen name="settings/[category]" />
          <Stack.Screen name="play/gifts" />
          <Stack.Screen name="play/achievements" />
          <Stack.Screen name="play/calendar" />
          <Stack.Screen name="play/cycles" />
        </Stack>
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  noticeWrap: {
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  noticeRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    gap: 10,
  },
  noticeText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  noticeClose: {
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  errorContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 28,
    gap: 12,
  },
  errorTitle: {
    fontSize: 18,
    fontWeight: "600",
  },
  errorBody: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  retryBtn: {
    marginTop: 8,
    paddingHorizontal: 24,
    height: 44,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  retryBtnText: {
    fontSize: 15,
    fontWeight: "600",
  },
});
