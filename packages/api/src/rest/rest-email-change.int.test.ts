import { randomUUID } from "node:crypto";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNativeSession, type OutgoingEmail } from "@my-tuums/auth";
import {
  EMAIL_CHANGE_FRESH_LOGIN_MESSAGE,
  EMAIL_CHANGE_LINK_MESSAGE,
  EMAIL_CHANGE_TAKEN_MESSAGE,
  EMAIL_CHANGE_UNCHANGED_MESSAGE,
} from "@my-tuums/auth/rules";
import { moderationEmail, session, user, verification } from "@my-tuums/db/schema";
import type { ApiServices } from "../context.js";
import {
  createTestUser,
  setUserBan,
  testEmailSender,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createRateLimiter } from "../testing/rate-limiter.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { auth, authEmails, closeDb, db, testHelpers } from "../testing/runtime.js";

/**
 * Changing the email address over the REST app: two links for a confirmed
 * address, one for an account without one (docs/security.md, "Email address
 * change"). The bearer refusal is the Worker's (worker-request-handler.test.ts).
 */

beforeEach(async () => {
  authEmails.length = 0;
  await truncateAll();
});
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const PASSWORD = process.env.VITEST_SIGN_IN_PASSPHRASE ?? "vitest-Sup3rSecret!";
const requested = z.object({ step: z.string(), expiresAt: z.iso.datetime() });
const PATH = "/api/v1/me/email-change";

type Services = Partial<ApiServices>;

const ask = (account: TestUser, email: string, services?: Services) =>
  restRequest(PATH, jsonRequest("POST", { email }), account, services);
const check = (account: TestUser | undefined, token: string) =>
  restRequest(`${PATH}/approval/check`, jsonRequest("POST", { token }), account);
const approve = (account: TestUser | undefined, token: string, services?: Services) =>
  restRequest(`${PATH}/approval`, jsonRequest("POST", { token }), account, services);
const confirm = (account: TestUser | undefined, token: string) =>
  restRequest(`${PATH}/confirmation`, jsonRequest("POST", { token }), account);

/** Every mail so far, oldest first. */
const mails = (): OutgoingEmail[] =>
  vi.mocked(testEmailSender.send).mock.calls.map(([email]) => email);
const lastMail = () => {
  const mail = mails().at(-1);
  if (!mail) throw new Error("no mail was sent");
  return mail;
};

/** The step and token of the link in a mail. */
function linkIn(mail: OutgoingEmail) {
  const url = new URL(/https?:\/\/\S+\/settings\/email\S*/.exec(mail.text)?.[0] ?? "");
  return { step: url.searchParams.get("step"), token: url.searchParams.get("token") ?? "" };
}

const freshAddress = () => `new+${randomUUID()}@example.com`;

async function addressOf(id: string) {
  const [row] = await db
    .select({ email: user.email, emailVerified: user.emailVerified })
    .from(user)
    .where(eq(user.id, id));
  return row;
}

const pendingRows = (id: string) =>
  db
    .select()
    .from(verification)
    .where(eq(verification.identifier, `email-change:${id}`));

async function accountWith(email: string, emailVerified: boolean): Promise<TestUser> {
  const account = await createTestUser();
  await db.update(user).set({ email, emailVerified }).where(eq(user.id, account.id));
  return account;
}

/** Asks and approves, and returns the token of the link sent to the new address. */
async function approvedToken(account: TestUser, email: string): Promise<string> {
  expect((await ask(account, email)).status).toBe(200);
  expect((await approve(account, linkIn(lastMail()).token)).status).toBe(200);
  return linkIn(lastMail()).token;
}

async function expectLinkRefused(response: Response) {
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { code: "BAD_REQUEST", message: EMAIL_CHANGE_LINK_MESSAGE },
  });
}

