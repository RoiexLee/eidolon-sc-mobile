import { Component, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";

import NavLayout from "@/app/(app)/(nav)/layout";
import ConversationsLayout from "@/app/(app)/(nav)/(conversations)/layout";
import ConversationPage from "@/app/(app)/(nav)/(conversations)/conversation/[characterId]/page";
import ConversationsHome from "@/app/(app)/(nav)/(conversations)/conversations/page";
import ConsentPage from "@/app/(app)/consent/page";
import LoginPage from "@/app/(app)/login/page";
import PrivacyPage from "@/app/(app)/privacy/page";
import TermsPage from "@/app/(app)/terms/page";
import { AdminEntry } from "@/components/AdminEntry";
import { AppearanceSettings } from "@/components/AppearanceSettings";
import { DeleteAccount } from "@/components/DeleteAccount";
import { MomentsPage } from "@/components/moments/MomentsPage";
import { OwnKeysSettings } from "@/components/OwnKeysSettings";
import { PageShell } from "@/components/app/PageShell";
import { SubpageHeader } from "@/components/app/SubpageHeader";
import { AchievementsSubpage } from "@/components/play/AchievementsSubpage";
import { BarSubpage } from "@/components/play/bar/BarSubpage";
import { CalendarSubpage } from "@/components/play/CalendarSubpage";
import { CyclesSubpage } from "@/components/play/CyclesSubpage";
import { GiftsSubpage } from "@/components/play/GiftsSubpage";
import { PlayPage } from "@/components/play/PlayPage";
import { SettingsCategoryPage } from "@/components/settings/SettingsCategoryPage";
import { SettingsPane } from "@/components/settings/SettingsPane";
import { SignInSettings } from "@/components/SignInSettings";
import { SignOutSettings } from "@/components/SignOutSettings";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Spinner } from "@/components/ui/spinner";
import { copy } from "@/i18n";
import { giftsFor } from "@/lib/gifts";
import { isInShell } from "@/lib/navShell";
import { playSubpage } from "@/lib/playRoute";
import { calendarWho } from "@/lib/schedule";
import { settingsCategory, type SettingsCategory } from "@/lib/settingsCategory";
import { PROVIDER_LABELS, signInFailure, type Provider } from "@/lib/signIn";
import { CloseIcon, FailureIcon } from "@/theme/icons";

import {
  pushAssetSourceUrlToBackend,
  readLocalAssetSourceUrl,
} from "./bridge/localAssetSource";
import {
  fetchLocalPacksStatus,
  getCachedLocalPacksStatus,
  LOCAL_PACK_FILES_PREFIX,
  subscribeLocalPacksStatus,
} from "./bridge/localPacksClient";
import {
  hasLocalEnhancementKeys,
  pushEnhancementKeysToBackend,
  readLocalEnhancementKeys,
} from "./bridge/localEnhancementKeys";
import { syncAllStoredOwnKeys } from "./bridge/ownKeysSync";
import {
  getCachedRuntimeMode,
  getRuntimeMode,
  isNativeWebView,
  onNativeMessageType,
  openNativeUrl,
  setRuntimeMode,
  startNativeOAuth,
  subscribeRuntimeMode,
  type RuntimeModeSnapshot,
} from "./bridge/transportClient";
import { ExternalAssetSourceSection } from "./components/ExternalAssetSourceSection";
import { LocalEnhancementKeysSection } from "./components/LocalEnhancementKeysSection";
import {
  MOBILE_ABOUT_PATH,
  MobileAboutPage,
  MobileAboutSettings,
  UpstreamAboutPage,
} from "./components/MobileAboutSettings";
import {
  MOBILE_ASSETS_SETTINGS_PATH,
  MobileSettingsLayout,
} from "./components/MobileSettingsLayout";
import { RuntimeModeSection } from "./components/RuntimeModeSection";
import {
  navigateTo,
  NotFoundError,
  RouterProvider,
  usePathname,
  useRouter,
  useSearchParams,
} from "./shims/next-navigation";
import { applyMobileRouteAttributes, installMobileViewportShim } from "./shims/mobileViewport";
import { parseOAuthStartHref } from "./shims/signIn";

type SearchObject = Record<string, string | string[] | undefined>;

