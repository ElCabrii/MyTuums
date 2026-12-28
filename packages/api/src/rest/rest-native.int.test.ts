import { createHash, randomUUID } from "node:crypto";
import { nativeAuthorizationCode, session, verification } from "@my-tuums/db/schema";
import { and, eq, isNotNull } from "drizzle-orm";
import { user } from "@my-tuums/db/schema";
import { z } from "zod";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NATIVE_FRESH_LOGIN_MESSAGE,
  NATIVE_SESSION_SECONDS,
  NATIVE_SESSIONS_PER_USER,
} from "@my-tuums/auth/native";
import { createNativeSession } from "@my-tuums/auth";
import { requestAccountDeletion } from "../account-deletion.js";
import { cleanupNativeAuthorizationCodes, codeChallengeOf } from "../native-auth.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import {
  createPasswordTestUser,
  createTestUser,
  freshSessionFor,
  setUserBan,
  setUserRole,
  sessionHeaders,
  testEmailSender,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { REST_TEST_REQUEST_ID, jsonRequest, restRequest } from "../testing/rest.js";
import { auth, closeDb, db } from "../testing/runtime.js";

/**
 * Native-app sign-in over the REST app and the real Better Auth instance: the
 * authorize / exchange handshake, bearer authentication, and the revocation
 * guarantee (a login ended on the web stops the app at its next request).
 * Which paths accept a bearer token is the Worker's rule, tested in
 * apps/server/src/worker-request-handler.test.ts.
 */

// The seams around the session insert, after the exchange's account check: a
// test lands a deletion request or a ban just before the insert, or a deletion
// request just after it commits.
let beforeSessionInsert: (() => Promise<void>) | undefined;
let afterSessionInsert: (() => Promise<void>) | undefined;

beforeEach(async () => {
  beforeSessionInsert = undefined;
  afterSessionInsert = undefined;
  await truncateAll();
});
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const redirectBody = z.object({ redirectUrl: z.string() });
const loginBody = z.object({ token: z.string(), expiresAt: z.string() });

const REDIRECT = "mytuums://auth/callback";
const VERIFIER = "v".repeat(43) + "-._~";

async function authorizationBody(overrides: Record<string, string> = {}, verifier = VERIFIER) {
  return {
    platform: "ios",
    redirect_uri: REDIRECT,
    code_challenge: await codeChallengeOf(verifier),
    code_challenge_method: "S256",
    state: "state-123",
    device_name: "Gab's iPhone",
    ...overrides,
  };
}

/** What the signed-in browser does on "Allow": returns the code from the redirect. */
async function authorize(
  account: TestUser,
  overrides: Record<string, string> = {},
  verifier = VERIFIER,
) {
  const response = await restRequest(
    "/api/v1/native/authorizations",
    jsonRequest("POST", await authorizationBody(overrides, verifier)),
    account,
  );
  expect(response.status).toBe(200);
  const { redirectUrl } = redirectBody.parse(await response.json());
  const url = new URL(redirectUrl);
  expect(`${url.protocol}//${url.host}${url.pathname}`).toBe(REDIRECT);
  expect(url.searchParams.get("state")).toBe("state-123");
  const code = url.searchParams.get("code");
  if (!code) throw new Error("the redirect carried no code");
  return code;
}

function exchange(
  body: { code: string; code_verifier?: string; redirect_uri?: string },
  services = {},
) {
  return restRequest(
    "/api/v1/native/sessions",
    jsonRequest("POST", { code_verifier: VERIFIER, redirect_uri: REDIRECT, ...body }),
    undefined,
    services,
    async (input) => {
      await beforeSessionInsert?.();
      const login = await createNativeSession(auth, input);
      await afterSessionInsert?.();
      return login;
    },
  );
}

async function nativeLogin(account: TestUser) {
  const response = await exchange({ code: await authorize(account) });
  expect(response.status).toBe(200);
  const login = loginBody.parse(await response.json());
  // Every revocation test below starts from a login that demonstrably works.
  expect((await meWith(login.token)).status).toBe(200);
  return login;
}

/** A moderator bans the account, which must also end every login it holds. */
async function ban(target: TestUser) {
  const moderator = await createTestUser();
  await setUserRole(moderator.id, "admin");
  return restRequest(
    `/api/v1/moderation/users/${target.id}/bans`,
    jsonRequest("POST", { reason: "abuse" }),
    await freshSessionFor(moderator),
  );
}

