/**
 * App sign-in: the authorization-code flow with PKCE (RFC 8252 and RFC 7636)
 * that lets the Android, iOS and desktop apps sign in through the web.
 *
 * 1. The app opens `/authorize` on the web origin in the system browser with
 *    `client_id`, `redirect_uri`, `code_challenge` (S256) and `state`.
 * 2. The page requires a signed-in, fully set-up account (the normal web
 *    sign-in, verification, consent and onboarding run first), then asks the
 *    person to confirm. The confirmation is a top-level form POST that the HTTP
 *    boundary hands to `respondToAuthorization`, which mints a single-use code
 *    and answers with a 303 to the registered redirect URI. The code never
 *    reaches page script.
 * 3. The app posts the code and its PKCE verifier to `appAuth.exchange` on
 *    `/api/v1`, which consumes the code atomically and creates the app's own
 *    Better Auth session.
 *
 * Codes carry 256 bits of randomness, are stored only as SHA-256 hashes,
 * expire after 60 seconds and are never logged.
 */
import { ORPCError } from "@orpc/server";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "@my-tuums/db";
import { appAuthorizationCode, user } from "@my-tuums/db/schema";
import {
  createAppClientSession,
  DEVICE_LABEL_MAX_LENGTH,
  sessionCookieName,
} from "@my-tuums/auth/app-sessions";
import { getClientIp } from "@my-tuums/auth/client-ip";
import { hasCompletedOnboarding, hasCurrentLegalConsent } from "@my-tuums/auth/rules";
import { APP_CLIENT_IDS, APP_CLIENT_PLATFORM, isAllowedRedirectUri } from "./app-clients.js";
import { APP_PLATFORMS } from "./constants.js";
import type { SessionUser as AuthSessionUser } from "./context.js";
import { SessionUser } from "./outputs.js";
import { baseProcedure, protectedProcedure, publicRateLimit, rateLimit } from "./procedures.js";
import { RATE_LIMITS, type RateLimiter } from "./rate-limit.js";

const now = sql`cast(unixepoch('subsec') * 1000 as integer)`;