describe("an account with a confirmed address", () => {
  it("changes it once both addresses agreed, and tells the old one", async () => {
    const account = await createTestUser();
    const other = await (await testHelpers()).login({ userId: account.id });
    expect(other.cookies).not.toHaveLength(0);
    const old = account.session.user.email;
    const target = freshAddress();
    const resetLink = { value: account.id, expiresAt: new Date(Date.now() + 60_000) };
    await db.insert(verification).values([
      { id: randomUUID(), identifier: "reset-password:mine", ...resetLink },
      { id: randomUUID(), identifier: "reset-password:other", ...resetLink, value: "someone" },
    ]);

    // Typed the way people type: the stored form is trimmed and lowercase.
    const asked = await ask(account, `  ${target.toUpperCase()} `);
    expect(asked.status).toBe(200);
    expect(asked.headers.get("cache-control")).toBe("private, no-store");
    expect(requested.parse(await asked.json()).step).toBe("approve_current");
    expect(mails().map(({ to }) => to)).toEqual([old]);
    // The new address is in no mail to the old one, and only a hash is stored.
    expect(JSON.stringify(lastMail()).toLowerCase()).not.toContain(target);
    const approval = linkIn(lastMail());
    expect(approval.step).toBe("approve");
    // The page shows it instead, as often as it is opened.
    for (let opened = 0; opened < 2; opened += 1) {
      const checked = await check(account, approval.token);
      expect(checked.status).toBe(200);
      expect(checked.headers.get("cache-control")).toBe("private, no-store");
      expect(await checked.json()).toEqual({ email: target });
    }
    expect(mails()).toHaveLength(1);
    expect((await pendingRows(account.id))[0]?.value).not.toContain(approval.token);

    const approved = await approve(account, approval.token);
    expect(approved.status).toBe(200);
    expect(await addressOf(account.id)).toEqual({ email: old, emailVerified: true });
    expect(mails().map(({ to }) => to)).toEqual([old, target]);
    expect(JSON.stringify(lastMail())).not.toContain(old);
    const confirmation = linkIn(lastMail());
    expect(confirmation.step).toBeNull();

    const confirmed = await confirm(account, confirmation.token);
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ email: target });
    expect(await addressOf(account.id)).toEqual({ email: target, emailVerified: true });

    expect(mails().map(({ to }) => to)).toEqual([old, target, old]);
    expect(lastMail().subject).toBe("Your MyTuums email address was changed");
    expect(JSON.stringify(lastMail())).not.toContain(target);
    expect(await db.select().from(moderationEmail)).toHaveLength(0);
    // Reset links already in the old inbox died; the other account's did not.
    const left = await db.select({ identifier: verification.identifier }).from(verification);
    expect(left).toEqual([{ identifier: "reset-password:other" }]);
    // Every login stays: a thief's change must not sign the owner out.
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(2);
  });

  it("writes in the account's language", async () => {
    const account = await createTestUser();
    await db.update(user).set({ localePreference: "fr" }).where(eq(user.id, account.id));
    await confirm(account, await approvedToken(account, freshAddress()));
    expect(mails().map(({ subject }) => subject)).toEqual([
      "Approuvez le changement de votre adresse e-mail MyTuums",
      "Confirmez votre nouvelle adresse e-mail",
      "L'adresse e-mail de votre compte MyTuums a changé",
    ]);
  });

  it("refuses the address it already has", async () => {
    const account = await createTestUser();
    const response = await ask(account, account.session.user.email.toUpperCase());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: EMAIL_CHANGE_UNCHANGED_MESSAGE },
    });
    expect(mails()).toEqual([]);
  });
});

describe("an account without a confirmed address", () => {
  it.each(["discord", "twitch"])(
    "replaces a %s placeholder in one step, and can then reset a password and sign in",
    async (provider) => {
      const account = await accountWith(`42@${provider}.invalid`, false);
      const target = freshAddress();

      const asked = await ask(account, target);
      expect(requested.parse(await asked.json()).step).toBe("confirm_new");
      expect((await confirm(account, linkIn(lastMail()).token)).status).toBe(200);
      expect(await addressOf(account.id)).toEqual({ email: target, emailVerified: true });
      // One mail, to the new address: `.invalid` never gets any, not even the notice.
      expect(mails().map(({ to }) => to)).toEqual([target]);
      expect(await db.select().from(moderationEmail)).toHaveLength(0);

      await auth.api.requestPasswordReset({ body: { email: target } });
      const token = /reset-password\/([^?\s]+)/.exec(authEmails.at(-1)?.text ?? "")?.[1];
      await auth.api.resetPassword({ body: { newPassword: PASSWORD, token } });
      const signedIn = await auth.api.signInEmail({ body: { email: target, password: PASSWORD } });
      expect(signedIn).toMatchObject({ user: { id: account.id } });
    },
  );

  it("confirms the address it has, unchanged", async () => {
    const email = freshAddress();
    const account = await accountWith(email, false);
    expect(requested.parse(await (await ask(account, email)).json()).step).toBe("confirm_new");
    expect(lastMail().subject).toBe("Confirm your new email address");
    expect((await confirm(account, linkIn(lastMail()).token)).status).toBe(200);
    expect(await addressOf(account.id)).toEqual({ email, emailVerified: true });
    expect(mails()).toHaveLength(1);
  });

  it("never writes to the unconfirmed address it leaves, which may be a stranger's", async () => {
    const account = await accountWith(freshAddress(), false);
    const target = freshAddress();
    await ask(account, target);
    expect((await confirm(account, linkIn(lastMail()).token)).status).toBe(200);
    expect(mails().map(({ to }) => to)).toEqual([target]);
  });
});

