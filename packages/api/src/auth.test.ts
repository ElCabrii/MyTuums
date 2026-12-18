import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, getTableName, sql } from "drizzle-orm";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createPgDatabase } from "@my-tuums/db";
import {
  account,
  passkey,
  session,
  twoFactor,
  user,
  game,
  gameFavorite,
} from "@my-tuums/db/schema";
import { createAuth } from "@my-tuums/auth";
import type { AuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import type { OutgoingEmail } from "@my-tuums/auth";

/**
 * Part 1 of plan 002: the real auth configuration over the Drizzle `pg`
 * adapter and the new tables. This is the production instance
 * (`createAuth` → `configureAuth`), not the test fixture instance, so every
 * rule and plugin the app ships with is exercised.
 */

let pg: PgTestDatabase;
let auth: ReturnType<typeof createAuth>;
let db: ReturnType<typeof createPgDatabase>;
const emails: OutgoingEmail[] = [];

const rateLimitStorage: AuthRateLimitStorage = {
  consume() {
    return Promise.resolve({ allowed: true, retryAfter: null });
  },
  get() {
    return Promise.resolve(null);
  },
  set() {
    return Promise.resolve();
  },
};

const webOrigin = "http://localhost:3001";
const secret = "vitest-postgres-secret-at-least-32-chars";
const password = "postgres-Sup3rSecret!";

function cookieHeader(headers: Headers): string {
  return (headers.get("set-cookie") ?? "")
    .split(/,(?=\s*[\w.]+=)/)
    .map((part) => part.trim().split(";")[0])
    .join("; ");
}

/** The otpauth URL carries the base32 form; Better Auth's generator wants the raw secret. */
function decodeBase32(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let buffer = 0;
  const bytes: number[] = [];
  for (const character of value.replace(/=+$/, "").toUpperCase()) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error("invalid base32 secret");
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function verificationToken(email: OutgoingEmail | undefined): string {
  const match = /[?&]token=([^&\s"'<]+)/.exec(`${email?.text ?? ""} ${email?.html ?? ""}`);
  if (!match) throw new Error("verification email carried no token");
  return decodeURIComponent(match[1]);
}

async function signUp(username: string, email = `pg+${randomUUID()}@example.com`) {
  return auth.api.signUpEmail({
    body: {
      email,
      password,
      name: "Postgres User",
      username,
      dateOfBirth: new Date("1995-01-01"),
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  });
}

async function verify(email: OutgoingEmail) {
  await auth.api.verifyEmail({ query: { token: verificationToken(email) } });
}

async function signIn(email: string, pass = password) {
  return auth.api.signInEmail({ body: { email, password: pass }, returnHeaders: true });
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
  auth = createAuth({
    db,
    origin: webOrigin,
    secret,
    sendEmail: (email) => {
      emails.push(email);
      return Promise.resolve();
    },
    rateLimitStorage,
    rateLimitEnabled: false,
  });
});

afterAll(async () => {
  await pg.drop();
});

describe("email and password", () => {
  it("signs up without a session, verifies the email, signs in, reads the session and signs out", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("crete", email);
    expect(await db.select().from(user).where(eq(user.email, email))).toHaveLength(1);

    const verification = emails.find((mail) => mail.to === email);
    expect(verification).toBeDefined();
    await verify(verification!);

    const before = await db
      .select()
      .from(user)
      .where(eq(user.email, email))
      .then((rows) => rows[0]);
    expect(before.emailVerified).toBe(true);

    const signedIn = await signIn(email);
    expect(signedIn.response.user.email).toBe(email);
    const cookies = cookieHeader(signedIn.headers);
    expect(cookies).toContain("better-auth.session_token=");

    const resolved = await auth.api.getSession({ headers: new Headers({ cookie: cookies }) });
    expect(resolved?.user.email).toBe(email);

    await auth.api.signOut({ headers: new Headers({ cookie: cookies }) });
    const after = await auth.api.getSession({ headers: new Headers({ cookie: cookies }) });
    expect(after).toBeNull();

    // The real instance's create hook stamped a join badge through the pg writer.
    const badges = await pg.pool.query<{ badge: string }>(
      "select badge from user_badge where user_id = $1",
      [before.id],
    );
    expect(badges.rows.map((row) => row.badge)).toContain("super_early_access");
  });

  it("changes the password and refuses the old one afterwards", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("changer", email);
    await verify(emails.find((mail) => mail.to === email)!);
    const signedIn = await signIn(email);
    const headers = new Headers({ cookie: cookieHeader(signedIn.headers) });

    await auth.api.changePassword({
      body: { currentPassword: password, newPassword: "postgres-NewSecret!" },
      headers,
    });

    await expect(signIn(email)).rejects.toBeTruthy();
    const newer = await signIn(email, "postgres-NewSecret!");
    expect(newer.response.user.email).toBe(email);
  });

  it("lowercases the handle and refuses a handle that breaks the shared rules", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("MixedCase", email);

    const row = await db
      .select({ username: user.username, displayUsername: user.displayUsername })
      .from(user)
      .where(eq(user.email, email))
      .then((rows) => rows[0]);
    expect(row).toEqual({ username: "mixedcase", displayUsername: "mixedcase" });

    await expect(signUp("has space")).rejects.toBeTruthy();
    await expect(signUp("x")).rejects.toBeTruthy();
  });

  it("refuses a banned account at sign-in", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("bannedone", email);
    await verify(emails.find((mail) => mail.to === email)!);
    await expect(signIn(email)).resolves.toBeTruthy();

    await db
      .update(user)
      .set({ banned: true, banReason: "postgres test" })
      .where(eq(user.email, email));

    await expect(signIn(email)).rejects.toMatchObject({ body: { code: "BANNED_USER" } });
  });

  it("keeps session expiry to the millisecond", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("expiring", email);
    await verify(emails.find((mail) => mail.to === email)!);
    const signedIn = await signIn(email);
    const headers = new Headers({ cookie: cookieHeader(signedIn.headers) });

    const expiresAt = new Date("2031-02-03T04:05:06.789Z");
    await db
      .update(session)
      .set({ expiresAt })
      .where(eq(session.userId, signedIn.response.user.id));

    const resolved = await auth.api.getSession({ headers });
    expect(resolved?.session.expiresAt.getTime()).toBe(expiresAt.getTime());
  });
});