function toSearchObject(params: URLSearchParams): SearchObject {
  const result: SearchObject = {};
  for (const key of new Set(params.keys())) {
    const values = params.getAll(key);
    result[key] = values.length > 1 ? values : values[0];
  }
  return result;
}

class NotFoundBoundary extends Component<
  { resetKey: string; children: ReactNode },
  { notFound: boolean }
> {
  state = { notFound: false };

  static getDerivedStateFromError(error: unknown) {
    if (error instanceof NotFoundError || (error as { isNotFound?: boolean })?.isNotFound) {
      return { notFound: true };
    }
    throw error;
  }

  componentDidUpdate(prevProps: { resetKey: string }) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.notFound) {
      this.setState({ notFound: false });
    }
  }

  render() {
    if (this.state.notFound) {
      return <NotFoundScreen />;
    }
    return this.props.children;
  }
}

function NotFoundScreen() {
  const router = useRouter();
  return (
    <Empty className="h-full">
      <EmptyHeader>
        <EmptyTitle>{copy.conversation.notFound}</EmptyTitle>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" onClick={() => router.push("/conversations")}>
          {copy.conversation.backToList}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

const desktopMode: RuntimeModeSnapshot = { mode: "local", serverUrl: null };

function readMode() {
  return isNativeWebView() ? getCachedRuntimeMode() : desktopMode;
}

// Only mount account-dependent screens once the host identifies the key namespace.
// Keep RouterProvider and native navigation active while waiting for the first reply.
function RuntimeRoutes() {
  const mode = useSyncExternalStore(subscribeRuntimeMode, readMode);
  const [attempt, setAttempt] = useState(0);
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (mode) return;
    // installOwnKeysSync already sent the initial request during bootstrap.
    if (attempt > 0) void getRuntimeMode().catch(() => {});
    const timer = setTimeout(() => setTimedOut(true), 8000);
    return () => clearTimeout(timer);
  }, [mode, attempt]);

  if (mode) return <AppRoutes />;
  return (
    <Empty className="h-full">
      {timedOut ? (
        <>
          <EmptyHeader><EmptyTitle>暂时无法获取运行模式</EmptyTitle></EmptyHeader>
          <EmptyContent>
            <Button variant="outline" onClick={() => {
              setTimedOut(false);
              setAttempt(n => n + 1);
            }}>重试</Button>
          </EmptyContent>
        </>
      ) : <Spinner aria-label="正在加载运行模式" />}
    </Empty>
  );
}

function useRuntimeModeSnapshot(): RuntimeModeSnapshot {
  // All consumers are descendants of RuntimeRoutes.
  return useSyncExternalStore(subscribeRuntimeMode, readMode)!;
}

const KNOWN_SIGN_IN_REASONS = new Set([
  "too_new",
  "email_unverified",
  "banned",
  "not_invited",
  "invite_invalid",
  "state",
  "cancelled",
  "provider",
  "taken",
  "already_linked",
]);

function formatMobileOAuthError(error?: string | null): string {
  const trimmed = error?.trim();
  if (!trimmed) return "登录失败，请稍后重试。";
  if (KNOWN_SIGN_IN_REASONS.has(trimmed)) {
    return signInFailure(trimmed) ?? "登录失败，请稍后重试。";
  }
  return trimmed;
}

