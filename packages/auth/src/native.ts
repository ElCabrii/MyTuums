/**
 * Native-app sign-in rules (RFC 8252 + RFC 7636), stated once.
 *
 * Browser-safe and import-free like `rules.ts`: the consent page in apps/web
 * and the server that issues the authorization code read the same allow-list,
 * so the page can never offer a redirect the server would refuse (or the
 * reverse). Nothing here throws.
 */

export const NATIVE_PLATFORMS = ["ios", "android", "desktop"] as const;
export type NativePlatform = (typeof NATIVE_PLATFORMS)[number];

/**
 * The only redirect URIs a mobile app may use: the app's registered custom
 * scheme, matched exactly (no query, fragment or other path). Adding an app
 * or a universal link means changing this list in a reviewed PR; it is
 * deliberately not an environment value.
 */
export const NATIVE_APP_REDIRECT_URIS: readonly string[] = ["mytuums://auth/callback"];

/** An authorization code is redeemed within a minute or it is worthless. */
export const NATIVE_CODE_TTL_SECONDS = 60;
/**
 * Approving an app needs a browser login from the last ten minutes, so a
 * session that was left open (or stolen) cannot be turned into a durable app
 * login by one click. Measured from `session.createdAt`, which refreshes never move.
 */
export const NATIVE_AUTHORIZE_FRESH_SECONDS = 600;
/** The server's answer to a stale browser session; the consent page keys on it. */
export const NATIVE_FRESH_LOGIN_MESSAGE = "Sign in again to approve this app.";
/** An account keeps at most this many native logins; issuing one more ends the oldest. */
export const NATIVE_SESSIONS_PER_USER = 10;
/**
 * A native login lasts 30 days from its last use; browser sessions keep Better
 * Auth's 7. It is extended once a day, the same cadence as the browser's
 * `updateAge`, so an app used weekly never has to sign in again.
 */
export const NATIVE_SESSION_SECONDS = 30 * 24 * 60 * 60;
export const NATIVE_SESSION_REFRESH_SECONDS = 24 * 60 * 60;
export const NATIVE_DEVICE_NAME_MAX_LENGTH = 64;
export const NATIVE_STATE_MAX_LENGTH = 256;

/** RFC 7636 section 4.2 S256 challenge: unpadded base64url of a SHA-256 digest. */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 section 4.1: a code verifier is 43 to 128 unreserved characters. */
export const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const STATE = /^[!-~]+$/;
/** Control (Cc) and format (Cf, which includes bidi overrides) characters. */
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
/** A URL scheme: the name is shown in the new-login email, where it would become an attacker link. */
const URL_SCHEME = /:\/\//;

/**
 * `http://127.0.0.1:<port>/<path>` or `http://[::1]:<port>/<path>` (RFC 8252
 * section 7.3). `localhost` is refused on purpose (section 8.3): a resolver
 * or hosts file can point it at a non-loopback address. The port has no
 * leading zero, the path is plain segments, and there is no userinfo, query
 * or fragment for a lookalike host or a smuggled parameter to hide in.
 */
const LOOPBACK_REDIRECT =
  /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})(?:\/[A-Za-z0-9_~-]+)*\/?$/;
const LOOPBACK_MAX_LENGTH = 100;

export function isAllowedNativeRedirect(platform: string, uri: string): boolean {
  if (platform === "ios" || platform === "android") return NATIVE_APP_REDIRECT_URIS.includes(uri);
  if (platform !== "desktop" || uri.length > LOOPBACK_MAX_LENGTH) return false;
  const port = LOOPBACK_REDIRECT.exec(uri)?.[1];
  return port !== undefined && Number(port) <= 65535;
}

export interface NativeAuthorization {
  platform: NativePlatform;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  deviceName: string | null;
}

export type NativeAuthorizationResult =
  { ok: true; value: NativeAuthorization } | { ok: false; reason: string };

/** The parameters of `/native/authorize` (query) and `POST /api/v1/native/authorizations` (body). */
export interface NativeAuthorizationInput {
  platform?: string | undefined;
  redirect_uri?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  state?: string | undefined;
  device_name?: string | undefined;
}

/** Validates one authorization request; the consent page and the server both call it. */
export function parseNativeAuthorization(
  input: NativeAuthorizationInput,
): NativeAuthorizationResult {
  const platform = NATIVE_PLATFORMS.find((known) => known === input.platform);
  if (!platform) return { ok: false, reason: "platform" };
  const redirectUri = input.redirect_uri ?? "";
  if (!isAllowedNativeRedirect(platform, redirectUri)) return { ok: false, reason: "redirect_uri" };
  const codeChallenge = input.code_challenge ?? "";
  if (!CODE_CHALLENGE.test(codeChallenge) || input.code_challenge_method !== "S256")
    return { ok: false, reason: "code_challenge" };
  const state = input.state ?? "";
  if (state.length > NATIVE_STATE_MAX_LENGTH || !STATE.test(state))
    return { ok: false, reason: "state" };
  const deviceName = (input.device_name ?? "").trim();
  if (
    [...deviceName].length > NATIVE_DEVICE_NAME_MAX_LENGTH ||
    HIDDEN_CHARACTERS.test(deviceName) ||
    URL_SCHEME.test(deviceName)
  )
    return { ok: false, reason: "device_name" };
  return {
    ok: true,
    value: { platform, redirectUri, codeChallenge, state, deviceName: deviceName || null },
  };
}

/** The redirect back to the app: the validated URI plus encoded parameters. */
export function nativeRedirectUrl(redirectUri: string, params: Record<string, string>): string {
  const query = Object.entries(params)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return `${redirectUri}?${query}`;
}
