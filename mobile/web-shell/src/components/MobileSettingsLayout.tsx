import { FolderArchive } from "lucide-react";
import { Fragment, useEffect, useState, type ReactNode } from "react";

import { useDirectory } from "@/components/conversations/ConversationDirectory";
import { SettingsRow } from "@/components/settings/SettingsRow";
import { SettingsValuesProvider, useSettingsValues } from "@/components/settings/SettingsValues";
import { SponsorRow } from "@/components/settings/SponsorRow";
import { Separator } from "@/components/ui/separator";
import { copy } from "@/i18n";
import {
  settingsCategory,
  settingsGroups,
  settingsHref,
  settingsSwitches,
  shownCategory,
  type SettingsCategory,
} from "@/lib/settingsCategory";
import { cn } from "@/lib/utils";
import {
  AboutIcon,
  AppearanceIcon,
  CyclesIcon,
  DataPackageIcon,
  MemoriesIcon,
  MomentsIcon,
  OwnKeysIcon,
  PhoneIcon,
  ProfileIcon,
  ReachOutsIcon,
  SignInIcon,
  StatsIcon,
} from "@/theme/icons";

import {
  LOCAL_ASSET_SOURCE_STORAGE_KEY,
  readLocalAssetSourceUrl,
} from "../bridge/localAssetSource";
import {
  fetchLocalPacksStatus,
  getCachedLocalPacksStatus,
  subscribeLocalPacksStatus,
  type LocalPacksStatus,
} from "../bridge/localPacksClient";
import {
  getRuntimeMode,
  isNativeWebView,
  onNativeMessageType,
  type RuntimeModeKind,
} from "../bridge/transportClient";
import { usePathname } from "../shims/next-navigation";

export const MOBILE_ASSETS_SETTINGS_PATH = "/settings/assets";

const t = copy.settings;

const ICONS: Record<SettingsCategory, typeof ProfileIcon> = {
  profile: ProfileIcon,
  memories: MemoriesIcon,
  stats: StatsIcon,
  call: PhoneIcon,
  "reach-outs": ReachOutsIcon,
  moments: MomentsIcon,
  cycles: CyclesIcon,
  appearance: AppearanceIcon,
  "own-keys": OwnKeysIcon,
  "sign-in": SignInIcon,
  "data-package": DataPackageIcon,
  about: AboutIcon,
};

function formatAssetsSummary(packs: LocalPacksStatus, externalUrl: string | null): string {
  const parts: string[] = [];
  if (packs.stand.installed) {
    parts.push(`${packs.stand.idolIds.length} 位立绘`);
  }
  if (packs.audio.installed) {
    parts.push("音频包");
  }
  if (packs.stories.installed) {
    parts.push(`${packs.stories.episodeCount.toLocaleString("zh-CN")} 集剧情`);
  }
  if (parts.length > 0) {
    return parts.join(" · ");
  }
  if (externalUrl) {
    return "已配外部资源源";
  }
  return "未导入";
}

function useAssetsSummary(): string {
  const [packs, setPacks] = useState<LocalPacksStatus>(() => getCachedLocalPacksStatus());
  const [externalUrl, setExternalUrl] = useState<string | null>(() => readLocalAssetSourceUrl());

  useEffect(() => {
    const off = subscribeLocalPacksStatus((next) => {
      setPacks(next);
      setExternalUrl(readLocalAssetSourceUrl());
    });
    void fetchLocalPacksStatus();

    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === LOCAL_ASSET_SOURCE_STORAGE_KEY) {
        setExternalUrl(readLocalAssetSourceUrl());
      }
    };
    const onExternalSourceChanged = () => {
      setExternalUrl(readLocalAssetSourceUrl());
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("eidolon:asset-source-changed", onExternalSourceChanged);
    return () => {
      off();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("eidolon:asset-source-changed", onExternalSourceChanged);
    };
  }, []);

  return formatAssetsSummary(packs, externalUrl);
}

function useRuntimeMode(): RuntimeModeKind {
  const inWebView = isNativeWebView();
  const [mode, setMode] = useState<RuntimeModeKind>("local");

  useEffect(() => {
    if (!inWebView) {
      setMode("local");
      return;
    }
    let active = true;
    const off = onNativeMessageType("runtime.mode", (msg) => {
      if (active) setMode(msg.mode);
    });
    getRuntimeMode().then(
      (snapshot) => {
        if (active) setMode(snapshot.mode);
      },
      () => {},
    );
    return () => {
      active = false;
      off();
    };
  }, [inWebView]);

  return mode;
}

/**
 * 移动端设置壳：动态复用上游 `settingsGroups`、`SettingsValuesProvider` 与 `SettingsRow`
 * （零侵入 `frontend/`，自动继承上游新增设置项），仅在纯本地模式下于第三组末尾追加
 * 独立入口「素材与剧情」（`/settings/assets`）。
 */
export function MobileSettingsLayout({ children }: { children: ReactNode }) {
  return (
    <SettingsValuesProvider>
      <MobileSettingsLevels>{children}</MobileSettingsLevels>
    </SettingsValuesProvider>
  );
}

function MobileSettingsLevels({ children }: { children: ReactNode }) {
  const { summaries } = useSettingsValues();
  const { account } = useDirectory();
  const sponsor = account?.sponsor_version ?? null;
  const pathname = usePathname();
  const runtimeMode = useRuntimeMode();
  const assetsSummary = useAssetsSummary();

  const isAssetsRoute = pathname === MOBILE_ASSETS_SETTINGS_PATH;
  const named = settingsCategory(pathname);
  const isFirstLevel = !isAssetsRoute && named === null;
  const current = shownCategory(pathname);

  return (
    <div className="flex h-full bg-background text-foreground">
      <nav
        aria-label={t.title}
        className={cn(
          "flex w-80 shrink-0 flex-col border-r max-md:w-full max-md:border-r-0",
          !isFirstLevel && "max-md:hidden",
        )}
      >
        <header className="flex min-h-14 shrink-0 items-center pt-3 pr-2 pb-2 pl-4">
          <h1 className="text-list-title">{t.title}</h1>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto pb-4">
          {settingsGroups(settingsSwitches(account)).map((group, i) => (
            <Fragment key={group[0]}>
              {i > 0 && <Separator className="my-1" />}
              <ul>
                {group.map((category) => (
                  <Fragment key={category}>
                    {category === "about" && sponsor !== null && (
                      <li>
                        <SponsorRow version={sponsor} />
                      </li>
                    )}
                    <li>
                      <SettingsRow
                        href={settingsHref(category)}
                        label={t.categories[category]}
                        summary={summaries[category]}
                        Icon={ICONS[category]}
                        isCurrent={!isAssetsRoute && current === category}
                        isCurrentPage={!isAssetsRoute && named === category}
                      />
                    </li>
                    {category === "data-package" && runtimeMode === "local" && (
                      <li>
                        <SettingsRow
                          href={MOBILE_ASSETS_SETTINGS_PATH}
                          label="素材与剧情"
                          summary={assetsSummary}
                          Icon={FolderArchive}
                          isCurrent={isAssetsRoute}
                          isCurrentPage={isAssetsRoute}
                        />
                      </li>
                    )}
                  </Fragment>
                ))}
              </ul>
            </Fragment>
          ))}
        </div>
      </nav>
      <div className={cn("min-w-0 flex-1", isFirstLevel && "max-md:hidden")}>{children}</div>
    </div>
  );
}
