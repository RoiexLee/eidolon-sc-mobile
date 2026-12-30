import type { Heart } from "@/lib/affinity";
import { Heart as HeartIcon, HeartCrack, HeartOff } from "lucide-react-native";
import { StyleSheet, View } from "react-native";

export type TierHeartSize = "badge" | "small" | number;

const SIZE_MAP = {
  badge: 20,
  small: 14,
} as const;

export type TierHeartProps = {
  heart: Heart;
  color: string;
  size?: TierHeartSize;
};

/**
 * 五档好感度心形（1:1 对齐原版 frontend/src/components/app/TierHeart.tsx）：
 * - off（冷淡）: HeartOff
 * - crack（疏远）: HeartCrack
 * - outline（信任）: 空心 Heart
 * - half（亲近）: 空心 Heart 叠一层仅露下半 50% 的实心 Heart
 * - filled（亲密）: 实心 Heart
 */
export function TierHeart({ heart, color, size = "badge" }: TierHeartProps) {
  const px = typeof size === "number" ? size : SIZE_MAP[size];

  if (heart === "off") {
    return <HeartOff size={px} color={color} />;
  }
  if (heart === "crack") {
    return <HeartCrack size={px} color={color} />;
  }
  if (heart === "outline") {
    return <HeartIcon size={px} color={color} fill="none" />;
  }
  if (heart === "filled") {
    return <HeartIcon size={px} color={color} fill={color} />;
  }

  // half: empty outline heart + bottom-half clipped filled heart
  const halfHeight = px / 2;
  return (
    <View style={[styles.wrap, { width: px, height: px }]}>
      <HeartIcon size={px} color={color} fill="none" />
      <View style={[styles.halfClip, { height: halfHeight }]}>
        <View style={{ position: "absolute", left: 0, top: -halfHeight }}>
          <HeartIcon size={px} color={color} fill={color} />
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  halfClip: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    overflow: "hidden",
  },
});
