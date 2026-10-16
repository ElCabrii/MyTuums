import { closeDb, auth, db, webOrigin } from "./testing/runtime.js";
import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appAuthorizationCode, pushSubscription, session, user } from "@my-tuums/db/schema";
import { APP_SESSION_TTL_MS, sessionCookieName } from "@my-tuums/auth/app-sessions";
import { respondToAuthorization } from "./app-auth.js";
import { appRouter } from "./router.js";
import { slideAppSession } from "./sessions.js";
import { createRateLimiter } from "./rate-limit.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  endedSessionStreams,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const ANDROID_REDIRECT = `${webOrigin}/app/callback/android`;

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

/** Confirms on the authorize page as `account` and returns the code from the 303. */
async function authorize(
  account: TestUser,
  challenge: string,
  overrides: Partial<Parameters<typeof respondToAuthorization>[2]> = {},
) {
  const result = await respondToAuthorization(
    { db, rateLimiter: createRateLimiter(), webOrigin },
    account.session.user,
    {
      client_id: "mytuums-android",
      redirect_uri: ANDROID_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "state-0123456789",
      decision: "allow",
      ...overrides,
    },
  );
  if (result.kind !== "redirect") throw new Error(`authorization refused: ${result.message}`);
  const location = new URL(result.location);
  return { location, code: location.searchParams.get("code") ?? "" };
}

function exchange(input: {
  code: string;
  codeVerifier: string;
  redirectUri?: string;
  clientId?: string;
}) {
  return call(
    appRouter.appAuth.exchange,
    {
      redirectUri: ANDROID_REDIRECT,
      clientId: "mytuums-android",
      deviceLabel: "Pixel 9 (test)",
      ...input,
    },
    { context: anonContext },
  );
}

async function bearerSession(token: string) {
  return auth.api.getSession({
    headers: new Headers({ cookie: `${await sessionCookieName(auth)}=${token}` }),
  });
}

describe("app sign-in", () => {
  it("issues a code the app exchanges once for its own Better Auth session", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();
    const { location, code } = await authorize(account, challenge);

    expect(`${location.origin}${location.pathname}`).toBe(ANDROID_REDIRECT);
    expect(location.searchParams.get("state")).toBe("state-0123456789");
    // Only a hash of the code is stored.
    const stored = await db.select().from(appAuthorizationCode);
    expect(stored.map((row) => row.codeHash)).not.toContain(code);

    const grant = await exchange({ code, codeVerifier: verifier });
    expect(grant.tokenType).toBe("Bearer");
    expect(grant.user.id).toBe(account.id);
    expect(grant.sessionId).not.toBe(account.session.session.id);

    // The bearer credential resolves through the production instance exactly
    // like a browser cookie, as a separate session with the app's label.
    const resolved = await bearerSession(grant.token);
    expect(resolved?.user.id).toBe(account.id);
    expect(resolved?.session.id).toBe(grant.sessionId);
    const [row] = await db.select().from(session).where(eq(session.id, grant.sessionId));
    expect(row).toMatchObject({ clientId: "mytuums-android", userAgent: "Pixel 9 (test)" });
    expect(row.expiresAt.getTime() - Date.now()).toBeGreaterThan(APP_SESSION_TTL_MS - 60_000);

    await expect(exchange({ code, codeVerifier: verifier })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      data: { code: "INVALID_GRANT" },
    });
  });

  it("lets exactly one of two concurrent exchanges of the same code succeed", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();
    const { code } = await authorize(account, challenge);

    const results = await Promise.allSettled([
      exchange({ code, codeVerifier: verifier }),
      exchange({ code, codeVerifier: verifier }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  });

  it("refuses a verifier that does not match the challenge, and burns the code", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();
    const other = await pkce();
    const { code } = await authorize(account, challenge);

    await expect(exchange({ code, codeVerifier: other.verifier })).rejects.toMatchObject({
      data: { code: "INVALID_GRANT" },
    });
    await expect(exchange({ code, codeVerifier: verifier })).rejects.toMatchObject({
      data: { code: "INVALID_GRANT" },
    });
  });

  it("refuses an expired code", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();
    const { code } = await authorize(account, challenge);
    await db
      .update(appAuthorizationCode)
      .set({ expiresAt: sql`cast(unixepoch('subsec') * 1000 as integer) - 1` });

    await expect(exchange({ code, codeVerifier: verifier })).rejects.toMatchObject({
      data: { code: "INVALID_GRANT" },
    });
  });

  it("refuses an exchange for a different redirect URI or client than the code was issued to", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();

    const forRedirect = await authorize(account, challenge);
    await expect(
      exchange({
        code: forRedirect.code,
        codeVerifier: verifier,
        redirectUri: "com.mytuums.app.debug:/oauth/callback/android",
      }),
    ).rejects.toMatchObject({ data: { code: "INVALID_GRANT" } });

    const forClient = await authorize(account, challenge);
    await expect(
      exchange({ code: forClient.code, codeVerifier: verifier, clientId: "mytuums-ios" }),
    ).rejects.toMatchObject({ data: { code: "INVALID_GRANT" } });
  });

  it("issues nothing for an unregistered redirect, an unknown client or a missing challenge", async () => {
    const account = await createTestUser();
    const { challenge } = await pkce();
    const refused = (overrides: Partial<Parameters<typeof respondToAuthorization>[2]>) =>
      respondToAuthorization(
        { db, rateLimiter: createRateLimiter(), webOrigin },
        account.session.user,
        {
          client_id: "mytuums-android",
          redirect_uri: ANDROID_REDIRECT,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "state-0123456789",
          decision: "allow",
          ...overrides,
        },
      );

    for (const overrides of [
      { redirect_uri: "https://attacker.example/app/callback/android" },
      { client_id: "someone-else" },
      { code_challenge_method: "plain" },
      { code_challenge: null },
    ])
      expect(await refused(overrides)).toMatchObject({ kind: "refused", status: 400 });
    expect(
      await db
        .select()
        .from(appAuthorizationCode)
        .where(eq(appAuthorizationCode.userId, account.id)),
    ).toHaveLength(0);
  });

  it("does not authorize an account that still owes legal consent", async () => {
    const account = await createTestUser();
    const { challenge } = await pkce();
    const owing = { ...account.session.user, legalAcceptedAt: null, legalVersion: null };
    const result = await respondToAuthorization(
      { db, rateLimiter: createRateLimiter(), webOrigin },
      owing,
      {
        client_id: "mytuums-android",
        redirect_uri: ANDROID_REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "state-0123456789",
        decision: "allow",
      },
    );
    expect(result).toMatchObject({ kind: "refused", status: 403 });
  });

  it("refuses to hand a suspended account a session even with a valid code", async () => {
    const account = await createTestUser();
    const { verifier, challenge } = await pkce();
    const { code } = await authorize(account, challenge);
    await db
      .update(user)
      .set({ banned: true, banExpires: new Date(Date.now() + 3_600_000) })
      .where(eq(user.id, account.id));

    await expect(exchange({ code, codeVerifier: verifier })).rejects.toMatchObject({
      code: "FORBIDDEN",
      data: { code: "ACCOUNT_BANNED" },
    });
  });
});

