/**
 * The first-party app clients that may sign in through the authorize page.
 *
 * Browser-safe and dependency-free: the web's authorize page reads the client
 * ids and platform names, and `src/app-auth.ts` enforces the redirect URIs.
 *
 * Redirect URIs are an exact-match allowlist per client and environment
 * (RFC 8252). Production accepts only verified https callbacks on the web
 * origin (Android App Links, iOS associated domains) and the desktop loopback
 * listener on any port. Preview and local development additionally accept the
 * debug builds' private-use scheme, because App Links and associated domains
 * cannot verify against Access-protected or localhost hosts.
 */
import type { AppPlatform } from "./constants.js";

export const APP_CLIENT_IDS = ["mytuums-android", "mytuums-ios", "mytuums-desktop"] as const;
export type AppClientId = (typeof APP_CLIENT_IDS)[number];

export const APP_CLIENT_PLATFORM = {
  "mytuums-android": "android",
  "mytuums-ios": "ios",
  "mytuums-desktop": "desktop",
} as const satisfies Record<AppClientId, AppPlatform>;

/** The fixed path a desktop app's loopback listener serves (any port). */
export const DESKTOP_CALLBACK_PATH = "/oauth/callback";

/** The private-use scheme debug builds register; never accepted in production. */
export const DEBUG_CALLBACK_SCHEME = "com.mytuums.app.debug";

export const PRODUCTION_WEB_ORIGIN = "https://mytuums.com";

export function isAppClientId(value: string): value is AppClientId {
  return APP_CLIENT_IDS.some((id) => id === value);
}

/** The https callback each mobile platform registers on the web origin. */
export function appCallbackPath(platform: "android" | "ios"): string {
  return `/app/callback/${platform}`;
}

function isLoopbackCallback(uri: URL): boolean {
  const port = Number(uri.port);
  return (
    uri.protocol === "http:" &&
    (uri.hostname === "127.0.0.1" || uri.hostname === "[::1]") &&
    uri.port !== "" &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    uri.pathname === DESKTOP_CALLBACK_PATH &&
    uri.search === "" &&
    uri.hash === "" &&
    uri.username === "" &&
    uri.password === ""
  );
}

/** Whether `redirectUri` is registered for `clientId` in the environment served from `webOrigin`. */
export function isAllowedRedirectUri(
  webOrigin: string,
  clientId: AppClientId,
  redirectUri: string,
): boolean {
  if (redirectUri.length > 512) return false;
  const platform = APP_CLIENT_PLATFORM[clientId];
  if (platform === "desktop") {
    try {
      return isLoopbackCallback(new URL(redirectUri));
    } catch {
      return false;
    }
  }
  const allowed = [`${new URL(webOrigin).origin}${appCallbackPath(platform)}`];
  if (new URL(webOrigin).origin !== PRODUCTION_WEB_ORIGIN)
    allowed.push(`${DEBUG_CALLBACK_SCHEME}:/oauth/callback/${platform}`);
  return allowed.includes(redirectUri);
}
