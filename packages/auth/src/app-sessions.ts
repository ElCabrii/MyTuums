/**
 * App-client sessions: the bearer credential the Android, iOS and desktop apps
 * hold after the authorize-page code exchange.
 *
 * Every app sign-in is an ordinary Better Auth session row, created through
 * Better Auth's own adapter and hooks, so revocation, bans, the sign-out and
 * push cascades and every procedure gate treat it exactly like a browser
 * session. The bearer token is the same signed value a session cookie
 * carries (`<token>.<HMAC-SHA256>`): a database read alone cannot forge one.
 *
 * The HTTP boundary turns `Authorization: Bearer <value>` into that cookie
 * for the three routes that accept bearer credentials (`/api/v1`, `/media`,
 * `/events/messages`), so session resolution has exactly one implementation.
 */
import { isAPIError } from "better-auth/api";
import { makeSignature } from "better-auth/crypto";
import type { Auth } from "./index.js";

/** An app session slides this long from its last use: thirty days. */
export const APP_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The slide is written at most this often per session: once a day. */
export const APP_SESSION_REFRESH_MS = 24 * 60 * 60 * 1000;

/** Longest stored device label (`session.user_agent`), in characters. */
export const DEVICE_LABEL_MAX_LENGTH = 100;

/** The session cookie name this deployment uses (`__Secure-` prefixed over HTTPS). */
export async function sessionCookieName(auth: Auth): Promise<string> {
  return (await auth.$context).authCookies.sessionToken.name;
}

/** Collapses whitespace and control characters, then bounds the label. */
export function normalizeDeviceLabel(label: string): string {
  return label
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DEVICE_LABEL_MAX_LENGTH);
}

/**
 * Request headers that resolve `rawToken`'s session through Better Auth, for
 * server-side calls that must act as the caller (`auth.api.updateUser`,
 * `auth.api.deleteUser`) so every endpoint hook and rule still runs.
 * `locale` selects the language of any email the endpoint sends.
 */
export async function sessionHeaders(
  auth: Auth,
  rawToken: string,
  locale: "en" | "fr" = "en",
): Promise<Headers> {
  const context = await auth.$context;
  const signed = `${rawToken}.${await makeSignature(rawToken, context.secret)}`;
  return new Headers({
    cookie: `${context.authCookies.sessionToken.name}=${signed}; PARAGLIDE_LOCALE=${locale}`,
  });
}

/**
 * Deletes an account at once, through Better Auth's adapter (the same calls
 * its confirmed-deletion endpoint makes). Only for an account whose address
 * cannot receive the confirmation email and whose session is a fresh web
 * sign-in; every other deletion goes through the emailed token.
 */
export async function deleteAccountNow(auth: Auth, userId: string): Promise<void> {
  const context = await auth.$context;
  // The same pre-deletion hook Better Auth's endpoint runs (Apple revocation).
  const user = await context.internalAdapter.findUserById(userId);
  if (user) await context.options.user?.deleteUser?.beforeDelete?.(user);
  await context.internalAdapter.deleteUser(userId);
  await context.internalAdapter.deleteUserSessions(userId);
  await context.internalAdapter.deleteAccounts(userId);
}

/** A refusal from one of Better Auth's endpoints, reduced to what callers branch on. */
export interface AuthRefusal {
  status: number;
  /** Better Auth's own error code, such as `USERNAME_IS_ALREADY_TAKEN`. */
  code: string | null;
  message: string;
}

/** Classifies an error thrown by `auth.api.*`; null for anything that is not an API refusal. */
export function authRefusal(error: Error): AuthRefusal | null {
  if (!isAPIError(error)) return null;
  const body = error.body;
  return {
    status: error.statusCode,
    code: body && "code" in body && body.code !== undefined ? String(body.code) : null,
    message: error.message,
  };
}

export interface AppClientSession {
  sessionId: string;
  /** The bearer credential. Never logged and never stored by the server in this form. */
  token: string;
  expiresAt: Date;
}

/**
 * Creates a new session for `userId` on behalf of an app client.
 *
 * Callers must already have checked the account may sign in: Better Auth's
 * ban hook only runs inside one of its own endpoints, which this is not.
 */
export async function createAppClientSession(
  auth: Auth,
  input: { userId: string; clientId: string; deviceLabel: string; ipAddress: string | null },
): Promise<AppClientSession> {
  const context = await auth.$context;
  const created = await context.internalAdapter.createSession(
    input.userId,
    false,
    {
      clientId: input.clientId,
      userAgent: normalizeDeviceLabel(input.deviceLabel),
      ipAddress: input.ipAddress ?? "",
      expiresAt: new Date(Date.now() + APP_SESSION_TTL_MS),
    },
    // Apply the override after Better Auth's defaults, so the app lifetime
    // replaces the browser's seven days.
    true,
  );
  return {
    sessionId: created.id,
    token: `${created.token}.${await makeSignature(created.token, context.secret)}`,
    expiresAt: created.expiresAt,
  };
}
