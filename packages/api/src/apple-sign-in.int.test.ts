import { closeDb, db } from "./testing/runtime.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { account } from "@my-tuums/db/schema";
import { createAuth } from "@my-tuums/auth";
import { appleClientSecret } from "@my-tuums/auth/apple";
import { deleteAccountNow } from "@my-tuums/auth/app-sessions";
import { createTestUser, truncateAll } from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A throwaway P-256 key in the PKCS #8 PEM form of Apple's `.p8` downloads. */
async function p8Key() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
}

// Production cookie settings: an https origin, so cookies are `__Secure-` prefixed.
const origin = "https://apple-test.mytuums.example";
const revocations: string[] = [];

async function appleAuth() {
  const credentials = {
    clientId: "com.mytuums.web",
    teamId: "ABCDE12345",
    keyId: "KEY1234567",
    privateKey: await p8Key(),
    appBundleIdentifier: "com.mytuums.ios",
  };
  return createAuth({
    db,
    origin,
    secret: "vitest-integration-secret-at-least-32-chars",
    sendEmail: () => Promise.resolve(),
    rateLimitEnabled: false,
    providers: {
      apple: { ...credentials, clientSecret: await appleClientSecret(credentials) },
    },
    appleTransport: async (url, init) => {
      revocations.push(await new Request(url, init).text());
      return new Response(null, { status: 200 });
    },
  });
}

it("sends people to Apple with the Services ID and the form_post response mode", async () => {
  const auth = await appleAuth();
  const started = await auth.api.signInSocial({
    body: { provider: "apple", callbackURL: "/" },
  });

  const url = new URL(started.url ?? "");
  expect(url.origin).toBe("https://appleid.apple.com");
  expect(url.searchParams.get("client_id")).toBe("com.mytuums.web");
  expect(url.searchParams.get("response_mode")).toBe("form_post");
  expect(url.searchParams.get("redirect_uri")).toBe(`${origin}/api/auth/callback/apple`);
});

it("turns Apple's cross-site form POST into a same-site GET, where the Lax state cookie is sent", async () => {
  const auth = await appleAuth();
  const response = await auth.handler(
    new Request(`${origin}/api/auth/callback/apple`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://appleid.apple.com",
      },
      body: new URLSearchParams({ code: "apple-code", state: "opaque-state" }),
    }),
  );

  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("location") ?? "");
  expect(`${location.origin}${location.pathname}`).toBe(`${origin}/api/auth/callback/apple`);
  expect(location.searchParams.get("code")).toBe("apple-code");
  expect(location.searchParams.get("state")).toBe("opaque-state");
});

it("revokes a linked Apple account's token when the account is deleted", async () => {
  const auth = await appleAuth();
  const person = await createTestUser();
  await db.insert(account).values({
    id: crypto.randomUUID(),
    accountId: "apple-subject",
    providerId: "apple",
    userId: person.id,
    refreshToken: "apple-refresh-token",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  revocations.length = 0;

  await deleteAccountNow(auth, person.id);

  expect(revocations).toHaveLength(1);
  expect(new URLSearchParams(revocations[0]).get("token")).toBe("apple-refresh-token");
  expect(await db.select().from(account).where(eq(account.userId, person.id))).toHaveLength(0);
});
