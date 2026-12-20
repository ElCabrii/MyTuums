import { randomUUID } from "node:crypto";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { eq } from "drizzle-orm";
import { account } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { truncateAll } from "./testing/harness.js";
import { auth, closeDb, db, testHelpers } from "./testing/runtime.js";

/**
 * Pins Better Auth's rule, not our `trustedProviders` list (that is
 * `packages/auth/src/social.test.ts`): a provider off the list is linked to an
 * existing verified account on an email match only when it reports its own
 * email as verified. If a Better Auth upgrade changes that, this fails.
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
