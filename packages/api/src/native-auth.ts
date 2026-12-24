import { and, desc, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import { nativeSignInEmail } from "@my-tuums/auth";
import {
  NATIVE_AUTHORIZE_FRESH_SECONDS,
  NATIVE_CODE_TTL_SECONDS,
  NATIVE_FRESH_LOGIN_MESSAGE,
  NATIVE_SESSIONS_PER_USER,
  type NativeAuthorization,
} from "@my-tuums/auth/native";
import type { PgDatabase } from "@my-tuums/db";
import { nativeAuthorizationCode, session, user } from "@my-tuums/db/schema";
import type { EmailSender } from "./context.js";
import { AppError } from "./errors.js";
import { deactivated } from "./visibility.js";

/**
 * The server half of the native-app sign-in (docs/native-auth.md): a signed-in
 * browser issues a one-minute, single-use code bound to the app's PKCE
 * challenge and redirect; the app redeems it for a login of its own.
 */

const INVALID_CODE = "Invalid or expired authorization code.";

export function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** RFC 7636 `S256`: the unpadded base64url SHA-256 of the verifier. */
export async function codeChallengeOf(verifier: string): Promise<string> {
  return base64Url(await sha256(verifier));
}

/** Only this hash is stored, so a database read cannot redeem a code. */
async function hashCode(code: string): Promise<string> {
  return base64Url(await sha256(`native-authorization-code:${code}`));
}

/** Stores a fresh code for the user and returns it; it is shown once, in the redirect. */
export async function issueAuthorizationCode(
  db: PgDatabase,
  userId: string,
  authorization: NativeAuthorization,
): Promise<string> {
  const code = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const codeHash = await hashCode(code);
  // Also purged by the maintenance Workflow; doing it here keeps the table
  // small even where that has not run yet.
  await cleanupNativeAuthorizationCodes(db);
  await db.insert(nativeAuthorizationCode).values({
    codeHash,
    userId,
    codeChallenge: authorization.codeChallenge,
    redirectUri: authorization.redirectUri,
    platform: authorization.platform,
    deviceName: authorization.deviceName,
    expiresAt: sql`now() + make_interval(secs => ${NATIVE_CODE_TTL_SECONDS})`,
  });
  return code;
}

export interface RedeemedCode {
  userId: string;
  platform: NativeAuthorization["platform"];
  deviceName: string | null;
}

/**
 * Consumes a code. The row is deleted before anything else is checked, so a
 * code is single-use even when the verifier or redirect is wrong, and every
 * failure (unknown, reused, expired, wrong verifier, wrong redirect) answers
 * identically.
 */
export async function redeemAuthorizationCode(
  db: PgDatabase,
  input: { code: string; codeVerifier: string; redirectUri: string },
): Promise<RedeemedCode> {
  const [row] = await db
    .delete(nativeAuthorizationCode)
    .where(eq(nativeAuthorizationCode.codeHash, await hashCode(input.code)))
    .returning({
      userId: nativeAuthorizationCode.userId,
      codeChallenge: nativeAuthorizationCode.codeChallenge,
      redirectUri: nativeAuthorizationCode.redirectUri,
      platform: nativeAuthorizationCode.platform,
      deviceName: nativeAuthorizationCode.deviceName,
      expired: sql<boolean>`${nativeAuthorizationCode.expiresAt} <= now()`,
    });
  if (
    !row ||
    row.expired ||
    row.redirectUri !== input.redirectUri ||
    row.codeChallenge !== (await codeChallengeOf(input.codeVerifier))
  ) {
    throw new AppError("BAD_REQUEST", { message: INVALID_CODE });
  }
  const platform = row.platform;
  if (platform !== "ios" && platform !== "android" && platform !== "desktop") {
    throw new AppError("BAD_REQUEST", { message: INVALID_CODE });
  }

  // A ban removes every login and forbids new ones; an app signing in after
  // the code was issued must not slip past it.
  const [account] = await db
    .select({
      banned: user.banned,
      banExpires: user.banExpires,
      deactivated: sql<boolean>`${user.deletionRequestedAt} is not null`,
    })
    .from(user)
    .where(eq(user.id, row.userId));
  // A deactivated account (deletion pending) gets no new login from a code
  // issued before the request; signing in through the browser cancels it first.
  if (!account || account.deactivated) throw new AppError("BAD_REQUEST", { message: INVALID_CODE });
  if (
    account.banned &&
    (account.banExpires === null || account.banExpires.getTime() > Date.now())
  ) {
    throw new AppError("FORBIDDEN", { message: "Your account is banned." });
  }
  return { userId: row.userId, platform, deviceName: row.deviceName };
}

/**
 * Refuses a login older than ten minutes, so approving an app (and deleting an
 * account) needs a recent sign-in. `message` is what the caller's page keys on.
 */
export function requireFreshLogin(
  createdAt: Date | string,
  message: string = NATIVE_FRESH_LOGIN_MESSAGE,
  now = Date.now(),
): void {
  if (now - new Date(createdAt).getTime() > NATIVE_AUTHORIZE_FRESH_SECONDS * 1000) {
    throw new AppError("FORBIDDEN", { message });
  }
}

/**
 * Tells the account owner a native app just signed in, so a login they did
 * not approve is noticed. Called after the session is committed, outside any
 * transaction: a failed send never fails the exchange. The message carries the
 * platform, device name and time only: no token, code or address.
 */
export async function notifyNativeSignIn(
  { db, emailSender, webOrigin }: { db: PgDatabase; emailSender: EmailSender; webOrigin: string },
  login: RedeemedCode,
  requestId: string,
): Promise<void> {
  try {
    const [owner] = await db
      .select({ email: user.email, localePreference: user.localePreference })
      .from(user)
      .where(eq(user.id, login.userId));
    if (!owner) return;
    const email = await nativeSignInEmail(
      webOrigin,
      { platform: login.platform, deviceName: login.deviceName, at: new Date() },
      owner.localePreference === "fr" ? "fr" : "en",
    );
    await emailSender.send({ to: owner.email, ...email });
  } catch {
    console.error({ event: "native_sign_in_email_failed", requestId });
  }
}

/**
 * The exchange's second account check, run once the session row exists. The
 * first check and Better Auth's insert are separate steps, so a deletion request
 * that committed in between has already deleted every login but this one.
 * Refuses the exchange (like any invalid code) when the account is deactivated,
 * whether or not a login was left to remove. A ban needs no such step: the
 * `session_refuse_banned` trigger refuses the insert itself.
 *
 * One statement, so the closed state and the delete share a snapshot. The
 * `for share` read waits for a deletion request that is still in flight (it
 * holds the user row), so a session committed before that request commits is
 * seen as closed here; do not drop it.
 */
export async function revokeIfAccountClosed(db: PgDatabase, userId: string): Promise<void> {
  const { rows } = await db.execute<{ closed: boolean }>(sql`
    with account as (
      select ${deactivated} as closed from ${user} where ${user.id} = ${userId} for share
    ), revoked as (
      delete from ${session}
      where ${session.userId} = ${userId} and ${session.clientPlatform} is not null
        and exists (select 1 from account where closed)
      returning 1
    )
    select closed from account`);
  if (rows[0]?.closed !== false) throw new AppError("BAD_REQUEST", { message: INVALID_CODE });
}

/** Ends the account's oldest native logins beyond the newest ten; browser sessions are untouched. */
export async function pruneNativeSessions(db: PgDatabase, userId: string): Promise<void> {
  const isNative = and(eq(session.userId, userId), isNotNull(session.clientPlatform));
  const newest = db
    .select({ id: session.id })
    .from(session)
    .where(isNative)
    .orderBy(desc(session.createdAt), desc(session.id))
    .limit(NATIVE_SESSIONS_PER_USER);
  await db.delete(session).where(and(isNative, notInArray(session.id, newest)));
}

/** Removes codes nobody redeemed; the maintenance Workflow calls it, and issuance does too. */
export async function cleanupNativeAuthorizationCodes(
  db: Pick<PgDatabase, "delete">,
): Promise<void> {
  await db
    .delete(nativeAuthorizationCode)
    .where(sql`${nativeAuthorizationCode.expiresAt} <= now()`);
}
