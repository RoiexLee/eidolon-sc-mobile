import { getBootState } from "@mobile/runtime/storage";
import { Redirect } from "expo-router";

export default function IndexRedirect() {
  const { appMode, hasLocalLlmKey, activeOrigin, activeToken } = getBootState();

  if (appMode === "local") {
    return <Redirect href={hasLocalLlmKey ? "/(tabs)/conversations" : "/onboarding"} />;
  }
  if (!activeOrigin) {
    return <Redirect href="/server" />;
  }
  if (!activeToken) {
    return <Redirect href="/login" />;
  }
  return <Redirect href="/(tabs)/conversations" />;
}
