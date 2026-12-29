import { randomUUID } from "node:crypto";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { and, eq } from "drizzle-orm";
import { account, user } from "@my-tuums/db/schema";
import { UNVERIFIED_PROVIDER_EMAIL_CODE } from "@my-tuums/auth/rules";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { truncateAll } from "./testing/harness.js";
import {
  auth,
  authEmails,
  closeDb,
  db,
  providerAuth,
  testHelpers,
  webOrigin,
} from "./testing/runtime.js";

/**
 * Pins Better Auth's rule: with no trusted provider (`trustedProviders: []`),
 * a provider is linked to an existing verified account on an email match only
 * when it reports its own email as verified. If a Better Auth upgrade changes
 * that, this fails. The first block drives `handleOAuthUserInfo` directly; the
 * Google case and the sign-up cases below go through the real callback.
 */
beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function signInWith(providerId: string, email: string, emailVerified: boolean) {
  const accountId = randomUUID();
  const result = await handleOAuthUserInfo(
    // SAFETY: handleOAuthUserInfo reads only `c.context` on these paths (checked in
    // link-account.mjs); the production instance supplies it.
    { context: await auth.$context } as Parameters<typeof handleOAuthUserInfo>[0],
    {
      userInfo: { id: accountId, email, name: "Provider Name", emailVerified },
      account: { providerId, accountId },
      callbackURL: "http://localhost:3001",
    },
  );
  return { result, accountId };
}

describe("account linking by email", () => {
  it("refuses an untrusted provider's unverified email and links a verified one", async () => {
    const test = await testHelpers();
    const email = `link+${randomUUID()}@example.com`;
    const existing = test.createUser({ email, emailVerified: true });
    await test.saveUser(existing);
    const linked = () =>
      db
        .select({ providerId: account.providerId })
        .from(account)
        .where(eq(account.userId, existing.id));

    const refused = await signInWith("discord", email, false);
    expect(refused.result.error).toBe("account not linked");
    expect(await linked()).toEqual([]);

    const accepted = await signInWith("discord", email, true);
    expect(accepted.result.error).toBeNull();
    expect(await linked()).toEqual([{ providerId: "discord" }]);
  });
});

/**
 * A first sign-up through a provider that reports the address as unverified.
 *
 * Driven through the real `/sign-in/social` and `/callback/:id` endpoints with
 * only the provider's two HTTP calls stubbed, so the assertions cover what the
 * browser actually receives (redirect, cookies) and what the database holds.
 */
interface ProfileClaims {
  sub: string;
  email: string | null;
  email_verified?: boolean;
  name: string;
  picture: string;
}

const jwt = (claims: ProfileClaims) =>
  ["{}", JSON.stringify(claims), "signature"]
    .map((part) => Buffer.from(part).toString("base64url"))
    .join(".");

const json = (body: string) =>
  new Response(body, { headers: { "content-type": "application/json" } });

// Discord derives the default avatar from the numeric id, so the id must be one.
const snowflake = () => BigInt(`0x${randomUUID().replaceAll("-", "").slice(0, 15)}`).toString();

type Provider = "discord" | "twitch" | "google";

function stubProvider(
  provider: Provider,
  accountId: string,
  email: string | null,
  verified: boolean | undefined,
) {
  const tokens = {
    access_token: "access",
    refresh_token: "refresh",
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid",
  };
  const profile = {
    sub: accountId,
    email,
    email_verified: verified,
    name: "Provider Name",
    picture: "https://pictures.example.test/a.png",
  };
  vi.stubGlobal("fetch", (input: Request | string | URL) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "discord.com" && url.pathname.endsWith("/token"))
      return json(JSON.stringify(tokens));
    if (url.hostname === "discord.com") {
      return json(
        JSON.stringify({
          id: accountId,
          username: "provider",
          discriminator: "0",
          avatar: "picture",
          email,
          verified,
        }),
      );
    }
    return json(JSON.stringify({ ...tokens, id_token: jwt(profile) }));
  });
}