describe("device sessions", () => {
  async function signedInApp(account: TestUser) {
    const { verifier, challenge } = await pkce();
    const { code } = await authorize(account, challenge);
    return exchange({ code, codeVerifier: verifier });
  }

  it("lists the caller's sessions with the app's label and marks the current one", async () => {
    const account = await createTestUser();
    const app = await signedInApp(account);

    const { items } = await call(appRouter.session.list, undefined, {
      context: contextFor(account),
    });
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: account.session.session.id, current: true, platform: "web" }),
        expect.objectContaining({
          id: app.sessionId,
          current: false,
          platform: "android",
          label: "Pixel 9 (test)",
        }),
      ]),
    );
  });

  it("revokes another session immediately, with its push registration and live streams", async () => {
    const account = await createTestUser();
    const app = await signedInApp(account);
    await db.insert(pushSubscription).values({
      id: crypto.randomUUID(),
      userId: account.id,
      sessionId: app.sessionId,
      endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
      applicationServerKey: "B".repeat(87),
    });

    const result = await call(
      appRouter.session.revoke,
      { sessionId: app.sessionId },
      { context: contextFor(account) },
    );

    expect(result.revoked).toBe(true);
    expect(await bearerSession(app.token)).toBeNull();
    expect(
      await db.select().from(pushSubscription).where(eq(pushSubscription.sessionId, app.sessionId)),
    ).toHaveLength(0);
    expect(endedSessionStreams).toContainEqual({ userId: account.id, sessionId: app.sessionId });
  });

  it("cannot revoke someone else's session", async () => {
    const owner = await createTestUser();
    const stranger = await createTestUser();

    const result = await call(
      appRouter.session.revoke,
      { sessionId: owner.session.session.id },
      { context: contextFor(stranger) },
    );

    expect(result.revoked).toBe(false);
    expect((await bearerSession(owner.sessionCookie))?.user.id).toBe(owner.id);
  });

  it("signs an app out even while its account owes legal consent", async () => {
    const account = await createTestUser();
    const app = await signedInApp(account);
    const resolved = await bearerSession(app.token);
    if (!resolved) throw new Error("expected the app session to resolve");
    const owing = {
      ...contextFor(account),
      session: {
        ...resolved,
        user: { ...resolved.user, legalAcceptedAt: null, legalVersion: null },
      },
    };

    expect(await call(appRouter.session.signOut, undefined, { context: owing })).toEqual({
      signedOut: true,
    });
    expect(await bearerSession(app.token)).toBeNull();
  });

  it("slides an app session to thirty days at most once a day, and leaves browser sessions alone", async () => {
    const account = await createTestUser();
    const app = await signedInApp(account);
    const soon = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
    await db.update(session).set({ expiresAt: soon }).where(eq(session.id, app.sessionId));

    await slideAppSession(db, await bearerSession(app.token));
    const [slid] = await db.select().from(session).where(eq(session.id, app.sessionId));
    expect(slid.expiresAt.getTime() - Date.now()).toBeGreaterThan(APP_SESSION_TTL_MS - 60_000);

    const before = account.session.session.expiresAt.getTime();
    await slideAppSession(db, account.session);
    const [browser] = await db
      .select()
      .from(session)
      .where(eq(session.id, account.session.session.id));
    expect(browser.expiresAt.getTime()).toBe(before);
  });
});
