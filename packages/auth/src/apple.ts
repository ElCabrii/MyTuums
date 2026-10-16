/**
 * Sign in with Apple's server-side credentials.
 *
 * Apple's OAuth "client secret" is an ES256 JWT signed with the team's `.p8`
 * key and valid for at most six months. It is minted at runtime from the
 * Worker secret, so nobody rotates a static secret by hand: each isolate signs
 * a fresh one when it starts. The same credentials revoke a user's Apple
 * tokens when the account is deleted, which App Store review requires.
 */
import { importSigningKey, signJwt } from "./jwt.js";

/** What the deployment configures for Apple; all four are required together. */
export interface AppleCredentials {
  /** The Services ID the web flow uses (also the token audience). */
  clientId: string;
  teamId: string;
  /** The `.p8` key's identifier. */
  keyId: string;
  /** The `.p8` key: a PKCS #8 PEM block. */
  privateKey: string;
  /** The iOS app's bundle ID, accepted as an ID-token audience for a future native button. */
  appBundleIdentifier?: string;
}

/** Comfortably inside Apple's six-month maximum; isolates live far shorter. */
export const APPLE_CLIENT_SECRET_LIFETIME_SECONDS = 150 * 24 * 60 * 60;

export async function appleClientSecret(
  credentials: AppleCredentials,
  now: number = Date.now(),
): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  return signJwt(
    await importSigningKey(credentials.privateKey, "ES256"),
    "ES256",
    {
      iss: credentials.teamId,
      iat: issuedAt,
      exp: issuedAt + APPLE_CLIENT_SECRET_LIFETIME_SECONDS,
      aud: "https://appleid.apple.com",
      sub: credentials.clientId,
    },
    credentials.keyId,
  );
}

/**
 * Revokes one Apple token (refresh token preferred). True only for Apple's
 * 200; failures never throw, so a provider outage cannot block a deletion.
 */
export async function revokeAppleToken(
  credentials: Pick<AppleCredentials, "clientId">,
  clientSecret: string,
  token: { value: string; kind: "refresh_token" | "access_token" },
  transport: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await transport("https://appleid.apple.com/auth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: credentials.clientId,
        client_secret: clientSecret,
        token: token.value,
        token_type_hint: token.kind,
      }),
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}