function MobileLoginScreen() {
  const runtime = useRuntimeModeSnapshot();
  const [oauthBusy, setOauthBusy] = useState<Provider | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [switchingLocal, setSwitchingLocal] = useState(false);

  async function handleSwitchBackToLocal() {
    if (switchingLocal) return;
    setSwitchingLocal(true);
    setOauthError(null);
    try {
      await setRuntimeMode("local", null);
      navigateTo("/conversations", true);
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : "切回纯本地模式失败，请重试");
      setSwitchingLocal(false);
    }
  }

  function handleOAuthClickCapture(event: MouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest("a");
    if (!(anchor instanceof HTMLAnchorElement)) return;

    const rawHref = anchor.getAttribute("href") ?? anchor.href;
    const parsed = parseOAuthStartHref(rawHref);
    if (!parsed) return;

    event.preventDefault();
    event.stopPropagation();

    if (parsed.link) {
      if (runtime.serverUrl) {
        openNativeUrl(`${runtime.serverUrl}/settings/sign-in`);
      } else {
        setOauthError("移动端请前往网页端「设置 → 登录与数据」绑定新的登录方式。");
      }
      return;
    }

    if (oauthBusy || switchingLocal) return;
    setOauthBusy(parsed.provider);
    setOauthError(null);

    void startNativeOAuth(parsed.provider, parsed.invite)
      .then((res) => {
        if (res.ok) {
          navigateTo("/conversations", true);
          return;
        }
        setOauthError(formatMobileOAuthError(res.error));
      })
      .catch((err: unknown) => {
        setOauthError(err instanceof Error ? err.message : "登录失败，请稍后重试。");
      })
      .finally(() => {
        setOauthBusy(null);
      });
  }

  return (
    <div
      className="flex h-dvh flex-col bg-background text-foreground"
      onClickCapture={handleOAuthClickCapture}
    >
      <header className="shrink-0 border-b">
        <div className="mx-auto flex w-full max-w-160 flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-sm font-medium">
              {runtime.mode === "remote" ? "自托管服务器登录" : "纯本地独立运行"}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {runtime.serverUrl ? runtime.serverUrl : "可随时切回纯本地模式"}
            </span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={switchingLocal || oauthBusy !== null}
            aria-busy={switchingLocal}
            onClick={handleSwitchBackToLocal}
          >
            {switchingLocal && <Spinner data-icon="inline-start" aria-hidden />}
            切回纯本地模式
          </Button>
        </div>
      </header>

      {(oauthBusy || oauthError) && (
        <div className="shrink-0 border-b">
          <div className="mx-auto flex w-full max-w-160 flex-col gap-2 px-4 py-3">
            {oauthBusy && (
              <Alert role="status">
                <Spinner aria-hidden />
                <AlertTitle>
                  正在通过 {PROVIDER_LABELS[oauthBusy]} 登录…
                </AlertTitle>
                <AlertDescription>
                  请在打开的系统浏览器中完成授权，完成后将自动返回应用。
                </AlertDescription>
              </Alert>
            )}
            {oauthError && (
              <Alert>
                <FailureIcon />
                <AlertTitle>未能完成登录</AlertTitle>
                <AlertDescription>{oauthError}</AlertDescription>
                <AlertAction>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={copy.common.close}
                    onClick={() => setOauthError(null)}
                  >
                    <CloseIcon />
                  </Button>
                </AlertAction>
              </Alert>
            )}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-hidden [&>div]:h-full">
        <LoginPage />
      </div>
    </div>
  );
}

function SettingsRouteContent({ category }: { category: SettingsCategory }) {
  const runtime = useRuntimeModeSnapshot();

  if (category === "appearance") {
    return (
      <SettingsPane category="appearance">
        <AppearanceSettings />
      </SettingsPane>
    );
  }
  if (category === "about") {
    return (
      <SettingsPane category="about">
        <MobileAboutSettings />
      </SettingsPane>
    );
  }
  if (category === "own-keys") {
    return (
      <SettingsPane category="own-keys">
        <OwnKeysSettings key={runtime.mode === "remote" ? runtime.serverUrl : "local"} />
        <LocalEnhancementKeysSection />
      </SettingsPane>
    );
  }
  if (category === "sign-in") {
    return (
      <SettingsPane category="sign-in">
        {runtime.mode === "remote" && (
          <>
            <SignInSettings />
            <AdminEntry />
            <SignOutSettings />
          </>
        )}
        <DeleteAccount />
        <RuntimeModeSection />
      </SettingsPane>
    );
  }
  return <SettingsCategoryPage category={category} />;
}

function AssetsSettingsPane() {
  return (
    <PageShell
      header={<SubpageHeader title="素材与剧情" backHref="/settings" isBackNarrowOnly />}
      isInShell
    >
      <ExternalAssetSourceSection />
    </PageShell>
  );
}

function useLocalBarAudioInstalled(): boolean {
  const [installed, setInstalled] = useState(
    () => getCachedLocalPacksStatus().audio.barTrackCount > 0 || getCachedLocalPacksStatus().audio.barSfxCount > 0,
  );
  useEffect(() => {
    const off = subscribeLocalPacksStatus((status) => {
      setInstalled(status.audio.barTrackCount > 0 || status.audio.barSfxCount > 0);
    });
    void fetchLocalPacksStatus();
    return off;
  }, []);
  return installed;
}

function ShellRoutes() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = useMemo(() => toSearchObject(searchParams), [searchParams]);
  const hasLocalBarAudio = useLocalBarAudioInstalled();

  if (pathname === "/conversations" || /^\/conversation\/[^/]+\/?$/.test(pathname)) {
    return (
      <ConversationsLayout>
        {pathname === "/conversations" ? <ConversationsHome /> : <ConversationPage />}
      </ConversationsLayout>
    );
  }

  if (pathname === "/moments") {
    return <MomentsPage />;
  }

  if (pathname === "/play") {
    return <PlayPage />;
  }

  const subpage = playSubpage(pathname);
  if (subpage) {
    switch (subpage) {
      case "gifts":
        return <GiftsSubpage pick={giftsFor(search)} />;
      case "achievements":
        return <AchievementsSubpage />;
      case "calendar":
        return <CalendarSubpage who={calendarWho(search)} />;
      case "cycles":
        return <CyclesSubpage who={calendarWho(search)} />;
      case "bar": {
        const assetSourceUrl = readLocalAssetSourceUrl();
        const audioBase = hasLocalBarAudio
          ? `${LOCAL_PACK_FILES_PREFIX}/bar`
          : assetSourceUrl
            ? `${assetSourceUrl}/bar`
            : null;
        return (
          <NotFoundBoundary resetKey={pathname}>
            <BarSubpage audioBase={audioBase} />
          </NotFoundBoundary>
        );
      }
    }
  }

  if (pathname === MOBILE_ASSETS_SETTINGS_PATH) {
    return (
      <MobileSettingsLayout>
        <AssetsSettingsPane />
      </MobileSettingsLayout>
    );
  }

  if (pathname === "/settings" || pathname.startsWith("/settings/")) {
    const category = settingsCategory(pathname) ?? "profile";
    return (
      <MobileSettingsLayout>
        <SettingsRouteContent category={category} />
      </MobileSettingsLayout>
    );
  }

  return (
    <ConversationsLayout>
      <ConversationsHome />
    </ConversationsLayout>
  );
}