const DAY = 24 * 60 * 60 * 1000;

/** The stored expiry of the one native login, as a distance from now. */
async function nativeExpiresInMs(account: TestUser) {
  const rows = await db.select().from(session).where(eq(session.userId, account.id));
  const native = rows.find((row) => row.clientPlatform !== null);
  return (native?.expiresAt.getTime() ?? 0) - Date.now();
}

async function setNativeExpiry(account: TestUser, fromNowMs: number) {
  await db
    .update(session)
    .set({ expiresAt: new Date(Date.now() + fromNowMs) })
    .where(and(eq(session.userId, account.id), isNotNull(session.clientPlatform)));
}

const asApp = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
const meWith = (token: string) => restRequest("/api/v1/me", asApp(token));

describe("native sign-in handshake", () => {
  it("issues a login for the app that is separate from the browser's", async () => {
    const account = await createTestUser();
    const { token, expiresAt } = await nativeLogin(account);

    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(await (await meWith(token)).json()).toMatchObject({ id: account.id });

    const rows = await db.select().from(session).where(eq(session.userId, account.id));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.clientPlatform === "ios")).toMatchObject({
      deviceName: "Gab's iPhone",
    });
  });

  it("stores only a hash of the code, and nothing more than a minute away", async () => {
    const account = await createTestUser();
    const code = await authorize(account);
    const [row] = await db.select().from(nativeAuthorizationCode);
    expect(row?.codeHash).not.toBe(code);
    expect(row?.codeHash).not.toBe(createHash("sha256").update(code).digest("base64url"));
    const lifetime = (row?.expiresAt.getTime() ?? 0) - (row?.createdAt.getTime() ?? 0);
    expect(lifetime).toBeLessThanOrEqual(60_000);
  });

  it("accepts a desktop loopback redirect", async () => {
    const account = await createTestUser();
    const redirect = "http://127.0.0.1:51789/callback";
    const response = await restRequest(
      "/api/v1/native/authorizations",
      jsonRequest("POST", await authorizationBody({ platform: "desktop", redirect_uri: redirect })),
      account,
    );
    expect(response.status).toBe(200);
    const { redirectUrl } = redirectBody.parse(await response.json());
    const url = new URL(redirectUrl);
    expect(url.origin + url.pathname).toBe(redirect);
    const done = await exchange({
      code: url.searchParams.get("code") ?? "",
      redirect_uri: redirect,
    });
    expect(done.status).toBe(200);
  });

  it("refuses to issue a code for a redirect outside the allow-list", async () => {
    const account = await createTestUser();
    for (const redirect_uri of [
      "https://evil.example/callback",
      "http://127.0.0.1.evil.com:8080/callback",
      "http://localhost:8080/callback",
      "mytuums://auth/callback?x=1",
    ]) {
      const response = await restRequest(
        "/api/v1/native/authorizations",
        jsonRequest("POST", await authorizationBody({ redirect_uri })),
        account,
      );
      expect(response.status, redirect_uri).toBe(400);
    }
    expect(await db.select().from(nativeAuthorizationCode)).toHaveLength(0);
  });

  it("issues codes only to a signed-in browser session", async () => {
    const response = await restRequest(
      "/api/v1/native/authorizations",
      jsonRequest("POST", await authorizationBody()),
    );
    expect(response.status).toBe(401);
  });

  it("refuses a code to an app's login sent as the cookie, so a stolen token mints no login", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    const response = await restRequest(
      "/api/v1/native/authorizations",
      jsonRequest("POST", await authorizationBody()),
      { ...account, sessionCookie: token },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await db.select().from(nativeAuthorizationCode)).toHaveLength(0);
  });

  it("refuses a cross-site request for a code", async () => {
    const account = await createTestUser();
    const init = jsonRequest("POST", await authorizationBody());
    const response = await restRequest(
      "/api/v1/native/authorizations",
      { ...init, headers: { ...init.headers, origin: "https://evil.example" } },
      account,
    );
    expect(response.status).toBe(403);
    expect(await db.select().from(nativeAuthorizationCode)).toHaveLength(0);
  });

  it("redeems a code once", async () => {
    const code = await authorize(await createTestUser());
    expect((await exchange({ code })).status).toBe(200);
    const again = await exchange({ code });
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("refuses an expired code", async () => {
    const code = await authorize(await createTestUser());
    await db.update(nativeAuthorizationCode).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await exchange({ code })).status).toBe(400);
  });

  it("refuses the wrong verifier, and the code is spent by the attempt", async () => {
    const account = await createTestUser();
    const code = await authorize(account);
    const wrong = await exchange({ code, code_verifier: "w".repeat(50) });
    expect(wrong.status).toBe(400);
    expect((await exchange({ code })).status).toBe(400);
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(1);
  });

  it("refuses a different redirect than the one the code was issued for", async () => {
    const code = await authorize(await createTestUser());
    const response = await exchange({ code, redirect_uri: "http://127.0.0.1:9999/callback" });
    expect(response.status).toBe(400);
  });

  it("refuses a code that was never issued", async () => {
    const response = await exchange({ code: randomUUID() });
    expect(response.status).toBe(400);
  });

  it("answers every failure the same way", async () => {
    const code = await authorize(await createTestUser());
    const bodies = [
      await (await exchange({ code: "unknown" })).text(),
      await (await exchange({ code, code_verifier: "w".repeat(50) })).text(),
      await (await exchange({ code })).text(),
    ];
    expect(new Set(bodies).size).toBe(1);
  });

  it("rate-limits redemption by client address", async () => {
    const rateLimiter = createRateLimiter();
    const statuses: number[] = [];
    for (let attempt = 0; attempt <= RATE_LIMITS.nativeExchange.limit; attempt++) {
      statuses.push((await exchange({ code: "unknown" }, { rateLimiter })).status);
    }
    expect(statuses.slice(0, RATE_LIMITS.nativeExchange.limit)).toEqual(
      Array(RATE_LIMITS.nativeExchange.limit).fill(400),
    );
    expect(statuses.at(-1)).toBe(429);
  });

  it("rate-limits issuing codes per account", async () => {
    const account = await createTestUser();
    const rateLimiter = createRateLimiter();
    let last = 0;
    for (let attempt = 0; attempt <= RATE_LIMITS.nativeAuthorize.limit; attempt++) {
      const response = await restRequest(
        "/api/v1/native/authorizations",
        jsonRequest("POST", await authorizationBody()),
        account,
        { rateLimiter },
      );
      last = response.status;
    }
    expect(last).toBe(429);
  });

  it("does not issue a login to an account banned after the code was issued", async () => {
    const account = await createTestUser();
    const code = await authorize(account);
    expect((await ban(account)).status).toBe(200);
    expect((await exchange({ code })).status).toBe(403);
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(0);
  });

  describe("an exchange that races an account closing leaves no login", () => {
    const requestDeletion = (account: TestUser) =>
      requestAccountDeletion(db, { userId: account.id, fallbackLocale: "en" }).then(
        () => undefined,
      );

    async function raceAndExpectNoLogin(account: TestUser) {
      const response = await exchange({ code: await authorize(account) });
      expect(
        await db
          .select()
          .from(session)
          .where(and(eq(session.userId, account.id), isNotNull(session.clientPlatform))),
      ).toHaveLength(0);
      expect(vi.mocked(testEmailSender.send)).not.toHaveBeenCalled();
      return response;
    }

    it("when a deletion request commits before the session is inserted", async () => {
      const account = await createTestUser();
      beforeSessionInsert = () => requestDeletion(account);
      const response = await raceAndExpectNoLogin(account);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "BAD_REQUEST", message: "Invalid or expired authorization code." },
      });
    });

    it("when a deletion request commits just after the session is inserted", async () => {
      const account = await createTestUser();
      afterSessionInsert = () => requestDeletion(account);
      const response = await raceAndExpectNoLogin(account);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: { code: "BAD_REQUEST", message: "Invalid or expired authorization code." },
      });
    });

    it("when a ban lands in the gap: the database refuses the insert, a server error", async () => {
      const account = await createTestUser();
      beforeSessionInsert = () => setUserBan(account.id, { reason: "abuse", expiresAt: null });
      const response = await raceAndExpectNoLogin(account);
      expect(response.status).not.toBe(200);
      expect(await response.text()).not.toContain("token");
    });
  });
});