describe("the links", () => {
  it("each work for their own step only", async () => {
    const account = await createTestUser();
    await ask(account, freshAddress());
    const approval = linkIn(lastMail()).token;
    await expectLinkRefused(await confirm(account, approval));
    expect((await approve(account, approval)).status).toBe(200);
    const confirmation = linkIn(lastMail()).token;
    await expectLinkRefused(await approve(account, confirmation));
    await expectLinkRefused(await check(account, confirmation));
    // Neither refusal used the link up.
    expect((await confirm(account, confirmation)).status).toBe(200);
  });

  it("work once, and not after a newer request or an hour", async () => {
    const account = await createTestUser();
    await ask(account, freshAddress());
    const replaced = linkIn(lastMail()).token;
    const target = freshAddress();
    await ask(account, target);
    const approval = linkIn(lastMail()).token;
    await expectLinkRefused(await approve(account, replaced));
    await expectLinkRefused(await check(account, replaced));
    expect((await approve(account, approval)).status).toBe(200);
    await expectLinkRefused(await approve(account, approval));

    const waiting = linkIn(lastMail()).token;
    const later = await approvedToken(account, target);
    await expectLinkRefused(await confirm(account, waiting));
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verification.identifier, `email-change:${account.id}`));
    await expectLinkRefused(await confirm(account, later));
    await ask(account, target);
    const tooLate = linkIn(lastMail()).token;
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(verification.identifier, `email-change:${account.id}`));
    await expectLinkRefused(await check(account, tooLate));
    await expectLinkRefused(await approve(account, tooLate));
    expect((await addressOf(account.id))?.email).toBe(account.session.user.email);
  });

  it("last one hour", async () => {
    const account = await createTestUser();
    const { expiresAt } = requested.parse(await (await ask(account, freshAddress())).json());
    const minutes = (new Date(expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(59);
    expect(minutes).toBeLessThan(61);
  });

  it("do not work again after the address went there and back", async () => {
    const account = await createTestUser();
    const first = account.session.user.email;
    const second = freshAddress();
    const used = await approvedToken(account, second);
    expect((await confirm(account, used)).status).toBe(200);
    expect((await confirm(account, await approvedToken(account, first))).status).toBe(200);
    await expectLinkRefused(await confirm(account, used));
    expect((await addressOf(account.id))?.email).toBe(first);
  });

  it("work for the account that asked, and for nobody signed out", async () => {
    const [account, stranger] = [await createTestUser(), await createTestUser()];
    await ask(account, freshAddress());
    const approval = linkIn(lastMail()).token;
    expect((await approve(undefined, approval)).status).toBe(401);
    await expectLinkRefused(await approve(stranger, approval));
    expect((await check(undefined, approval)).status).toBe(401);
    await expectLinkRefused(await check(stranger, approval));
    await approve(account, approval);
    const confirmation = linkIn(lastMail()).token;
    expect((await confirm(undefined, confirmation)).status).toBe(401);
    await expectLinkRefused(await confirm(stranger, confirmation));
    expect((await addressOf(account.id))?.email).toBe(account.session.user.email);
    expect((await addressOf(stranger.id))?.email).toBe(stranger.session.user.email);
  });

  it("are useless to a thief once the owner reset the password", async () => {
    const thief = await createTestUser();
    const token = await approvedToken(thief, freshAddress());
    await auth.api.requestPasswordReset({ body: { email: thief.session.user.email } });
    const reset = /reset-password\/([^?\s]+)/.exec(authEmails.at(-1)?.text ?? "")?.[1];
    await auth.api.resetPassword({ body: { newPassword: PASSWORD, token: reset } });

    expect(await db.select().from(session).where(eq(session.userId, thief.id))).toHaveLength(0);
    expect((await confirm(thief, token)).status).toBe(401);
    expect((await addressOf(thief.id))?.email).toBe(thief.session.user.email);
  });
});

