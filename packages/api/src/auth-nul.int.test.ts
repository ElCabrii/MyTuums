import { randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { LEGAL_VERSION, NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { account, passkey, session, twoFactor, user, verification } from "@my-tuums/db/schema";
import { truncateAll } from "./testing/harness.js";
import { auth, closeDb, db, testHelpers } from "./testing/runtime.js";

/**
 * Postgres cannot store U+0000 in a text column and cannot even bind it as a
 * parameter, so one in a Better Auth body used to answer 500 (Postgres) or be
 * stored (D1). The shared `hooks.before` in `configureAuth` refuses it for
 * both stores before any endpoint handler — and therefore any database write —
 * runs. These run twice: D1 through `src/testing/runtime.ts`, Postgres through
 * `src/pg/testing/runtime.ts`.
 */

const NUL = "\u0000";
const PASSWORD = "vitest-Sup3rSecret!";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** Every auth table this suite could possibly write, counted in one round trip each. */
async function rowCounts(): Promise<number[]> {
  const tables = [user, account, session, verification, twoFactor, passkey];
  const counts: number[] = [];
  for (const table of tables) {
    const [row] = await db.select({ n: count() }).from(table);
    counts.push(row?.n ?? 0);
  }
  return counts;
}

type BodyValue =
  | string
  | number
  | boolean
  | null
  | Date
  | readonly BodyValue[]
  | { readonly [key: string]: BodyValue };
type AuthBody = { readonly [key: string]: BodyValue };

function request(
  path: string,
  body: AuthBody | undefined,
  ip: string,
  method = "POST",
): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: { "content-type": "application/json", "x-mytuums-client-ip": ip },
  };
  if (method !== "GET") init.body = JSON.stringify(body);
  return auth.handler(new Request(`http://localhost:3001/api/auth${path}`, init));
}

const uuid = () => randomUUID().replace(/-/g, "").slice(0, 8);

/**
 * Every Better Auth endpoint that can carry user-written text. Each entry puts
 * the NUL in a field the endpoint would write (or, for the two lookups, bind):
 * email, name, handle, bio, preferences, image URLs, passwords, OTP codes,
 * passkey names and a verification token.
 */
