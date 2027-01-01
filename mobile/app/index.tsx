import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  BackHandler,
  Dimensions,
  Keyboard,
  Linking,
  Platform,
  StyleSheet,
  useColorScheme,
  View,
  type KeyboardEvent,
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
  syncLocalNotificationsOnForeground,
} from "@mobile/runtime/engineContainer";
import { getActiveServerOrigin, getAppMode } from "@mobile/runtime/storage";

const OFFLINE_BASE_URL = "https://eidolon.local/";
const OFFLINE_ORIGIN = "https://eidolon.local";
const OAUTH_START_PATH_RE = /^\/api\/auth\/(github|google)\/start\/?$/;

function escapeJsonForInlineJs(payload: string): string {
  return JSON.stringify(payload)
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildNativeMessageScript(msg: NativeToWebMessage): string {
  const serialized = escapeJsonForInlineJs(JSON.stringify(msg));
  return `(function(){try{var fn=window[${JSON.stringify(NATIVE_BRIDGE_CALLBACK)}];if(typeof fn==="function"){fn(JSON.parse(${serialized}));}}catch(_e){}})();true;`;
}

function buildSafeAreaScript(insets: EdgeInsets, keyboardOpen = false): string {
  const top = Math.max(0, Math.round(insets.top));
  const bottom = keyboardOpen ? 0 : Math.max(0, Math.round(insets.bottom));
  const left = Math.max(0, Math.round(insets.left));
  const right = Math.max(0, Math.round(insets.right));
  const kbAttr = keyboardOpen
    ? `r.dataset.mobileKeyboard="1";`
    : `delete r.dataset.mobileKeyboard;`;
  return `(function(){var r=document.documentElement;if(!r)return;r.style.setProperty("--eidolon-safe-top","${top}px");r.style.setProperty("--eidolon-safe-bottom","${bottom}px");r.style.setProperty("--eidolon-safe-left","${left}px");r.style.setProperty("--eidolon-safe-right","${right}px");${kbAttr}if(window.scrollY!==0||r.scrollTop!==0){window.scrollTo(0,0);}})();true;`;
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
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    const computeHeight = (event: KeyboardEvent): number => {
      const end = event.endCoordinates;
      if (!end) return 0;
      const screenH = Dimensions.get("screen").height;
      if (typeof end.screenY === "number" && end.screenY > 0 && screenH > 0) {
        return Math.max(0, Math.round(screenH - end.screenY));
      }
      return Math.max(0, Math.round(end.height ?? 0));
    };

    if (Platform.OS === "ios") {
      const onShow = Keyboard.addListener("keyboardWillShow", (e) => {
        setKeyboardHeight(computeHeight(e));
      });
      const onChange = Keyboard.addListener("keyboardWillChangeFrame", (e) => {
        setKeyboardHeight(computeHeight(e));
      });
      const onHide = Keyboard.addListener("keyboardWillHide", () => {
        setKeyboardHeight(0);
      });
      return () => {
        onShow.remove();
        onChange.remove();
        onHide.remove();
      };
    }

    const onDidShow = Keyboard.addListener("keyboardDidShow", (e) => {
      setKeyboardHeight(Math.max(0, Math.round(e.endCoordinates?.height ?? 0)));
    });
    const onDidHide = Keyboard.addListener("keyboardDidHide", () => {
      setKeyboardHeight(0);
    });
    return () => {
      onDidShow.remove();
      onDidHide.remove();
    };
  }, []);

  const devUrl = useMemo(() => {
    const raw = process.env.EXPO_PUBLIC_WEB_DEV_URL?.trim();
    return raw ? raw : null;
  }, []);
  const devOrigin = useMemo(() => originOf(devUrl), [devUrl]);

  const [assetsReady, setAssetsReady] = useState<boolean>(devUrl !== null);

  const hostRef = useRef<ReturnType<typeof createNativeBridgeHost> | null>(null);
  const pendingNotifyRouteRef = useRef<string | null>(null);
  const fallbackOAuthIdsRef = useRef<Set<string>>(new Set());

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
    if (lastState === "active" && getAppMode() === "local") {
      void syncLocalNotificationsOnForeground({ allowPrompt: true });
    }
    const sub = AppState.addEventListener("change", (nextState) => {
      const leavingActive =
        lastState === "active" && (nextState === "background" || nextState === "inactive");
      const enteringActive = lastState !== "active" && nextState === "active";
      lastState = nextState;
      if (getAppMode() !== "local") return;
      if (enteringActive) {
        void syncLocalNotificationsOnForeground({ allowPrompt: true });
      } else if (leavingActive) {
        void syncLocalNotificationsOnBackground({ pregenerate: true });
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
        if (msg.type === "auth.result" && fallbackOAuthIdsRef.current.delete(msg.id)) {
          if (msg.ok) {
            webViewRef.current?.injectJavaScript(
              buildNativeMessageScript({ type: "native.navigate", path: "/conversations" }),
            );
          } else if (msg.error) {
            const path = `/login?${new URLSearchParams({ error: msg.error }).toString()}`;
            webViewRef.current?.injectJavaScript(
              buildNativeMessageScript({ type: "native.navigate", path }),
            );
          }
          return;
        }
        webViewRef.current?.injectJavaScript(buildNativeMessageScript(msg));
      },
    });
    hostRef.current = host;
    return () => {
      fallbackOAuthIdsRef.current.clear();
      host.dispose();
      if (hostRef.current === host) {
        hostRef.current = null;
      }
    };
  }, []);

  const initialSafeAreaScript = useMemo(() => buildSafeAreaScript(insets, false), [insets]);
  const liveSafeAreaScript = useMemo(
    () => buildSafeAreaScript(insets, keyboardHeight > 0),
    [insets, keyboardHeight],
  );

  useEffect(() => {
    if (!assetsReady) return;
    webViewRef.current?.injectJavaScript(liveSafeAreaScript);
  }, [assetsReady, liveSafeAreaScript]);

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
    webViewRef.current?.injectJavaScript(liveSafeAreaScript);
    const pendingRoute = pendingNotifyRouteRef.current;
    if (pendingRoute) {
      pendingNotifyRouteRef.current = null;
      webViewRef.current?.injectJavaScript(
        buildNativeMessageScript({ type: "native.navigate", path: pendingRoute }),
      );
    }
  }, [liveSafeAreaScript]);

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
          // Never allow navigation to virtual `https://eidolon.local/api/auth/{provider}/start`.
          // Trigger native PKCE OAuth as a safety fallback if WebView click interception didn't catch it.
          const oauthMatch = OAUTH_START_PATH_RE.exec(parsed.pathname);
          if (oauthMatch) {
            const rawLink = parsed.searchParams.get("link");
            if (rawLink === "1" || rawLink === "true") {
              const serverOrigin = getActiveServerOrigin();
              if (serverOrigin) {
                const safeLinkPage = parseSafeExternalUrl(`${serverOrigin}/settings/sign-in`);
                if (safeLinkPage) {
                  void Linking.openURL(safeLinkPage).catch(() => {});
                }
              }
              return false;
            }
            const provider = oauthMatch[1] as "github" | "google";
            const invite = parsed.searchParams.get("invite")?.trim() || undefined;
            const id = `nav_oauth_${Date.now().toString(36)}`;
            fallbackOAuthIdsRef.current.add(id);
            hostRef.current?.handleMessage({
              type: "auth.startOAuth",
              id,
              provider,
              ...(invite ? { invite } : {}),
            });
            return false;
          }
          // In offline WebView mode, intercept full-page top-frame navigations on the virtual
          // `https://eidolon.local` origin (e.g. `window.location.assign("/")` after sign-out or
          // `window.location.assign("/conversations")` after dev-login/consent) so the WebView never
          // navigates to an unreachable virtual URL and blanks the screen.
          if (!devUrl && hasLoadedOnceRef.current && request.isTopFrame !== false) {
            if (parsed.pathname === "/" || parsed.pathname === "") {
              hasLoadedOnceRef.current = false;
              canGoBackRef.current = false;
              hostRef.current?.reset();
              bumpRuntimeEpoch();
              setReloadNonce((n) => n + 1);
              return false;
            }
            if (!parsed.pathname.startsWith("/api/")) {
              const targetPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
              webViewRef.current?.injectJavaScript(
                buildNativeMessageScript({ type: "native.navigate", path: targetPath }),
              );
              return false;
            }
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

  const iosKeyboardInset = Platform.OS === "ios" ? keyboardHeight : 0;

  return (
    <View style={[styles.container, { backgroundColor: bg, paddingBottom: iosKeyboardInset }]}>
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
          automaticallyAdjustsScrollIndicatorInsets={false}
          overScrollMode="never"
          bounces={false}
          scrollEnabled={false}
          hideKeyboardAccessoryView
          removeIosKeyboardObserver
          allowsBackForwardNavigationGestures
          injectedJavaScriptBeforeContentLoaded={initialSafeAreaScript}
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
