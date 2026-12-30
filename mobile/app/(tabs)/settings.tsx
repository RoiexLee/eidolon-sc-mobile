import { copy } from "@/i18n";
import {
  getAccount,
  getProfile,
  getStats,
  listMemories,
  sponsorImageUrl,
  type Account,
  type SavedProfile,
} from "@/lib/api";
import { loadAppearance, type Appearance } from "@/lib/appearance";
import { loadCallPreferences, QUALITY_LABELS, type CallPreferences } from "@/lib/callPreferences";
import { localOwnKeys, OWN_SERVICES, ownServices, type OwnService } from "@/lib/localOwnKeys";
import {
  settingsGroups,
  settingsSwitches,
  type SettingsCategory,
} from "@/lib/settingsCategory";
import { PROVIDER_LABELS } from "@/lib/signIn";
import { detectTimezone } from "@/lib/timezone";
import { subscribeAppEvent } from "@mobile/runtime/appEvents";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import {
  getActiveServerOrigin,
  getAppMode,
  getLocalLlmSettings,
  LOCAL_USER_ID,
} from "@mobile/runtime/storage";
import { Image } from "expo-image";
import { useFocusEffect, useRouter } from "expo-router";
import {
  Aperture,
  BookHeart,
  CalendarSync,
  ChartColumn,
  ChevronRight,
  CircleUser,
  HandHeart,
  Info,
  KeyRound,
  LogIn,
  MessageCircleHeart,
  Package,
  Palette,
  Phone,
  X,
} from "lucide-react-native";
import type { ComponentType } from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

type IconComponent = ComponentType<{ size?: number; color?: string }>;

const CATEGORY_ICONS: Record<SettingsCategory, IconComponent> = {
  profile: CircleUser,
  memories: BookHeart,
  stats: ChartColumn,
  call: Phone,
  "reach-outs": MessageCircleHeart,
  moments: Aperture,
  cycles: CalendarSync,
  appearance: Palette,
  "own-keys": KeyRound,
  "sign-in": LogIn,
  "data-package": Package,
  about: Info,
};