describe("two-factor and passkeys", () => {
  it("enables TOTP and verifies a real code", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("twofactor", email);
    await verify(emails.find((mail) => mail.to === email)!);
    const signedIn = await signIn(email);
    const headers = new Headers({ cookie: cookieHeader(signedIn.headers) });

    const enabled = await auth.api.enableTwoFactor({ body: { password }, headers });
    if (enabled.method !== "totp") throw new Error("Expected TOTP enrolment");
    const secretParam = /[?&]secret=([^&]+)/.exec(enabled.totpURI)?.[1];
    expect(secretParam).toBeTruthy();

    const { code } = await auth.api.generateTOTP({ body: { secret: decodeBase32(secretParam!) } });
    await auth.api.verifyTOTP({ body: { code }, headers });

    const row = await db
      .select({ secret: twoFactor.secret, verified: twoFactor.verified })
      .from(twoFactor)
      .where(eq(twoFactor.userId, signedIn.response.user.id))
      .then((rows) => rows[0]);
    expect(row.verified).toBe(true);
    expect(row.secret).not.toBe(secretParam);
  });

  it("stores and reads a passkey row through the new table", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("passkeyuser", email);
    const id = await db
      .select({ id: user.id })
      .from(user)
      .where(eq(user.email, email))
      .then((rows) => rows[0].id);

    await db.insert(passkey).values({
      id: randomUUID(),
      userId: id,
      publicKey: "pk",
      credentialID: "credential-1",
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    });

    const rows = await db.select().from(passkey).where(eq(passkey.userId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].credentialID).toBe("credential-1");
  });
});

describe("social accounts and deletion", () => {
  it("links a social account and refuses the same provider+account pair twice", async () => {
    const first = `pg+${randomUUID()}@example.com`;
    const second = `pg+${randomUUID()}@example.com`;
    await signUp("socialone", first);
    await signUp("socialtwo", second);
    const [a, b] = await db
      .select({ id: user.id, email: user.email })
      .from(user)
      .where(sql`${user.email} in (${first}, ${second})`);

    await db.insert(account).values({
      id: randomUUID(),
      accountId: "provider-account-1",
      providerId: "google",
      userId: a.id,
    });

    await verify(emails.find((mail) => mail.to === first)!);
    const signedIn = await signIn(first);
    const headers = new Headers({ cookie: cookieHeader(signedIn.headers) });
    const accounts = await auth.api.listUserAccounts({ headers });
    expect(accounts.map((entry) => entry.providerId)).toContain("google");

    await expect(
      db.insert(account).values({
        id: randomUUID(),
        accountId: "provider-account-1",
        providerId: "google",
        userId: b.id,
      }),
    ).rejects.toMatchObject({ cause: { code: "23505" } });
  });

  it("deletes an account and its rows, moving the favourite count back", async () => {
    const email = `pg+${randomUUID()}@example.com`;
    await signUp("deleteme", email);
    await verify(emails.find((mail) => mail.to === email)!);
    const signedIn = await signIn(email);
    const id = signedIn.response.user.id;

    await pg.pool.query(
      "insert into game (igdb_id, slug, hashtag_key, name) values (99, $1, $2, $3)",
      ["delete-me-game", "deletemegame", "Delete Me"],
    );
    await db.insert(gameFavorite).values({ gameId: 99, userId: id });
    await pg.pool.query(
      "insert into passkey (id, user_id, public_key, credential_id, counter, device_type, backed_up) values ($1, $2, 'pk', 'c', 0, 'singleDevice', false)",
      [randomUUID(), id],
    );

    await db.delete(user).where(eq(user.id, id));

    for (const table of [session, account, passkey, twoFactor, gameFavorite]) {
      const remaining = await db.select().from(table).where(eq(table.userId, id));
      expect(remaining, getTableName(table)).toHaveLength(0);
    }
    const gameRow = await db
      .select({ favoriteCount: game.favoriteCount })
      .from(game)
      .where(eq(game.igdbId, 99))
      .then((rows) => rows[0]);
    expect(gameRow.favoriteCount).toBe(0);
  });
});