function AppRoutes() {
  const pathname = usePathname();
  useEffect(() => {
    applyMobileRouteAttributes(pathname);
  }, [pathname]);

  if (pathname === "/consent") return <ConsentPage />;
  if (pathname === "/login") {
    return isNativeWebView() ? <MobileLoginScreen /> : <LoginPage />;
  }
  if (pathname === "/privacy") return <PrivacyPage />;
  if (pathname === "/terms") return <TermsPage />;
  if (pathname === "/about") return <UpstreamAboutPage />;
  if (pathname === MOBILE_ABOUT_PATH) return <MobileAboutPage />;

  if (isInShell(pathname)) {
    return (
      <NavLayout>
        <ShellRoutes />
      </NavLayout>
    );
  }

  return (
    <NavLayout>
      <ShellRoutes />
    </NavLayout>
  );
}

export function App() {
  useEffect(() => {
    const offViewport = installMobileViewportShim();
    const offNavigate = onNativeMessageType("native.navigate", (msg) => {
      if (typeof msg.path === "string" && msg.path.startsWith("/")) {
        navigateTo(msg.path);
      }
    });

    syncAllStoredOwnKeys();
    void fetchLocalPacksStatus();

    const storedEnhancement = readLocalEnhancementKeys();
    const hasEnhancement = hasLocalEnhancementKeys(storedEnhancement);
    const storedAssetSource = readLocalAssetSourceUrl();
    if (!hasEnhancement && !storedAssetSource) {
      return () => {
        offNavigate();
        offViewport();
      };
    }

    let active = true;
    const syncLocalConfig = async () => {
      try {
        if (isNativeWebView()) {
          const snapshot = await getRuntimeMode();
          if (!active || snapshot.mode !== "local") return;
        }
        if (hasEnhancement) {
          await pushEnhancementKeysToBackend(storedEnhancement);
        }
        if (storedAssetSource) {
          await pushAssetSourceUrlToBackend(storedAssetSource);
        }
      } catch {
        // Ignore silent startup sync failures.
      }
    };
    void syncLocalConfig();
    return () => {
      active = false;
      offNavigate();
      offViewport();
    };
  }, []);

  return (
    <RouterProvider>
      <RuntimeRoutes />
    </RouterProvider>
  );
}
