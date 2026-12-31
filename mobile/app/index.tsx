import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  BackHandler,
  Linking,
  Platform,
  StyleSheet,
  useColorScheme,
  View,
} from "react-native";
import { useSafeAreaInsets, type EdgeInsets } from "react-native-safe-area-context";
import {
  WebView,
  type WebViewMessageEvent,
  type WebViewNavigation,
} from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";

import { subscribeLocalNotificationOpen } from "@mobile/adapters/localNotifications.native";
import { getCachedAssetUrlMapper, warmAvatarDataUris } from "@mobile/bridge/assetResolver";
import { createNativeBridgeHost, parseSafeExternalUrl } from "@mobile/bridge/host";
import { NATIVE_BRIDGE_CALLBACK, type NativeToWebMessage } from "@mobile/bridge/protocol";
import { WEB_SHELL_HTML } from "@mobile/generated/webShellHtml";
import {
  bumpRuntimeEpoch,
  setLocalAssetUrlMapper,
  syncLocalNotificationsOnBackground,
} from "@mobile/runtime/engineContainer";
import { getAppMode } from "@mobile/runtime/storage";

const OFFLINE_BASE_URL = "https://eidolon.local/";
const OFFLINE_ORIGIN = "https://eidolon.local";

function escapeJsonForInlineJs(payload: string): string {
  return JSON.stringify(payload)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildNativeMessageScript(msg: NativeToWebMessage): string {
  const serialized = escapeJsonForInlineJs(JSON.stringify(msg));
  return `(function(){try{var fn=window[${JSON.stringify(NATIVE_BRIDGE_CALLBACK)}];if(typeof fn==="function"){fn(JSON.parse(${serialized}));}}catch(_e){}})();true;`;
}

function buildSafeAreaScript(insets: EdgeInsets): string {
  const top = Math.max(0, Math.round(insets.top));
  const bottom = Math.max(0, Math.round(insets.bottom));
  const left = Math.max(0, Math.round(insets.left));
  const right = Math.max(0, Math.round(insets.right));
  return `(function(){var r=document.documentElement;if(!r)return;r.style.setProperty("--eidolon-safe-top","${top}px");r.style.setProperty("--eidolon-safe-bottom","${bottom}px");r.style.setProperty("--eidolon-safe-left","${left}px");r.style.setProperty("--eidolon-safe-right","${right}px");})();true;`;
}

function originOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export default function WebViewShellScreen() {
  const isDark = useColorScheme() === "dark";
  const insets = useSafeAreaInsets();
  const webViewRef = useRef<WebView<object> | null>(null);
  const canGoBackRef = useRef(false);
  const hasLoadedOnceRef = useRef(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const devUrl = useMemo(() => {
    const raw = process.env.EXPO_PUBLIC_WEB_DEV_URL?.trim();
    return raw ? raw : null;
  }, []);
  const devOrigin = useMemo(() => originOf(devUrl), [devUrl]);

  const [assetsReady, setAssetsReady] = useState<boolean>(devUrl !== null);

  const hostRef = useRef<ReturnType<typeof createNativeBridgeHost> | null>(null);
  const pendingNotifyRouteRef = useRef<string | null>(null);

  const navigateWebViewToRoute = useCallback((route: string) => {
    if (!route.startsWith("/")) return;
    if (hasLoadedOnceRef.current && webViewRef.current) {
      webViewRef.current.injectJavaScript(
        buildNativeMessageScript({ type: "native.navigate", path: route }),
      );
    } else {
      pendingNotifyRouteRef.current = route;
    }
  }, []);

  useEffect(() => {
    return subscribeLocalNotificationOpen((route) => {
      navigateWebViewToRoute(route);
    });
  }, [navigateWebViewToRoute]);

  useEffect(() => {
    let lastState = AppState.currentState;
    const sub = AppState.addEventListener("change", (nextState) => {
      const leavingActive =
        lastState === "active" && (nextState === "background" || nextState === "inactive");
      lastState = nextState;
      if (leavingActive && getAppMode() === "local") {
        void syncLocalNotificationsOnBackground({ pregenerate: true, allowPrompt: true });
      }
    });
    return () => sub.remove();
  }, []);

  useEffect(() => {
    let active = true;
    setLocalAssetUrlMapper(getCachedAssetUrlMapper());

    void warmAvatarDataUris().finally(() => {
      if (active) setAssetsReady(true);
    });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const host = createNativeBridgeHost({
      send: (msg) => {
        webViewRef.current?.injectJavaScript(buildNativeMessageScript(msg));
      },
    });
    hostRef.current = host;
    return () => {
      host.dispose();
      if (hostRef.current === host) {
        hostRef.current = null;
      }
    };
  }, []);

  const safeAreaScript = useMemo(() => buildSafeAreaScript(insets), [insets]);

  useEffect(() => {
    if (!assetsReady) return;
    webViewRef.current?.injectJavaScript(safeAreaScript);
  }, [assetsReady, safeAreaScript]);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (canGoBackRef.current && webViewRef.current) {
        webViewRef.current.goBack();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, []);

  const handleMessage = useCallback((event: WebViewMessageEvent) => {
    hostRef.current?.handleMessage(event.nativeEvent.data);
  }, []);

  const handleNavigationStateChange = useCallback((navState: WebViewNavigation) => {
    canGoBackRef.current = Boolean(navState.canGoBack);
  }, []);

  const handleLoadEnd = useCallback(() => {
    hasLoadedOnceRef.current = true;
    webViewRef.current?.injectJavaScript(safeAreaScript);
    const pendingRoute = pendingNotifyRouteRef.current;
    if (pendingRoute) {
      pendingNotifyRouteRef.current = null;
      webViewRef.current?.injectJavaScript(
        buildNativeMessageScript({ type: "native.navigate", path: pendingRoute }),
      );
    }
  }, [safeAreaScript]);

  const handleShouldStartLoadWithRequest = useCallback(
    (request: ShouldStartLoadRequest): boolean => {
      const url = request.url ?? "";
      if (!url || url === "about:blank" || url.startsWith("data:") || url.startsWith("blob:")) {
        return true;
      }

      const reqOrigin = originOf(url);
      if (reqOrigin === OFFLINE_ORIGIN) {
        try {
          const parsed = new URL(url);
          if (parsed.pathname === "/api/account/data-package") {
            hostRef.current?.handleMessage({
              type: "native.saveDownload",
              id: `nav_dl_${Date.now().toString(36)}`,
              path: `${parsed.pathname}${parsed.search}`,
            });
            return false;
          }
          // In offline WebView mode, intercept full-page navigations to `/` (e.g. `window.location.assign("/")`
          // after account deletion or sign-out) and reload the embedded HTML shell instead of hitting an
          // unreachable `https://eidolon.local/` URL that would blank the screen.
          if (
            !devUrl &&
            hasLoadedOnceRef.current &&
            request.isTopFrame !== false &&
            (parsed.pathname === "/" || parsed.pathname === "")
          ) {
            hasLoadedOnceRef.current = false;
            canGoBackRef.current = false;
            hostRef.current?.reset();
            bumpRuntimeEpoch();
            setReloadNonce((n) => n + 1);
            return false;
          }
        } catch {
          // Allow normal offline navigation on parse failure.
        }
        return true;
      }
      if (devOrigin && reqOrigin === devOrigin) {
        return true;
      }

      // Open external http(s) links in the system browser instead of navigating away from the shell.
      if (request.isTopFrame !== false) {
        const safeExternal = parseSafeExternalUrl(url);
        if (safeExternal) {
          void Linking.openURL(safeExternal).catch(() => {});
        }
      }
      return false;
    },
    [devOrigin, devUrl],
  );

  const source = useMemo(
    () => (devUrl ? { uri: devUrl } : { html: WEB_SHELL_HTML, baseUrl: OFFLINE_BASE_URL }),
    [devUrl],
  );

  const bg = isDark ? "#0a0a0a" : "#ffffff";

  return (
    <View style={[styles.container, { backgroundColor: bg }]}>
      {assetsReady ? (
        <WebView<object>
          key={reloadNonce}
          ref={webViewRef}
          source={source}
          style={[styles.webView, { backgroundColor: bg }]}
          originWhitelist={["https://*", "http://*", "about:*", "data:*", "blob:*"]}
          javaScriptEnabled
          domStorageEnabled
          geolocationEnabled
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          contentInsetAdjustmentBehavior="never"
          automaticallyAdjustContentInsets={false}
          overScrollMode="never"
          bounces={false}
          allowsBackForwardNavigationGestures
          injectedJavaScriptBeforeContentLoaded={safeAreaScript}
          onMessage={handleMessage}
          onLoadEnd={handleLoadEnd}
          onNavigationStateChange={handleNavigationStateChange}
          onShouldStartLoadWithRequest={handleShouldStartLoadWithRequest}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  webView: {
    flex: 1,
  },
});
