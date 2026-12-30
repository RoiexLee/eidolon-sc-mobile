import { Component, useEffect, useMemo, type ReactNode } from "react";

import NavLayout from "@/app/(app)/(nav)/layout";
import ConversationsLayout from "@/app/(app)/(nav)/(conversations)/layout";
import ConversationPage from "@/app/(app)/(nav)/(conversations)/conversation/[characterId]/page";
import ConversationsHome from "@/app/(app)/(nav)/(conversations)/conversations/page";
import SettingsLayout from "@/app/(app)/(nav)/settings/layout";
import ConsentPage from "@/app/(app)/consent/page";
import LoginPage from "@/app/(app)/login/page";
import PrivacyPage from "@/app/(app)/privacy/page";
import TermsPage from "@/app/(app)/terms/page";
import { AdminEntry } from "@/components/AdminEntry";
import { DeleteAccount } from "@/components/DeleteAccount";
import { LegalFooter } from "@/components/LegalFooter";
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
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { copy } from "@/i18n";
import { giftsFor } from "@/lib/gifts";
import { isInShell } from "@/lib/navShell";
import { playSubpage } from "@/lib/playRoute";
import { calendarWho } from "@/lib/schedule";
import { settingsCategory, type SettingsCategory } from "@/lib/settingsCategory";

import {
  hasLocalEnhancementKeys,
  pushEnhancementKeysToBackend,
  readLocalEnhancementKeys,
} from "./bridge/localEnhancementKeys";
import { syncAllStoredOwnKeys } from "./bridge/ownKeysSync";
import { getRuntimeMode, isNativeWebView } from "./bridge/transportClient";
import { LocalEnhancementKeysSection } from "./components/LocalEnhancementKeysSection";
import { RuntimeModeSection } from "./components/RuntimeModeSection";
import {
  NotFoundError,
  RouterProvider,
  usePathname,
  useRouter,
  useSearchParams,
} from "./shims/next-navigation";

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

function AboutPage() {
  return (
    <PageShell
      header={<SubpageHeader title={copy.settings.about.site} backHref="/settings/about" />}
      footer={<LegalFooter />}
    >
      <div className="flex flex-col gap-4">
        <h2 className="text-list-title">{copy.app.name}</h2>
        <p className="text-body text-muted-foreground">{copy.app.description}</p>
        <p className="text-meta text-muted-foreground">{copy.settings.about.disclaimer}</p>
      </div>
    </PageShell>
  );
}

function SettingsRouteContent({ category }: { category: SettingsCategory }) {
  if (category === "own-keys") {
    return (
      <SettingsPane category="own-keys">
        <OwnKeysSettings />
        <LocalEnhancementKeysSection />
      </SettingsPane>
    );
  }
  if (category === "sign-in") {
    return (
      <SettingsPane category="sign-in">
        <SignInSettings />
        <AdminEntry />
        <SignOutSettings />
        <DeleteAccount />
        <RuntimeModeSection />
      </SettingsPane>
    );
  }
  return <SettingsCategoryPage category={category} />;
}

function ShellRoutes() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = useMemo(() => toSearchObject(searchParams), [searchParams]);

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
      case "bar":
        return (
          <NotFoundBoundary resetKey={pathname}>
            <BarSubpage audioBase={null} />
          </NotFoundBoundary>
        );
    }
  }

  if (pathname === "/settings" || pathname.startsWith("/settings/")) {
    const category = settingsCategory(pathname) ?? "profile";
    return (
      <SettingsLayout>
        <SettingsRouteContent category={category} />
      </SettingsLayout>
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

  if (pathname === "/consent") return <ConsentPage />;
  if (pathname === "/login") return <LoginPage />;
  if (pathname === "/privacy") return <PrivacyPage />;
  if (pathname === "/terms") return <TermsPage />;
  if (pathname === "/about") return <AboutPage />;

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
    syncAllStoredOwnKeys();

    const storedEnhancement = readLocalEnhancementKeys();
    if (!hasLocalEnhancementKeys(storedEnhancement)) return;

    let active = true;
    const syncEnhancement = async () => {
      try {
        if (isNativeWebView()) {
          const snapshot = await getRuntimeMode();
          if (!active || snapshot.mode !== "local") return;
        }
        await pushEnhancementKeysToBackend(storedEnhancement);
      } catch {
        // Ignore silent startup sync failures.
      }
    };
    void syncEnhancement();
    return () => {
      active = false;
    };
  }, []);

  return (
    <RouterProvider>
      <AppRoutes />
    </RouterProvider>
  );
}
