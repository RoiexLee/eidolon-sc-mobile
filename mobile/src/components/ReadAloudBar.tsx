import { copy } from "@/i18n";
import {
  BARS,
  readAloudKey,
  type NativeReadAloudController,
  type Said,
} from "@mobile/adapters/readAloud.native";
import { Pause, Play } from "lucide-react-native";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Animated,
  Pressable,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";

const t = copy.conversation.readAloud;

export type ReadAloudController = Pick<
  NativeReadAloudController,
  "getState" | "getPosition" | "subscribe" | "read" | "toggle" | "stop"
>;

export type ReadAloudBarProps = {
  controller: ReadAloudController;
  said: Said;
  inCall: boolean;
  herMarkColor: string;
  timeZone: string;
  onGoOwnKeys: () => void;
};

function formatDuration(seconds: number): string {
  if (!(seconds > 0)) return "";
  const whole = Math.max(1, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

function formatUsedUp(retryAt: string, timeZone: string): string {
  try {
    const at = new Date(Math.ceil(Date.parse(retryAt) / 60_000) * 60_000);
    const time = new Intl.DateTimeFormat("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(at);
    return t.usedUp(time);
  } catch {
    return t.usedUp("");
  }
}

function normalizePeaks(peaks: number[] | null): number[] {
  if (!peaks || peaks.length === 0) {
    return Array.from({ length: BARS }, () => 0.3);
  }
  if (peaks.length === BARS) return peaks;
  return Array.from({ length: BARS }, (_, i) => {
    const idx = Math.min(peaks.length - 1, Math.floor((i / BARS) * peaks.length));
    return Math.max(0.1, Math.min(1, peaks[idx] ?? 0.3));
  });
}

function Waveform({
  peaks,
  progress,
  herMarkColor,
  idleBarColor,
  pulsing,
}: {
  peaks: number[] | null;
  progress: number;
  herMarkColor: string;
  idleBarColor: string;
  pulsing: boolean;
}) {
  const pulse = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (!pulsing) {
      pulse.setValue(1);
      return;
    }
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, { toValue: 0.4, duration: 650, useNativeDriver: true }),
        Animated.timing(pulse, { toValue: 1, duration: 650, useNativeDriver: true }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  }, [pulse, pulsing]);

  const bars = useMemo(() => normalizePeaks(peaks), [peaks]);

  return (
    <Animated.View style={[styles.waveform, pulsing && { opacity: pulse }]}>
      {bars.map((height, i) => {
        const played = peaks !== null && (i + 0.5) / bars.length <= progress;
        const barHeight = Math.max(3, Math.round(height * 18));
        return (
          <View
            key={i}
            style={[
              styles.waveBar,
              {
                height: barHeight,
                backgroundColor: played ? herMarkColor : idleBarColor,
              },
            ]}
          />
        );
      })}
    </Animated.View>
  );
}

/**
 * 气泡下方的原版朗读语音条（1:1 对齐 frontend/src/components/conversations/ReadAloud.tsx）：
 * - voicing: 转圈 + 28 根呼吸竖条
 * - ready: rounded-full 胶囊，角色印象色播放/暂停键 + 28 根随进度染色竖条波形 + m:ss 时长
 * - failed: 失败原因 + 「再试一次」+ 可选「去设置自带密钥」
 */
export function ReadAloudBar({
  controller,
  said,
  inCall,
  herMarkColor,
  timeZone,
  onGoOwnKeys,
}: ReadAloudBarProps) {
  const isDark = useColorScheme() === "dark";
  const key = readAloudKey(said);

  const state = useSyncExternalStore(
    controller.subscribe,
    () => controller.getState(key),
    () => undefined,
  );

  const isPlaying = state?.status === "ready" && state.playing;
  const duration = state?.status === "ready" ? state.duration : 0;
  const [progress, setProgress] = useState(0);

  useEffect(() => {
    const measure = () => {
      const pos = controller.getPosition(key);
      setProgress(duration > 0 ? Math.min(1, Math.max(0, pos / duration)) : 0);
    };
    measure();
    if (!isPlaying) return;
    let rafId = 0;
    const tick = () => {
      measure();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [controller, duration, isPlaying, key]);

  if (!state) return null;

  const fg = isDark ? "#fafafa" : "#0a0a0a";
  const muted = isDark ? "#262626" : "#f5f5f5";
  const mutedFg = isDark ? "#a1a1a1" : "#696969";
  const idleBarColor = isDark ? "rgba(250,250,250,0.22)" : "rgba(10,10,10,0.2)";

  if (state.status === "failed") {
    const reason = state.retryAt
      ? formatUsedUp(state.retryAt, timeZone)
      : state.failure.message;
    return (
      <View style={styles.failedRow}>
        <Text style={[styles.failedText, { color: mutedFg }]}>{reason}</Text>
        <Pressable
          disabled={inCall}
          onPress={() => controller.read(said)}
          hitSlop={6}
          accessibilityRole="button"
          style={({ pressed }) => ({ opacity: inCall ? 0.45 : pressed ? 0.65 : 1 })}
        >
          <Text style={[styles.failedLink, { color: fg }]}>{t.retry}</Text>
        </Pressable>
        {state.failure.toOwnKeys ? (
          <Pressable
            onPress={onGoOwnKeys}
            hitSlop={6}
            accessibilityRole="button"
            style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
          >
            <Text style={[styles.failedLink, { color: fg }]}>{t.toOwnKeys}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  if (state.status === "voicing") {
    return (
      <View
        accessibilityLabel={t.voicing}
        style={[styles.pill, { backgroundColor: muted }]}
      >
        <ActivityIndicator size="small" color={mutedFg} />
        <Waveform
          peaks={null}
          progress={0}
          herMarkColor={herMarkColor}
          idleBarColor={idleBarColor}
          pulsing
        />
      </View>
    );
  }

  const durationLabel = formatDuration(state.duration);

  return (
    <Pressable
      disabled={inCall}
      onPress={() => controller.toggle(key)}
      accessibilityRole="button"
      accessibilityLabel={state.playing ? t.pause : t.play}
      style={({ pressed }) => [
        styles.pill,
        {
          backgroundColor: muted,
          opacity: inCall ? 0.5 : pressed ? 0.85 : 1,
        },
      ]}
    >
      {state.playing ? (
        <Pause size={15} color={herMarkColor} fill={herMarkColor} />
      ) : (
        <Play size={15} color={herMarkColor} fill={herMarkColor} />
      )}
      <Waveform
        peaks={state.peaks}
        progress={progress}
        herMarkColor={herMarkColor}
        idleBarColor={idleBarColor}
        pulsing={false}
      />
      {durationLabel ? (
        <Text style={[styles.duration, { color: mutedFg }]}>{durationLabel}</Text>
      ) : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    height: 40,
    alignSelf: "flex-start",
    borderRadius: 999,
    paddingLeft: 12,
    paddingRight: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  waveform: {
    height: 20,
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
  },
  waveBar: {
    width: 2,
    borderRadius: 999,
  },
  duration: {
    fontSize: 11,
    fontVariant: ["tabular-nums"],
  },
  failedRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: 8,
    paddingHorizontal: 4,
    marginTop: 4,
  },
  failedText: {
    fontSize: 11,
    lineHeight: 16,
  },
  failedLink: {
    fontSize: 11,
    fontWeight: "600",
  },
});
