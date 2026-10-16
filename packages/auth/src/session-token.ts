/**
 * The shape of a signed session token — Better Auth's 32-character
 * alphanumeric token, a dot, and the 44-character base64 HMAC — the value a
 * session cookie carries and app clients send as a bearer credential.
 *
 * Dependency-free on purpose: the HTTP boundary checks a bearer's shape before
 * any session lookup and must not pull Better Auth into its bundle.
 */
const SIGNED_TOKEN = /^[A-Za-z0-9]{32}\.[A-Za-z0-9+/]{43}=$/;

export function isSignedSessionToken(value: string): boolean {
  return SIGNED_TOKEN.test(value);
}