function hostOf(origin: string | null): string {
  if (!origin) return "";
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

export default function SettingsScreen() {
  const isDark = useColorScheme() === "dark";
  const router = useRouter();
  const appMode = getAppMode();
  const detectedTimezone = useMemo(() => detectTimezone(), []);

  const [account, setAccount] = useState<Account | null>(null);
  const [profile, setProfile] = useState<SavedProfile | null>(null);
  const [memoryCount, setMemoryCount] = useState<number | null>(null);
  const [daysKnown, setDaysKnown] = useState<number | null>(null);
  const [callPrefs, setCallPrefs] = useState<CallPreferences>(() => loadCallPreferences());
  const [appearance, setAppearance] = useState<Appearance>(() => loadAppearance(LOCAL_USER_ID));
  const [ownedServices, setOwnedServices] = useState<OwnService[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [sponsorOpen, setSponsorOpen] = useState(false);

  const bg = isDark ? "#0a0a0a" : "#ffffff";
  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const border = isDark ? "#262626" : "#e5e5e5";

  const refreshLocalPrefs = useCallback(
    (userId: string) => {
      setCallPrefs(loadCallPreferences());
      setAppearance(loadAppearance(userId));
      const keys = localOwnKeys(userId);
      const services = new Set<OwnService>(ownServices(keys));
      if (appMode === "local") {
        const localLlm = getLocalLlmSettings();
        if (localLlm?.chat?.apiKey?.trim()) {
          services.add("llm");
        }
      }
      setOwnedServices(OWN_SERVICES.filter((svc) => services.has(svc)));
    },
    [appMode],
  );

  const loadSummaryData = useCallback(
    async (isManualRefresh = false) => {
      if (isManualRefresh) setRefreshing(true);
      try {
        const [accRes, profRes, memRes, statsRes] = await Promise.allSettled([
          getAccount(),
          getProfile(),
          listMemories(),
          getStats("all"),
        ]);

        let resolvedUserId = appMode === "local" ? LOCAL_USER_ID : (account?.id ?? LOCAL_USER_ID);
        if (accRes.status === "fulfilled") {
          setAccount(accRes.value);
          resolvedUserId = accRes.value.id;
        }
        if (profRes.status === "fulfilled") {
          setProfile(profRes.value);
        }
        if (memRes.status === "fulfilled") {
          setMemoryCount(memRes.value.length);
        }
        if (statsRes.status === "fulfilled") {
          setDaysKnown(statsRes.value.days_known);
        }

        refreshLocalPrefs(resolvedUserId);
      } finally {
        if (isManualRefresh) setRefreshing(false);
      }
    },
    [account?.id, appMode, refreshLocalPrefs],
  );

  useFocusEffect(
    useCallback(() => {
      void loadSummaryData(false);
    }, [loadSummaryData]),
  );

  useEffect(() => {
    const uid = appMode === "local" ? LOCAL_USER_ID : (account?.id ?? LOCAL_USER_ID);
    const unsubs = [
      subscribeAppEvent("appearance", () => refreshLocalPrefs(uid)),
      subscribeAppEvent("own-keys", () => refreshLocalPrefs(uid)),
      subscribeAppEvent("profile", () => void loadSummaryData(false)),
      subscribeAppEvent("account", () => void loadSummaryData(false)),
      subscribeAppEvent("conversations", () => void loadSummaryData(false)),
    ];
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [account?.id, appMode, loadSummaryData, refreshLocalPrefs]);

  const groups = useMemo(() => {
    const switches = settingsSwitches(account);
    return settingsGroups(switches);
  }, [account]);

  const summaries = useMemo<Partial<Record<SettingsCategory, string>>>(() => {
    const t = copy.settings.summaries;
    const out: Partial<Record<SettingsCategory, string>> = {};

    if (profile) {
      const tz = profile.timezone || copy.settings.profile.timezoneAuto(detectedTimezone);
      out.profile = `${profile.form_of_address || t.addressDefault} · ${tz}`;
    } else {
      out.profile = `${t.addressDefault} · ${copy.settings.profile.timezoneAuto(detectedTimezone)}`;
    }

    if (memoryCount !== null) {
      out.memories = memoryCount === 0 ? t.noMemories : t.memories(memoryCount);
    }

    if (daysKnown !== null) {
      out.stats = t.daysKnown(daysKnown);
    }

    out.call = `${QUALITY_LABELS[callPrefs.quality]} · ${
      callPrefs.phoneTexture ? t.phoneTextureOn : t.phoneTextureOff
    }`;

    if (account?.reach_outs !== null && account?.reach_outs !== undefined) {
      out["reach-outs"] = account.reach_outs ? t.switchOn : t.switchOff;
    }
    if (account?.moments !== null && account?.moments !== undefined) {
      out.moments = account.moments ? t.switchOn : t.switchOff;
    }
    if (account?.cycles !== null && account?.cycles !== undefined) {
      out.cycles = account.cycles ? t.switchOn : t.switchOff;
    }

    out.appearance = appearance.scspAvatars ? t.scspAvatarsOn : t.scspAvatarsOff;

    out["own-keys"] =
      ownedServices.length === 0
        ? t.ownKeysNone
        : t.ownKeys(
            ownedServices
              .map((service) => copy.ownServices[service])
              .join(copy.serviceList.separator),
          );

    if (appMode === "local") {
      out["sign-in"] = "纯本地独立模式";
    } else if (account && account.sign_in_methods.length > 0) {
      out["sign-in"] = account.sign_in_methods
        .map((m) => PROVIDER_LABELS[m.provider])
        .join("、");
    } else {
      const host = hostOf(getActiveServerOrigin());
      out["sign-in"] = host || "自托管服务器";
    }

    return out;
  }, [
    account,
    appMode,
    appearance.scspAvatars,
    callPrefs.phoneTexture,
    callPrefs.quality,
    daysKnown,
    detectedTimezone,
    memoryCount,
    ownedServices,
    profile,
  ]);

  const sponsorVersion = appMode === "remote" ? (account?.sponsor_version ?? null) : null;
  const sponsorSource = useMemo(
    () => (sponsorVersion ? resolveMediaSource(sponsorImageUrl(sponsorVersion)) : undefined),
    [sponsorVersion],
  );

  return (
    <SafeAreaView edges={["top"]} style={[styles.safe, { backgroundColor: bg }]}>
      <View style={[styles.header, { borderBottomColor: border }]}>
        <Text style={[styles.headerTitle, { color: fg }]}>{copy.settings.title}</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadSummaryData(true)}
            tintColor={mutedFg}
          />
        }
      >
        {groups.map((group, groupIndex) => {
          const isLastGroup = groupIndex === groups.length - 1;
          return (
            <View key={group.join("-")}>
              {groupIndex > 0 ? (
                <View style={[styles.groupSeparator, { backgroundColor: border }]} />
              ) : null}

              {isLastGroup && sponsorVersion ? (
                <Pressable
                  onPress={() => setSponsorOpen(true)}
                  accessibilityRole="button"
                  accessibilityLabel={copy.settings.sponsor.label}
                  style={({ pressed }) => [
                    styles.row,
                    { backgroundColor: pressed ? muted : bg },
                  ]}
                >
                  <HandHeart size={20} color={mutedFg} />
                  <View style={styles.rowBody}>
                    <Text style={[styles.rowTitle, { color: fg }]}>
                      {copy.settings.sponsor.label}
                    </Text>
                  </View>
                  <ChevronRight size={16} color={mutedFg} />
                </Pressable>
              ) : null}

              {group.map((category) => {
                const Icon = CATEGORY_ICONS[category];
                const title = copy.settings.categories[category];
                const summary = summaries[category];
                return (
                  <Pressable
                    key={category}
                    onPress={() => router.push(`/settings/${category}`)}
                    accessibilityRole="button"
                    accessibilityLabel={summary ? `${title}，${summary}` : title}
                    style={({ pressed }) => [
                      styles.row,
                      { backgroundColor: pressed ? muted : bg },
                    ]}
                  >
                    <Icon size={20} color={mutedFg} />
                    <View style={styles.rowBody}>
                      <Text style={[styles.rowTitle, { color: fg }]} numberOfLines={1}>
                        {title}
                      </Text>
                      {summary ? (
                        <Text
                          style={[styles.rowSummary, { color: mutedFg }]}
                          numberOfLines={1}
                        >
                          {summary}
                        </Text>
                      ) : null}
                    </View>
                    <ChevronRight size={16} color={mutedFg} />
                  </Pressable>
                );
              })}
            </View>
          );
        })}
      </ScrollView>

      <Modal
        visible={sponsorOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setSponsorOpen(false)}
      >
        <Pressable
          style={styles.sponsorBackdrop}
          onPress={() => setSponsorOpen(false)}
          accessibilityRole="button"
          accessibilityLabel={copy.common.close}
        >
          <Pressable
            style={styles.sponsorClose}
            onPress={() => setSponsorOpen(false)}
            accessibilityRole="button"
            accessibilityLabel={copy.common.close}
          >
            <X size={24} color="#ffffff" />
          </Pressable>
          {sponsorSource ? (
            <Image
              source={sponsorSource}
              cachePolicy={mediaCachePolicy(sponsorSource)}
              contentFit="contain"
              style={styles.sponsorImage}
              accessibilityLabel={copy.settings.sponsor.code}
            />
          ) : null}
        </Pressable>
      </Modal>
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
  headerTitle: {
    fontSize: 22,
    fontWeight: "700",
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingVertical: 4,
    paddingBottom: 32,
  },
  groupSeparator: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 4,
  },
  row: {
    minHeight: 56,
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
  },
  rowBody: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "500",
  },
  rowSummary: {
    fontSize: 12,
    lineHeight: 16,
  },
  sponsorBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.92)",
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  sponsorClose: {
    position: "absolute",
    top: 52,
    right: 20,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: "rgba(255, 255, 255, 0.14)",
    alignItems: "center",
    justifyContent: "center",
  },
  sponsorImage: {
    width: "100%",
    height: "70%",
  },
});
