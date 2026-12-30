import "@mobile/runtime/polyfills";

import { registerAndroidCallForegroundService } from "@mobile/adapters/call.native";
import { bootstrapMobileStorage } from "@mobile/runtime/storage";
import { Stack } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, useColorScheme } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

void SplashScreen.preventAutoHideAsync().catch(() => {});

export default function RootLayout() {
  const isDark = useColorScheme() === "dark";
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const runBoot = useCallback(async () => {
    setBootError(null);
    try {
      await bootstrapMobileStorage();
      registerAndroidCallForegroundService();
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

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";

  // Boot Gate: never mount the WebView host before MMKV + SecureStore + scoped localStorage are ready.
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
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: bg },
        }}
      />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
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
