import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DELETION_CANCELLED_COOKIE } from "@my-tuums/auth/rules";
import { moderationEmail, user } from "@my-tuums/db/schema";
import { requestAccountDeletion } from "./account-deletion.js";
import {
  createPasswordTestUser,
  sessionHeaders,
  testEmailSender,
  truncateAll,
} from "./testing/harness.js";
import { auth, closeDb, db } from "./testing/runtime.js";

/**
 * Signing in during the grace period cancels the deletion, through the
 * production Better Auth instance (the one whose after-hook does it). A
 * password alone must not cancel it for an account that owes a second factor.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function pending(id: string) {
  const [row] = await db
    .select({ requestedAt: user.deletionRequestedAt })
    .from(user)
    .where(eq(user.id, id));
  return row?.requestedAt ?? null;
}

const cancelledCookie = (headers: Headers) =>
  headers.getSetCookie().find((cookie) => cookie.startsWith(`${DELETION_CANCELLED_COOKIE}=`));

async function requested() {
  const account = await createPasswordTestUser();
  await requestAccountDeletion(db, { userId: account.id, fallbackLocale: "en" });
  // The request signed the account out of its only login.
  expect(await auth.api.getSession({ headers: sessionHeaders(account) })).toBeNull();
  expect(await pending(account.id)).not.toBeNull();
  return account;
}

describe("signing in during the grace period", () => {
  it("cancels the deletion, withdraws its email and says so once", async () => {
    const account = await requested();

    const signedIn = await auth.api.signInEmail({
      body: { email: account.email, password: account.password },
      returnHeaders: true,
    });

    expect(await pending(account.id)).toBeNull();
    expect(await db.select().from(moderationEmail)).toHaveLength(0);
    // The app learns it from this one short-lived cookie, which holds no data.
    expect(cancelledCookie(signedIn.headers)).toMatch(
      new RegExp(`${DELETION_CANCELLED_COOKIE}=1;`),
    );
    expect(testEmailSender.send).not.toHaveBeenCalled();
  });

  it("says nothing on an ordinary sign-in", async () => {
    const account = await createPasswordTestUser();
    const signedIn = await auth.api.signInEmail({
      body: { email: account.email, password: account.password },
      returnHeaders: true,
    });
    expect(cancelledCookie(signedIn.headers)).toBeUndefined();
  });

  it("is not cancelled by a password alone when a second factor is owed", async () => {
    const account = await createPasswordTestUser();
    const enabled = await auth.api.enableTwoFactor({
      body: { password: account.password },
      headers: sessionHeaders(account),
    });
    if (enabled.method !== "totp") throw new Error("expected TOTP enrolment");
    const secret = new TextDecoder().decode(
      base32.decode(new URL(enabled.totpURI).searchParams.get("secret") ?? ""),
    );
    const code = () => createOTP(secret, { digits: 6, period: 30 }).totp();
    await auth.api.verifyTOTP({ body: { code: await code() }, headers: sessionHeaders(account) });
    await requestAccountDeletion(db, { userId: account.id, fallbackLocale: "en" });

    const challenge = await auth.api.signInEmail({
      body: { email: account.email, password: account.password },
      returnHeaders: true,
    });
    expect("twoFactorRedirect" in challenge.response && challenge.response.twoFactorRedirect).toBe(
      true,
    );
    // Password only: still deactivated, no notice.
    expect(await pending(account.id)).not.toBeNull();
    expect(cancelledCookie(challenge.headers)).toBeUndefined();

    const cookie = challenge.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const verified = await auth.api.verifyTOTP({
      body: { code: await code() },
      headers: new Headers({ cookie }),
      returnHeaders: true,
    });
    expect(await pending(account.id)).toBeNull();
    expect(cancelledCookie(verified.headers)).toBeDefined();
  });
});
