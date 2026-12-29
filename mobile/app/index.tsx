import { getBootState } from "@mobile/runtime/storage";
import { Redirect } from "expo-router";

export default function IndexRedirect() {
  const { activeOrigin, activeToken } = getBootState();

  if (!activeOrigin) {
    return <Redirect href="/server" />;
  }
  if (!activeToken) {
    return <Redirect href="/login" />;
  }
  return <Redirect href="/(tabs)/conversations" />;
}