describe("an address another account has", () => {
  const holders = {
    active: () => createTestUser(),
    banned: async () => {
      const holder = await createTestUser();
      await setUserBan(holder.id, { reason: "x", expiresAt: null });
      return holder;
    },
    unconfirmed: () => accountWith(freshAddress(), false),
    "pending deletion": async () => {
      const holder = await createTestUser();
      await db
        .update(user)
        .set({ deletionRequestedAt: new Date(), deletionScheduledFor: new Date(Date.now() + 1e9) })
        .where(eq(user.id, holder.id));
      return holder;
    },
  };

  it.each(Object.entries(holders))(
    "answers like a free one at every step, and only its inbox learns why (%s)",
    async (_kind, make) => {
      const taken = (await addressOf((await make()).id))?.email ?? "";
      const visible = async (response: Response) => {
        const body = z.record(z.string(), z.string()).parse(await response.json());
        return { status: response.status, body: { ...body, expiresAt: "" } };
      };
      // A confirmed account learns nothing when it asks, nor when it approves.
      const journey = async (email: string) => {
        const account = await createTestUser();
        const answers = [await visible(await ask(account, email))];
        answers.push(await visible(await approve(account, linkIn(lastMail()).token)));
        return answers;
      };
      expect(await journey(taken)).toEqual(await journey(freshAddress()));

      // An account without a confirmed address reaches the same mail at once.
      const direct = async (email: string) =>
        visible(await ask(await accountWith(`${randomUUID()}@discord.invalid`, false), email));
      expect(await direct(taken)).toEqual(await direct(freshAddress()));

      const received = mails().filter(({ to }) => to === taken);
      expect(received).toHaveLength(2);
      for (const mail of received) {
        expect(mail.subject).toBe("This address already has a MyTuums account");
        expect(mail.text + mail.html).not.toMatch(/token=|\/login/);
      }
    },
  );

  it("is refused at the end when somebody took it in between", async () => {
    const account = await createTestUser();
    const target = freshAddress();
    const token = await approvedToken(account, target);
    await accountWith(target, true);
    const response = await confirm(account, token);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { code: "CONFLICT", message: EMAIL_CHANGE_TAKEN_MESSAGE },
    });
    expect((await addressOf(account.id))?.email).toBe(account.session.user.email);
    expect(await db.select().from(moderationEmail)).toHaveLength(0);
  });
});

describe("the mail one new address gets", () => {
  const unconfirmed = (id: number) => accountWith(`${id}@discord.invalid`, false);

  it("stops at three an hour from one account, whose last link and whose other addresses still work", async () => {
    const services = { rateLimiter: createRateLimiter() };
    const [account, owner] = [await unconfirmed(1), await unconfirmed(2)];
    const target = freshAddress();
    for (let sent = 1; sent <= 3; sent += 1) {
      expect((await ask(account, target, services)).status).toBe(200);
      expect(mails()).toHaveLength(sent);
    }
    const { token } = linkIn(lastMail());
    expect((await ask(account, target, services)).status).toBe(429);
    expect(mails()).toHaveLength(3);

    // Somebody else's requests do not use up the owner's.
    expect((await ask(owner, target, services)).status).toBe(200);
    expect(mails()).toHaveLength(4);
    expect((await confirm(owner, linkIn(lastMail()).token)).status).toBe(200);

    // The refusal left the third link alone: it gets as far as finding the address taken.
    expect((await confirm(account, token)).status).toBe(409);
    expect((await ask(account, freshAddress(), services)).status).toBe(200);
  });

  it("counts an approval too, and running out does not use the approval link up", async () => {
    const services = { rateLimiter: createRateLimiter() };
    const account = await createTestUser();
    const target = freshAddress();
    const approvalLink = async () => {
      expect((await ask(account, target)).status).toBe(200);
      return linkIn(lastMail()).token;
    };
    for (let sent = 1; sent <= 3; sent += 1) {
      expect((await approve(account, await approvalLink(), services)).status).toBe(200);
    }
    const approval = await approvalLink();
    expect((await approve(account, approval, services)).status).toBe(429);
    expect((await approve(account, approval)).status).toBe(200);
  });

  it("stops at ten an hour from all accounts together, behind the same answer", async () => {
    const services = { rateLimiter: createRateLimiter() };
    const target = freshAddress();
    const answers = new Set<string>();
    for (let caller = 1; caller <= 11; caller += 1) {
      const response = await ask(await unconfirmed(caller), target, services);
      answers.add(`${response.status} ${requested.parse(await response.json()).step}`);
    }
    expect(answers).toEqual(new Set(["200 confirm_new"]));
    expect(mails()).toHaveLength(10);
  });
});