describe("approving an app needs a recent login", () => {
  async function ageLogin(account: TestUser, minutes: number) {
    await db
      .update(session)
      .set({ createdAt: new Date(Date.now() - minutes * 60_000) })
      .where(eq(session.id, account.session.session.id));
  }
  const authorizeAs = async (account: TestUser) =>
    restRequest(
      "/api/v1/native/authorizations",
      jsonRequest("POST", await authorizationBody()),
      await freshSessionFor(account),
    );

  it("refuses a browser login older than ten minutes and issues no code", async () => {
    const account = await createTestUser();
    await ageLogin(account, 11);
    const response = await authorizeAs(account);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "FORBIDDEN", message: NATIVE_FRESH_LOGIN_MESSAGE },
    });
    expect(await db.select().from(nativeAuthorizationCode)).toHaveLength(0);
  });

  it("accepts one just inside the window, and a refresh does not extend it", async () => {
    const account = await createTestUser();
    await ageLogin(account, 9);
    expect((await authorizeAs(account)).status).toBe(200);
    // Reading the session slides expiry and updated_at, never created_at.
    await db
      .update(session)
      .set({ updatedAt: new Date() })
      .where(eq(session.id, account.session.session.id));
    await ageLogin(account, 11);
    expect((await authorizeAs(account)).status).toBe(403);
  });
});