async function signInThrough(
  provider: Provider,
  email: string | null,
  verified: boolean | undefined,
  accountId = snowflake(),
) {
  stubProvider(provider, accountId, email, verified);
  const started = await providerAuth.handler(
    new Request(`${webOrigin}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: webOrigin },
      body: JSON.stringify({
        provider,
        callbackURL: `${webOrigin}/`,
        errorCallbackURL: `${webOrigin}/login`,
      }),
    }),
  );
  // SAFETY: `/sign-in/social` answers `{ url, redirect }` when the provider is configured.
  const { url } = (await started.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cookie = started.headers
    .getSetCookie()
    .map((entry) => entry.split(";")[0])
    .join("; ");
  const callback = await providerAuth.handler(
    new Request(`${webOrigin}/api/auth/callback/${provider}?code=code&state=${state}`, {
      headers: { cookie },
    }),
  );
  return {
    accountId,
    location: new URL(callback.headers.get("location") ?? "", webOrigin),
    cookie: callback.headers
      .getSetCookie()
      .map((entry) => entry.split(";")[0])
      .join("; "),
    hasSession: callback.headers.getSetCookie().some((entry) => entry.includes("session_token=")),
  };
}

const rowsFor = async (provider: string, accountId: string, email: string | null) => ({
  users: email
    ? await db.select({ id: user.id, banned: user.banned }).from(user).where(eq(user.email, email))
    : [],
  accounts: await db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.providerId, provider), eq(account.accountId, accountId))),
});

describe("first sign-up through a provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    authEmails.length = 0;
  });

  it.each(["discord", "twitch", "google"] as const)(
    "refuses %s when it reports the email as unverified, before anything is written",
    async (provider) => {
      const email = `unverified+${randomUUID()}@example.com`;
      const result = await signInThrough(provider, email, false);

      expect(result.location.pathname).toBe("/login");
      expect(result.location.searchParams.get("error")).toBe(UNVERIFIED_PROVIDER_EMAIL_CODE);
      expect(result.hasSession).toBe(false);
      expect(await rowsFor(provider, result.accountId, email)).toEqual({
        users: [],
        accounts: [],
      });
      expect(authEmails.filter((mail) => mail.to === email)).toEqual([]);
    },
  );

  it.each(["discord", "twitch", "google"] as const)(
    "creates the account when %s reports the email as verified",
    async (provider) => {
      const email = `verified+${randomUUID()}@example.com`;
      const result = await signInThrough(provider, email, true);

      expect(result.location.searchParams.get("error")).toBeNull();
      expect(result.hasSession).toBe(true);
      const rows = await rowsFor(provider, result.accountId, email);
      expect([rows.users.length, rows.accounts.length]).toEqual([1, 1]);
      expect(rows.users[0].banned).toBe(false);
      expect(authEmails.filter((mail) => mail.to === email)).toEqual([]);
    },
  );

  it.each(["discord", "twitch"] as const)(
    "still creates a %s account that has no email at all",
    async (provider) => {
      const result = await signInThrough(provider, null, false);

      expect(result.location.searchParams.get("error")).toBeNull();
      expect(result.hasSession).toBe(true);
      const rows = await rowsFor(
        provider,
        result.accountId,
        `${result.accountId}@${provider}.invalid`,
      );
      expect([rows.users.length, rows.accounts.length]).toEqual([1, 1]);
    },
  );

  it.each(["discord", "google"] as const)(
    "signs a returning %s person in even when the provider now reports the email as unverified",
    async (provider) => {
      const email = `returning+${randomUUID()}@example.com`;
      const accountId = snowflake();

      const first = await signInThrough(provider, email, true, accountId);
      expect([first.location.searchParams.get("error"), first.hasSession]).toEqual([null, true]);
      const again = await signInThrough(provider, email, false, accountId);
      expect([again.location.searchParams.get("error"), again.hasSession]).toEqual([null, true]);
    },
  );

  it("refuses a first Google sign-up whose email_verified claim is missing", async () => {
    const email = `no-claim+${randomUUID()}@example.com`;
    const result = await signInThrough("google", email, undefined);

    expect(result.location.searchParams.get("error")).toBe(UNVERIFIED_PROVIDER_EMAIL_CODE);
    expect(result.hasSession).toBe(false);
    expect(await rowsFor("google", result.accountId, email)).toEqual({ users: [], accounts: [] });
  });
});

describe("Google sign-in to an existing verified account", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("links only when Google reports the same address as verified", async () => {
    const test = await testHelpers();
    const email = `google-link+${randomUUID()}@example.com`;
    await test.saveUser(test.createUser({ email, emailVerified: true }));
    const accountId = snowflake();

    const refused = await signInThrough("google", email, false, accountId);
    expect(refused.location.searchParams.get("error")).toBe("account_not_linked");
    expect(refused.hasSession).toBe(false);
    expect((await rowsFor("google", accountId, email)).accounts).toEqual([]);

    const accepted = await signInThrough("google", email, true, accountId);
    expect(accepted.location.searchParams.get("error")).toBeNull();
    expect(accepted.hasSession).toBe(true);
    const rows = await rowsFor("google", accountId, email);
    expect([rows.users.length, rows.accounts.length]).toEqual([1, 1]);
  });
});

describe("provider sign-in to an account with two-factor on", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["discord", "twitch", "google"] as const)(
    "gives a session through %s without asking for a code",
    async (provider) => {
      const test = await testHelpers();
      const email = `two-factor+${randomUUID()}@example.com`;
      await test.saveUser(test.createUser({ email, emailVerified: true }));
      await db.update(user).set({ twoFactorEnabled: true }).where(eq(user.email, email));
      const { cookie } = await signInThrough(provider, email, true);
      const session = await providerAuth.api.getSession({ headers: new Headers({ cookie }) });
      expect(session?.user).toMatchObject({ email, twoFactorEnabled: true });
    },
  );
});

/** What a provider hands over besides the identity must not reach the database. */
describe("what is kept from a provider", () => {
  const NO_TOKENS = {
    accessToken: null,
    refreshToken: null,
    idToken: null,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
  };
  const stored = async (accountId: string) => {
    const [row] = await db
      .select({
        id: account.id,
        image: user.image,
        userId: user.id,
        tokens: {
          accessToken: account.accessToken,
          refreshToken: account.refreshToken,
          idToken: account.idToken,
          accessTokenExpiresAt: account.accessTokenExpiresAt,
          refreshTokenExpiresAt: account.refreshTokenExpiresAt,
        },
      })
      .from(account)
      .innerJoin(user, eq(user.id, account.userId))
      .where(eq(account.accountId, accountId));
    return row;
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["discord", "twitch", "google"] as const)(
    "stores neither the picture nor the tokens of a %s account, on sign-up and on return",
    async (provider) => {
      const email = `kept+${randomUUID()}@example.com`;
      const { accountId } = await signInThrough(provider, email, true);
      expect(await stored(accountId)).toMatchObject({ image: null, tokens: NO_TOKENS });

      // A row written before this rule loses its tokens at the next sign-in.
      await db
        .update(account)
        .set({ accessToken: "old", refreshToken: "old", idToken: "old" })
        .where(eq(account.accountId, accountId));
      const again = await signInThrough(provider, email, true, accountId);
      expect(again.hasSession).toBe(true);
      expect(await stored(accountId)).toMatchObject({ image: null, tokens: NO_TOKENS });
    },
  );

  it("links to an existing account, unlinks and signs in again without any token", async () => {
    const test = await testHelpers();
    const email = `relink+${randomUUID()}@example.com`;
    const owner = await test.saveUser(test.createUser({ email, emailVerified: true }));
    // Unlinking refuses to remove the last way in, so the account has a second one.
    await signInThrough("google", email, true);

    const { accountId, cookie } = await signInThrough("discord", email, true);
    const linked = await stored(accountId);
    expect(linked).toMatchObject({ image: null, userId: owner.id, tokens: NO_TOKENS });

    // The app calls neither token endpoint; they must have nothing to hand out.
    const headers = new Headers({ cookie });
    const body = { accountId: linked.id };
    await expect(providerAuth.api.refreshToken({ body, headers })).rejects.toThrow(
      "Refresh token not found",
    );
    expect((await providerAuth.api.getAccessToken({ body, headers })).accessToken).toBe("");

    expect(await providerAuth.api.unlinkAccount({ body, headers })).toEqual({ status: true });
    expect(await stored(accountId)).toBeUndefined();

    const back = await signInThrough("discord", email, true, accountId);
    expect(back.hasSession).toBe(true);
    expect((await stored(accountId))?.userId).toBe(owner.id);
  });
});