/** How long a minted code may wait for its exchange. */
export const AUTHORIZATION_CODE_TTL_MS = 60_000;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function sha256(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

async function codeHash(code: string): Promise<string> {
  return [...(await sha256(code))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Compares two same-alphabet strings without an early exit on the first difference. */
function constantTimeEqual(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1)
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  return difference === 0;
}

const AuthorizationRequest = z.object({
  clientId: z.enum(APP_CLIENT_IDS),
  redirectUri: z.string().max(512),
  // BASE64URL(SHA-256(verifier)): always 43 characters.
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  codeChallengeMethod: z.literal("S256"),
  // Opaque to the server; printable ASCII without spaces, bounded.
  state: z
    .string()
    .min(8)
    .max(512)
    .regex(/^[\x21-\x7e]+$/),
});
export type AuthorizationRequest = z.infer<typeof AuthorizationRequest>;

/** The authorize page's query parameters (or the confirmation form's fields), unparsed. */
export interface AuthorizationFields {
  client_id: string | null;
  redirect_uri: string | null;
  code_challenge: string | null;
  code_challenge_method: string | null;
  state: string | null;
}

/** The validated request, or null for an unknown client, an unregistered redirect or bad PKCE. */
export function parseAuthorizationRequest(
  webOrigin: string,
  fields: AuthorizationFields,
): AuthorizationRequest | null {
  const parsed = AuthorizationRequest.safeParse({
    clientId: fields.client_id,
    redirectUri: fields.redirect_uri,
    codeChallenge: fields.code_challenge,
    codeChallengeMethod: fields.code_challenge_method,
    state: fields.state,
  });
  if (!parsed.success) return null;
  return isAllowedRedirectUri(webOrigin, parsed.data.clientId, parsed.data.redirectUri)
    ? parsed.data
    : null;
}

function invalidAuthorizationRequest() {
  return new ORPCError("BAD_REQUEST", {
    message: "This sign-in request is not valid. Return to the app and try again.",
    data: { code: "INVALID_AUTHORIZATION_REQUEST" },
  });
}

function invalidGrant() {
  return new ORPCError("BAD_REQUEST", {
    message: "This sign-in code is invalid or has expired. Sign in again.",
    data: { code: "INVALID_GRANT" },
  });
}

function withParameters(redirectUri: string, parameters: Record<string, string>): string {
  const target = new URL(redirectUri);
  for (const [name, value] of Object.entries(parameters)) target.searchParams.set(name, value);
  return target.toString();
}

/** Whether an account may hand a session to an app right now. */
function canAuthorize(account: AuthSessionUser): boolean {
  const banned =
    account.banned === true && (!account.banExpires || account.banExpires.getTime() > Date.now());
  return !banned && hasCurrentLegalConsent(account) && hasCompletedOnboarding(account);
}

/** Mints a code for a validated request; only its hash is stored. Returns the code once. */
export async function issueAuthorizationCode(
  db: Database,
  userId: string,
  request: AuthorizationRequest,
): Promise<string> {
  const code = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await db.batch([
    // Opportunistic, bounded cleanup: an expired code is unusable already.
    db
      .delete(appAuthorizationCode)
      .where(
        sql`${appAuthorizationCode.codeHash} in (select code_hash from app_authorization_code where expires_at <= ${now} limit 100)`,
      ),
    db.insert(appAuthorizationCode).values({
      codeHash: await codeHash(code),
      userId,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      expiresAt: sql`${now} + ${AUTHORIZATION_CODE_TTL_MS}`,
    }),
  ]);
  return code;
}

export type AuthorizationResponse =
  | { kind: "redirect"; location: string }
  | { kind: "refused"; status: 400 | 401 | 403 | 429; message: string };

/**
 * Answers the authorize page's confirmation form. The HTTP boundary has
 * already established that this is a same-origin, top-level navigation, so the
 * redirect it returns goes to the browser, never to page script.
 */
export async function respondToAuthorization(
  services: { db: Database; rateLimiter: RateLimiter; webOrigin: string },
  account: AuthSessionUser | null,
  form: AuthorizationFields & { decision: string | null },
): Promise<AuthorizationResponse> {
  if (!account) return { kind: "refused", status: 401, message: "Sign in to continue." };
  const request = parseAuthorizationRequest(services.webOrigin, form);
  if (!request)
    return { kind: "refused", status: 400, message: invalidAuthorizationRequest().message };
  if (form.decision === "deny")
    return {
      kind: "redirect",
      location: withParameters(request.redirectUri, {
        error: "access_denied",
        state: request.state,
      }),
    };
  if (!canAuthorize(account))
    return {
      kind: "refused",
      status: 403,
      message: "Finish setting up your account on the web, then try again.",
    };
  const budget = await services.rateLimiter.consume(
    `${RATE_LIMITS.appAuthIssue.name}:user:${account.id}`,
    RATE_LIMITS.appAuthIssue,
  );
  if (!budget.allowed)
    return {
      kind: "refused",
      status: 429,
      message: "You're doing that too fast. Try again in a moment.",
    };
  const code = await issueAuthorizationCode(services.db, account.id, request);
  return {
    kind: "redirect",
    location: withParameters(request.redirectUri, { code, state: request.state }),
  };
}

const authorizationInput = z.object({
  clientId: z.string().max(64),
  redirectUri: z.string().max(512),
  codeChallenge: z.string().max(128),
  codeChallengeMethod: z.string().max(16),
  state: z.string().max(512),
});

/** What `appAuth.exchange` hands an app: its bearer credential and the account. */
export const AppSessionGrant = z.object({
  /** Send as `Authorization: Bearer <token>` to `/api/v1`, `/media` and `/events/messages` only. */
  token: z.string(),
  tokenType: z.literal("Bearer"),
  /** The session's current expiry; it slides forward with use (see the contract doc). */
  expiresAt: z.date(),
  sessionId: z.string(),
  user: SessionUser,
});

export const appAuthRouter = {
  /**
   * Validates an authorize-page request for the signed-in person so the page
   * can name the app before asking. Issuing the code is not a procedure: it is
   * the confirmation form's top-level POST (see `respondToAuthorization`).
   */
  authorization: protectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(authorizationInput)
    .output(z.object({ clientId: z.enum(APP_CLIENT_IDS), platform: z.enum(APP_PLATFORMS) }))
    .handler(({ input, context }) => {
      const request = parseAuthorizationRequest(context.webOrigin, {
        client_id: input.clientId,
        redirect_uri: input.redirectUri,
        code_challenge: input.codeChallenge,
        code_challenge_method: input.codeChallengeMethod,
        state: input.state,
      });
      if (!request) throw invalidAuthorizationRequest();
      return { clientId: request.clientId, platform: APP_CLIENT_PLATFORM[request.clientId] };
    }),

  /**
   * Exchanges a code and its PKCE verifier for a new app session. Built from
   * `baseProcedure`: the caller has no session yet, and the code plus verifier
   * are the capability. Any failure consumes the code.
   */
  exchange: baseProcedure
    .use(publicRateLimit(RATE_LIMITS.appAuthExchange))
    .input(
      z.object({
        code: z.string().min(16).max(128),
        codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
        redirectUri: z.string().max(512),
        clientId: z.string().max(64),
        deviceLabel: z.string().trim().min(1).max(DEVICE_LABEL_MAX_LENGTH),
      }),
    )
    .output(AppSessionGrant)
    .handler(async ({ input, context }) => {
      const auth = context.auth;
      if (!auth) throw new ORPCError("SERVICE_UNAVAILABLE");
      // One statement checks expiry and consumes the code, so concurrent
      // exchanges of the same code cannot both succeed.
      const [grant] = await context.db
        .delete(appAuthorizationCode)
        .where(
          and(
            eq(appAuthorizationCode.codeHash, await codeHash(input.code)),
            sql`${appAuthorizationCode.expiresAt} > ${now}`,
          ),
        )
        .returning();
      if (!grant) throw invalidGrant();
      const challenge = base64url(await sha256(input.codeVerifier));
      if (
        grant.clientId !== input.clientId ||
        grant.redirectUri !== input.redirectUri ||
        !constantTimeEqual(grant.codeChallenge, challenge)
      )
        throw invalidGrant();

      const [account] = await context.db
        .select({ banned: user.banned, banExpires: user.banExpires })
        .from(user)
        .where(eq(user.id, grant.userId));
      if (!account) throw invalidGrant();
      // Better Auth's own ban hook runs only inside its endpoints; this is not one.
      if (account.banned && (!account.banExpires || account.banExpires.getTime() > Date.now()))
        throw new ORPCError("FORBIDDEN", {
          message: "This account is suspended.",
          data: { code: "ACCOUNT_BANNED" },
        });

      const created = await createAppClientSession(auth, {
        userId: grant.userId,
        clientId: grant.clientId,
        deviceLabel: input.deviceLabel,
        ipAddress: context.headers ? getClientIp(context.headers) : null,
      });
      const resolved = await auth.api.getSession({
        headers: new Headers({ cookie: `${await sessionCookieName(auth)}=${created.token}` }),
      });
      if (!resolved) throw new ORPCError("INTERNAL_SERVER_ERROR");
      return {
        token: created.token,
        tokenType: "Bearer" as const,
        expiresAt: created.expiresAt,
        sessionId: created.sessionId,
        user: resolved.user,
      };
    }),
};