describe("unredeemed codes", () => {
  it("are purged once expired, live ones stay (the maintenance duty)", async () => {
    const account = await createTestUser();
    await authorize(account);
    await authorize(account);
    const [expired] = await db.select().from(nativeAuthorizationCode);
    await db
      .update(nativeAuthorizationCode)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(nativeAuthorizationCode.codeHash, expired?.codeHash ?? ""));
    await cleanupNativeAuthorizationCodes(db);
    const left = await db.select().from(nativeAuthorizationCode);
    expect(left).toHaveLength(1);
    expect(left[0]?.codeHash).not.toBe(expired?.codeHash);
  });
});

describe("native logins per account", () => {
  it("keeps ten: issuing an eleventh ends the oldest, and leaves browser sessions alone", async () => {
    const account = await createTestUser();
    const tokens: string[] = [];
    for (let attempt = 0; attempt < NATIVE_SESSIONS_PER_USER + 1; attempt++) {
      tokens.push((await nativeLogin(account)).token);
      // created_at orders them; keep the clock moving between inserts.
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const rows = await db.select().from(session).where(eq(session.userId, account.id));
    expect(rows.filter((row) => row.clientPlatform !== null)).toHaveLength(
      NATIVE_SESSIONS_PER_USER,
    );
    expect(rows.filter((row) => row.clientPlatform === null)).toHaveLength(1);
    expect((await meWith(tokens[0] ?? "")).status).toBe(401);
    expect((await meWith(tokens[1] ?? "")).status).toBe(200);
    expect((await meWith(tokens.at(-1) ?? "")).status).toBe(200);
  });
});

describe("native login lifetime", () => {
  it("lasts 30 days from the exchange", async () => {
    const account = await createTestUser();
    const { expiresAt } = await nativeLogin(account);
    expect(new Date(expiresAt).getTime() - Date.now()).toBeGreaterThan(
      NATIVE_SESSION_SECONDS * 1000 - 60_000,
    );
    expect(await nativeExpiresInMs(account)).toBeGreaterThan(29 * DAY);
  });

  // Idle for 20 days: Better Auth's own refresh (last 6 days of 7) would not
  // fire, so only the daily slide extends it.
  it("slides back to 30 days when used after a day", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    await setNativeExpiry(account, 10 * DAY);
    expect((await meWith(token)).status).toBe(200);
    expect(await nativeExpiresInMs(account)).toBeGreaterThan(29 * DAY);
  });

  // Inside Better Auth's own refresh window the 7-day write would cut it back.
  it("is not cut back to 7 days by Better Auth's refresh", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    await setNativeExpiry(account, 3 * DAY);
    const response = await auth.handler(
      new Request("http://localhost:3001/api/auth/get-session", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    expect(await nativeExpiresInMs(account)).toBeGreaterThan(29 * DAY);
  });

  it("leaves a browser session at 7 days", async () => {
    const account = await createTestUser();
    await db
      .update(session)
      .set({ expiresAt: new Date(Date.now() + 3 * DAY) })
      .where(eq(session.id, account.session.session.id));
    expect((await restRequest("/api/v1/me", {}, account)).status).toBe(200);
    const [row] = await db.select().from(session).where(eq(session.id, account.session.session.id));
    const left = (row?.expiresAt.getTime() ?? 0) - Date.now();
    expect(left).toBeGreaterThan(6 * DAY);
    expect(left).toBeLessThanOrEqual(7 * DAY);
  });
});

describe("new native login email", () => {
  const sent = () => vi.mocked(testEmailSender.send);

  it("tells the owner once, with platform and device, and nothing secret", async () => {
    const account = await createTestUser();
    const code = await authorize(account);
    const { token } = loginBody.parse(await (await exchange({ code })).json());
    expect(sent()).toHaveBeenCalledTimes(1);
    const email = sent().mock.calls[0]?.[0];
    expect(email?.to).toBe(account.session.user.email);
    expect(email?.subject).toBe("New sign-in to the MyTuums app");
    expect(email?.text).toContain('iOS app on "Gab\'s iPhone"');
    expect(email?.text).toContain("http://localhost:3001/settings/account");
    for (const secret of [token, code, VERIFIER]) {
      expect(email?.text).not.toContain(secret);
      expect(email?.html).not.toContain(secret);
    }
  });

  it("is in French for an account that prefers it", async () => {
    const account = await createTestUser();
    await db.update(user).set({ localePreference: "fr" }).where(eq(user.id, account.id));
    await nativeLogin(account);
    expect(sent().mock.calls[0]?.[0].subject).toBe("Nouvelle connexion à l'app MyTuums");
  });

  it("is not sent when the exchange fails", async () => {
    const code = await authorize(await createTestUser());
    expect((await exchange({ code, code_verifier: "w".repeat(50) })).status).toBe(400);
    expect(sent()).not.toHaveBeenCalled();
  });

  it("never fails the exchange when sending fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    sent().mockRejectedValueOnce(new Error("alice@example.com is not deliverable"));
    const account = await createTestUser();
    const response = await exchange({ code: await authorize(account) });
    expect(response.status).toBe(200);
    expect(error).toHaveBeenCalledWith({
      event: "native_sign_in_email_failed",
      requestId: REST_TEST_REQUEST_ID,
    });
    error.mockRestore();
  });
});