// The Worker refuses the token as a header and as the cookie; the routes hold without it.
it("refuses a native app's login sent as a cookie on every route", async () => {
  const account = await createTestUser();
  await ask(account, freshAddress());
  const { token } = linkIn(lastMail());
  const native = await createNativeSession(auth, {
    userId: account.id,
    platform: "ios",
    deviceName: null,
    ipAddress: null,
    userAgent: null,
  });
  const app: TestUser = { ...account, sessionCookie: native.token };
  expect((await restRequest("/api/v1/me", {}, app)).status).toBe(200);

  const refused = async (response: Response) => {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
  };
  await refused(await ask(app, freshAddress()));
  await refused(await check(app, token));
  await refused(await approve(app, token));
  expect((await approve(account, token)).status).toBe(200);
  await refused(await confirm(app, linkIn(lastMail()).token));
  expect((await confirm(account, linkIn(lastMail()).token)).status).toBe(200);
});

describe("two at once", () => {
  const statuses = async (responses: Promise<Response>[]) =>
    (await Promise.all(responses)).map(({ status }) => status).sort();

  it("approve and confirm one time, with one mail each", async () => {
    const account = await createTestUser();
    const old = account.session.user.email;
    const target = freshAddress();
    await ask(account, target);
    const approval = linkIn(lastMail()).token;
    expect(await statuses([approve(account, approval), approve(account, approval)])).toEqual([
      200, 400,
    ]);
    expect(mails().filter(({ to }) => to === target)).toHaveLength(1);

    const confirmation = linkIn(lastMail()).token;
    expect(
      await statuses([confirm(account, confirmation), confirm(account, confirmation)]),
    ).toEqual([200, 400]);
    expect(mails().filter(({ to }) => to === old)).toHaveLength(2);
  });
});

describe("asking", () => {
  it("needs a sign-in from the last ten minutes, and does nothing without one", async () => {
    const account = await createTestUser();
    await db
      .update(session)
      .set({ createdAt: new Date(Date.now() - 11 * 60_000) })
      .where(eq(session.userId, account.id));
    const response = await ask(account, freshAddress());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: { code: "FORBIDDEN", message: EMAIL_CHANGE_FRESH_LOGIN_MESSAGE },
    });
    expect(await pendingRows(account.id)).toEqual([]);
    expect(mails()).toEqual([]);
  });

  it("does not need a recent sign-in to open the links", async () => {
    const account = await createTestUser();
    await ask(account, freshAddress());
    await db
      .update(session)
      .set({ createdAt: new Date(Date.now() - 50 * 60_000) })
      .where(eq(session.userId, account.id));
    expect((await approve(account, linkIn(lastMail()).token)).status).toBe(200);
    expect((await confirm(account, linkIn(lastMail()).token)).status).toBe(200);
  });

  it.each([
    "",
    "nobody",
    "a b@example.com",
    "7@discord.invalid",
    "7@Twitch.Invalid",
    `${"x".repeat(250)}@example.com`,
    "nul\u0000@example.com",
  ])("refuses %j before anything is stored", async (email) => {
    const account = await createTestUser();
    expect((await ask(account, email)).status).toBe(400);
    expect(await pendingRows(account.id)).toEqual([]);
    expect(mails()).toEqual([]);
  });

  it("answers the same when the mail fails, and logs neither address nor link", async () => {
    const account = await createTestUser();
    const diagnostics = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(testEmailSender.send).mockRejectedValueOnce(new Error("refused someone@example.com"));
    expect((await ask(account, freshAddress())).status).toBe(200);
    expect(JSON.stringify(diagnostics.mock.calls)).toMatch(
      /^\[\[\{"event":"email_change_email_failed","requestId":"[^"]+"\}\]\]$/,
    );
    diagnostics.mockRestore();
  });

  it("does not wait for the mail when the Worker can finish it later", async () => {
    const account = await createTestUser();
    const background: Promise<unknown>[] = [];
    let release = () => {};
    vi.mocked(testEmailSender.send).mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const response = await ask(account, freshAddress(), {
      runInBackground: (promise) => background.push(promise),
    });
    expect(response.status).toBe(200);
    expect(background).toHaveLength(1);
    release();
    await Promise.all(background);
  });
});

it("keeps at most one pending change per account", async () => {
  const account = await createTestUser();
  await approvedToken(account, freshAddress());
  await ask(account, freshAddress());
  const rows = await db
    .select({ value: verification.value })
    .from(verification)
    .where(like(verification.identifier, "email-change:%"));
  expect(rows).toHaveLength(1);
  expect(rows[0]?.value).toMatch(/^approve\./);
});
