import { imageColorScale } from "@/lib/imageColor";
import { mediaCachePolicy, resolveMediaSource } from "@mobile/runtime/mediaSource";
import { Image } from "expo-image";
import { useEffect, useMemo, useState } from "react";
import {
  StyleSheet,
  Text,
  useColorScheme,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";

function safeWallColor(hex: string | undefined, mode: "light" | "dark"): string {
  if (!hex) return mode === "dark" ? "#262626" : "#f5f5f5";
  try {
    return imageColorScale(hex).wall[mode];
  } catch {
    return mode === "dark" ? "#262626" : "#f5f5f5";
  }
}

export type CharacterAvatarProps = {
  name: string;
  shortName?: string | null;
  avatarUrl?: string | null;
  color?: string;
  size?: number;
  ringColor?: string;
  ringGapColor?: string;
  backgroundColor?: string;
  textColor?: string;
  style?: StyleProp<ViewStyle>;
};

export function CharacterAvatar({
  name,
  shortName,
  avatarUrl,
  color,
  size = 56,
  ringColor,
  ringGapColor,
  backgroundColor,
  textColor,
  style,
}: CharacterAvatarProps) {
  const isDark = useColorScheme() === "dark";
  const colorMode: "light" | "dark" = isDark ? "dark" : "light";

  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);

  const source = useMemo(() => resolveMediaSource(avatarUrl), [avatarUrl]);
  const bg = backgroundColor ?? safeWallColor(color, colorMode);
  const fg = textColor ?? (isDark ? "#fafafa" : "#0a0a0a");
  const initial = (shortName?.trim() || name.trim()).slice(0, 1);
  const radius = size / 2;

  const inner = (
    <View
      style={[
        styles.circle,
        {
          width: size,
          height: size,
          borderRadius: radius,
          backgroundColor: bg,
        },
        !ringColor && style,
      ]}
    >
      {source && !failed ? (
        <Image
          source={source}
          style={{ width: size, height: size }}
          contentFit="cover"
          cachePolicy={mediaCachePolicy(source)}
          onError={() => setFailed(true)}
        />
      ) : (
        <Text
          style={[
            styles.fallback,
            {
              color: fg,
              fontSize: Math.max(11, Math.round(size * 0.34)),
            },
          ]}
        >
          {initial}
        </Text>
      )}
    </View>
  );

  if (!ringColor) return inner;

  const outerSize = size + 8;
  const gapBg = ringGapColor ?? (isDark ? "#0a0a0a" : "#ffffff");
  return (
    <View
      style={[
        styles.ring,
        {
          width: outerSize,
          height: outerSize,
          borderRadius: outerSize / 2,
          borderColor: ringColor,
          backgroundColor: gapBg,
        },
        style,
      ]}
    >
      {inner}
    </View>
  );
}

const styles = StyleSheet.create({
  circle: {
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  fallback: {
    fontWeight: "600",
  },
  ring: {
    borderWidth: 2,
    padding: 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
