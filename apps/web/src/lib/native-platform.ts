import { m } from "@/paraglide/messages.js";

export function nativePlatformLabel(platform: string | null | undefined): string {
  if (platform === "ios") return m.native_platform_ios();
  if (platform === "android") return m.native_platform_android();
  if (platform === "desktop") return m.native_platform_desktop();
  return m.native_platform_unknown();
}