const NUL_BODIES: readonly [string, AuthBody][] = [
  [
    "/sign-up/email",
    {
      email: `nul+${uuid()}@example.com`,
      password: PASSWORD,
      name: `Bad${NUL}Name`,
      username: `nul${uuid()}`,
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  ],
  [
    "/sign-up/email",
    {
      email: `nul${NUL}+${uuid()}@example.com`,
      password: PASSWORD,
      name: "Clean Name",
      username: `nul${uuid()}`,
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  ],
  [
    "/sign-up/email",
    {
      email: `nul+${uuid()}@example.com`,
      password: PASSWORD,
      name: "Clean Name",
      username: `nul${NUL}${uuid()}`,
      legalAcceptedAt: new Date(),
      legalVersion: LEGAL_VERSION,
    },
  ],
  ["/sign-in/email", { email: `nul${NUL}@example.com`, password: PASSWORD }],
  ["/sign-in/username", { username: `nul${NUL}`, password: PASSWORD }],
  ["/update-user", { name: `Bad${NUL}` }],
  ["/update-user", { username: `bad${NUL}` }],
  ["/update-user", { bio: `Bad${NUL}` }],
  ["/update-user", { displayUsername: `bad${NUL}` }],
  ["/update-user", { themePreference: `dark${NUL}` }],
  ["/update-user", { localePreference: `fr${NUL}` }],
  ["/update-user", { image: `https://cdn.example.test/a${NUL}.png` }],
  ["/update-user", { bannerImage: `https://cdn.example.test/a${NUL}.png` }],
  ["/change-email", { newEmail: `bad${NUL}@example.com` }],
  ["/request-password-reset", { email: `bad${NUL}@example.com` }],
  ["/send-verification-email", { email: `bad${NUL}@example.com` }],
  ["/change-password", { currentPassword: `x${NUL}`, newPassword: PASSWORD }],
  ["/reset-password", { newPassword: `x${NUL}`, token: "not-a-token" }],
  ["/delete-user", { password: `x${NUL}` }],
  ["/two-factor/enable", { password: `x${NUL}` }],
  ["/two-factor/disable", { password: `x${NUL}` }],
  ["/two-factor/generate-backup-codes", { password: `x${NUL}` }],
  ["/two-factor/get-totp-uri", { password: `x${NUL}` }],
  ["/two-factor/verify-totp", { code: `1234${NUL}56` }],
  ["/two-factor/verify-otp", { code: `1234${NUL}56` }],
  ["/two-factor/verify-backup-code", { code: `x${NUL}` }],
  ["/passkey/update-passkey", { id: `x${NUL}`, name: `x${NUL}` }],
  ["/passkey/verify-registration", { response: {}, name: `x${NUL}` }],
  // A lookup rather than a write, but the handle still reaches a query.
  ["/is-username-available", { username: `x${NUL}` }],
];

/** The same bodies with the NUL removed: the guard must let every one through. */
function withoutNul(value: AuthBody): AuthBody {
  // SAFETY: `value` is a JSON request body by construction, and removing the
  // JSON escape for U+0000 leaves the same object shape.
  return JSON.parse(JSON.stringify(value).replaceAll("\\u0000", "")) as AuthBody;
}

const errorMessage = z.object({ message: z.string().optional() });

describe("the NUL character in Better Auth writes", () => {
  it("answers 400 with the shared message and writes no row on every text-carrying endpoint", async () => {
    for (const [index, [path, body]] of NUL_BODIES.entries()) {
      const before = await rowCounts();
      const response = await request(path, body, `198.51.100.${index + 10}`);
      expect(response.status, `${path} must refuse a NUL`).toBe(400);
      const json = errorMessage.parse(await response.json());
      expect(json.message, `${path} must carry the shared sentence`).toBe(NULL_CHARACTER_MESSAGE);
      expect(await rowCounts(), `${path} must write nothing`).toEqual(before);
    }
  }, 60_000);

  it("answers 400 for a NUL in a GET query", async () => {
    const before = await rowCounts();
    const response = await request("/verify-email?token=x%00y", undefined, "198.51.100.200", "GET");
    expect(response.status).toBe(400);
    const json = errorMessage.parse(await response.json());
    expect(json.message).toBe(NULL_CHARACTER_MESSAGE);
    expect(await rowCounts()).toEqual(before);
  });

  it("lets the same requests through when the NUL is removed", async () => {
    for (const [index, [path, body]] of NUL_BODIES.entries()) {
      const response = await request(path, withoutNul(body), `198.51.100.${index + 100}`);
      const json = errorMessage.parse(await response.json().catch(() => ({})));
      expect(json.message, `${path} must not carry the NUL sentence`).not.toBe(
        NULL_CHARACTER_MESSAGE,
      );
    }
  }, 60_000);

  it("still creates, updates and signs in when the values are clean", async () => {
    const handlers = await testHelpers();
    const created = handlers.createUser({
      email: `clean+${uuid()}@example.test`,
      name: "Clean Person",
      username: `clean${uuid()}`,
      emailVerified: true,
    });
    await handlers.saveUser(created);
    const headers = await handlers.getAuthHeaders({ userId: created.id });

    await expect(
      auth.api.updateUser({ body: { name: "Renamed", bio: "A clean bio" }, headers }),
    ).resolves.toBeDefined();
    const [row] = await db
      .select({ name: user.name, bio: user.bio })
      .from(user)
      .where(eq(user.id, created.id));
    expect(row).toEqual({ name: "Renamed", bio: "A clean bio" });

    const session = await auth.api.getSession({ headers });
    expect(session?.user.id).toBe(created.id);
  });
});