describe("bearer authentication", () => {
  it("is not how a page learns a token: Better Auth emits set-auth-token, the Worker strips it", async () => {
    // Canary for the strip in worker-request-handler.ts: if the plugin stops
    // emitting this header the Worker rule is dead code and can go.
    const account = await createPasswordTestUser();
    const response = await auth.handler(
      new Request("http://localhost:3001/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3001" },
        body: JSON.stringify({ email: account.email, password: account.password }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("set-auth-token")).toBeTruthy();
  });

  it("refuses a bare session token, which list-sessions shows to the web", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    const raw = token.split(".")[0] ?? "";
    expect((await meWith(raw)).status).toBe(401);
    expect((await meWith(`${token}x`)).status).toBe(401);
    expect((await meWith(token)).status).toBe(200);
  });
});

describe("revocation stops the app at its next request", () => {
  it("ending the login from the web sessions list", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    const headers = sessionHeaders(account);
    const listed = await auth.api.listSessions({ headers });
    const native = listed.find((entry) => entry.clientPlatform === "ios");
    expect(native).toMatchObject({ deviceName: "Gab's iPhone" });
    await auth.api.revokeSession({ headers, body: { token: native?.token ?? "" } });

    expect((await meWith(token)).status).toBe(401);
    // The browser's own login is untouched.
    expect(await auth.api.getSession({ headers })).not.toBeNull();
  });

  it("signing out everywhere", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    await auth.api.revokeSessions({ headers: sessionHeaders(account) });
    expect((await meWith(token)).status).toBe(401);
  });

  it("the app signing itself out", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);
    const response = await auth.handler(
      new Request("http://localhost:3001/api/auth/sign-out", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(200);
    expect((await meWith(token)).status).toBe(401);
    expect(await auth.api.getSession({ headers: sessionHeaders(account) })).not.toBeNull();
  });

  it("a password reset", async () => {
    const account = await createPasswordTestUser();
    const { token } = await nativeLogin(account);

    const resetToken = randomUUID();
    await db.insert(verification).values({
      id: randomUUID(),
      identifier: `reset-password:${resetToken}`,
      value: account.id,
      expiresAt: new Date(Date.now() + 60_000),
    });
    await auth.api.resetPassword({ body: { newPassword: "a-new-Passw0rd!", token: resetToken } });

    expect((await meWith(token)).status).toBe(401);
  });

  it("a ban", async () => {
    const account = await createTestUser();
    const { token } = await nativeLogin(account);

    expect((await ban(account)).status).toBe(200);

    expect((await meWith(token)).status).toBe(401);
  });
});
