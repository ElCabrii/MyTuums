import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createNativeSession } from "@my-tuums/auth";
import {
  ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE,
  ACCOUNT_DELETION_STAFF_MESSAGE,
} from "@my-tuums/auth/rules";
import { moderationEmail, nativeAuthorizationCode, session, user } from "@my-tuums/db/schema";
import { cancelAccountDeletionPg } from "@my-tuums/db/account-deletion";
import { api } from "../testing/api.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserRole,
  testEmailSender,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { jsonRequest, restRequest } from "../testing/rest.js";
import { auth, closeDb, db, testHelpers } from "../testing/runtime.js";

/**
 * Account deletion over the REST app and the real Better Auth instance: the
 * request's gates, what it revokes, who can still see the account, and the
 * restore. The purge and the emails' timing live in
 * account-deletion.int.test.ts; the sign-in cancel in
 * account-deletion.auth.int.test.ts.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const confirm = jsonRequest("POST", { confirm: true });
const items = z.object({ items: z.array(z.object({ id: z.string() }).loose()) });
const anyItems = z.object({ items: z.array(z.object({}).loose()) });
const typeaheadBody = z.object({ users: z.array(z.object({ id: z.string() })) });
const scheduled = z.object({ requestedAt: z.string(), scheduledFor: z.string() });
const DAY = 24 * 60 * 60 * 1000;

async function ageLogin(account: TestUser, minutes: number) {
  await db
    .update(session)
    .set({ createdAt: new Date(Date.now() - minutes * 60_000) })
    .where(eq(session.userId, account.id));
}

/** A new login for the same account, the way signing in again mints one. */
async function signInAgain(account: TestUser): Promise<TestUser> {
  const { cookies } = await (await testHelpers()).login({ userId: account.id });
  const sessionCookie = cookies.find(
    (cookie) => cookie.name === "better-auth.session_token",
  )?.value;
  if (!sessionCookie) throw new Error("the sign-in minted no session cookie");
  return freshSessionFor({ ...account, sessionCookie });
}

async function pendingRow(id: string) {
  const [row] = await db
    .select({
      requestedAt: user.deletionRequestedAt,
      scheduledFor: user.deletionScheduledFor,
    })
    .from(user)
    .where(eq(user.id, id));
  return row;
}

/** Who is the account to everyone else: every surface that must now treat it as absent. */
async function seenBy(viewer: TestUser, target: { id: string; username: string }) {
  const read = (path: string) => restRequest(path, {}, viewer);
  const [profile, posts, search, typeahead] = await Promise.all([
    read(`/api/v1/users/${target.username}`),
    read(`/api/v1/users/${target.id}/posts`),
    read(`/api/v1/search/users?q=${target.username}`),
    read(`/api/v1/search/typeahead?q=${target.username}`),
  ]);
  return {
    profile: profile.status,
    posts: posts.status === 200 ? items.parse(await posts.json()).items.length : posts.status,
    inSearch: items.parse(await search.json()).items.some((item) => item.id === target.id),
    // The "@" completion in the composer reads this.
    inMentions: typeaheadBody
      .parse(await typeahead.json())
      .users.some((item) => item.id === target.id),
  };
}

describe("requesting deletion", () => {
  it("needs a recent sign-in and an explicit confirmation, and changes nothing otherwise", async () => {
    const account = await createTestUser();

    await ageLogin(account, 11);
    const stale = await restRequest("/api/v1/me/deletion", confirm, await freshSessionFor(account));
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({
      error: { code: "FORBIDDEN", message: ACCOUNT_DELETION_FRESH_LOGIN_MESSAGE },
    });

    await ageLogin(account, 1);
    const refused: Record<string, string | boolean>[] = [
      {},
      { confirm: false },
      { confirm: "yes" },
    ];
    for (const body of refused) {
      const response = await restRequest(
        "/api/v1/me/deletion",
        jsonRequest("POST", body),
        await freshSessionFor(account),
      );
      expect(response.status).toBe(400);
    }

    expect(await pendingRow(account.id)).toEqual({ requestedAt: null, scheduledFor: null });
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(1);
    expect(testEmailSender.send).not.toHaveBeenCalled();
  });

  it.each(["moderator", "staff", "admin"] as const)(
    "refuses a %s until the role is handed back, even with a fresh login",
    async (role) => {
      const account = await createTestUser();
      await setUserRole(account.id, role);
      const staff = await freshSessionFor(account);
      const refused = await restRequest("/api/v1/me/deletion", confirm, staff);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: { code: "FORBIDDEN", message: ACCOUNT_DELETION_STAFF_MESSAGE },
      });
      expect(await pendingRow(account.id)).toEqual({ requestedAt: null, scheduledFor: null });
      expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(1);

      await setUserRole(account.id, "user");
      expect(
        (await restRequest("/api/v1/me/deletion", confirm, await freshSessionFor(account))).status,
      ).toBe(200);
    },
  );

  it("works without finished onboarding, and needs a session", async () => {
    const account = await createTestUser();
    await db.update(user).set({ username: null, dateOfBirth: null }).where(eq(user.id, account.id));
    const response = await restRequest(
      "/api/v1/me/deletion",
      confirm,
      await freshSessionFor(account),
    );
    expect(response.status).toBe(200);
    expect((await restRequest("/api/v1/me/deletion", confirm)).status).toBe(401);
  });

  it("deactivates the account for thirty days, signs it out everywhere and emails once", async () => {
    const account = await createTestUser();
    const native = await createNativeSession(auth, {
      userId: account.id,
      platform: "ios",
      deviceName: "Gab's iPhone",
      ipAddress: null,
      userAgent: null,
    });
    await db.insert(nativeAuthorizationCode).values({
      codeHash: "unredeemed",
      userId: account.id,
      codeChallenge: "c".repeat(43),
      redirectUri: "mytuums://auth/callback",
      platform: "ios",
      expiresAt: new Date(Date.now() + 60_000),
    });

    // The app's bearer token is a session like any other, so the app can ask.
    const response = await restRequest("/api/v1/me/deletion", {
      ...confirm,
      headers: { "content-type": "application/json", authorization: `Bearer ${native.token}` },
    });
    expect(response.status).toBe(200);
    const body = scheduled.parse(await response.json());
    expect(new Date(body.scheduledFor).getTime() - new Date(body.requestedAt).getTime()).toBe(
      30 * DAY,
    );
    expect(await pendingRow(account.id)).toEqual({
      requestedAt: new Date(body.requestedAt),
      scheduledFor: new Date(body.scheduledFor),
    });

    // Both the browser login and the app's end at the next check.
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(0);
    expect((await restRequest("/api/v1/me", {}, account)).status).toBe(401);
    expect(
      (await restRequest("/api/v1/me", { headers: { authorization: `Bearer ${native.token}` } }))
        .status,
    ).toBe(401);
    expect(await db.select().from(nativeAuthorizationCode)).toHaveLength(0);

    expect(testEmailSender.send).toHaveBeenCalledTimes(1);
    const [email] = vi.mocked(testEmailSender.send).mock.calls[0] ?? [];
    expect(email?.to).toBe(account.session.user.email);
    expect(email?.text).toContain("permanently deleted");
    expect(email?.text).toContain("sign in");
    // A plain sign-in page: nothing in the mail can be replayed by someone who reads it.
    expect(email?.text).not.toMatch(/token=|appeal/i);
    expect(await db.select().from(moderationEmail)).toHaveLength(0);
  });

  it("does not move the date or send a second email when repeated", async () => {
    const account = await createTestUser();
    const first = await restRequest("/api/v1/me/deletion", confirm, account);
    expect(first.status).toBe(200);
    const firstBody = await first.json();

    // A second login that raced the request asks again.
    const second = await restRequest("/api/v1/me/deletion", confirm, await signInAgain(account));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(firstBody);
    expect(testEmailSender.send).toHaveBeenCalledTimes(1);
  });
});

describe("a deactivated account", () => {
  it("is hidden from everyone: profile, posts, search, follows and messages", async () => {
    const leaving = await createTestUser();
    const friend = await createTestUser();
    const stranger = await createTestUser();
    const target = { id: leaving.id, username: leaving.session.user.username ?? "" };
    await seedPosts(leaving.id, 2);

    expect(await seenBy(stranger, target)).toEqual({
      profile: 200,
      posts: 2,
      inSearch: true,
      inMentions: true,
    });
    // A conversation already open with the friend.
    const sent = await restRequest(
      "/api/v1/messages",
      (() => {
        const form = new FormData();
        form.set("recipientId", leaving.id);
        form.set("body", "hello");
        return { method: "POST", body: form };
      })(),
      friend,
    );
    expect(sent.status).toBe(200);
    const listed = async () =>
      anyItems.parse(await (await restRequest("/api/v1/conversations", {}, friend)).json()).items
        .length;
    expect(await listed()).toBe(1);

    expect(
      (await restRequest("/api/v1/me/deletion", confirm, await freshSessionFor(leaving))).status,
    ).toBe(200);

    expect(await seenBy(stranger, target)).toEqual({
      profile: 404,
      posts: 0,
      inSearch: false,
      inMentions: false,
    });
    expect(await seenBy(friend, target)).toEqual({
      profile: 404,
      posts: 0,
      inSearch: false,
      inMentions: false,
    });

    const follow = await restRequest(
      `/api/v1/users/${leaving.id}/follow`,
      { method: "POST" },
      stranger,
    );
    expect(follow.status).toBe(404);

    const form = new FormData();
    form.set("recipientId", leaving.id);
    form.set("body", "still there?");
    const message = await restRequest("/api/v1/messages", { method: "POST", body: form }, friend);
    expect(message.status).toBe(404);
    expect(await message.json()).toMatchObject({ error: { message: "No such user." } });
    expect(await listed()).toBe(0);
    expect((await restRequest(`/api/v1/users/${leaving.id}/conversation`, {}, friend)).status).toBe(
      200,
    );
    expect(
      await (await restRequest(`/api/v1/users/${leaving.id}/conversation`, {}, friend)).json(),
    ).toMatchObject({ user: null });
  });

  it("is not a group member any more, and its messages read as a deleted account", async () => {
    const [a, b, leaving] = [
      contextFor(await createTestUser()),
      contextFor(await createTestUser()),
      await createTestUser(),
    ];
    const c = contextFor(leaving);
    const { conversationId } = await api.message.createGroup(a, {
      name: "Friends",
      recipientIds: [b.session!.user.id, leaving.id],
    });
    await api.message.join(b, { conversationId });
    await api.message.join(c, { conversationId });
    await api.message.send(c, { conversationId, body: "my last words" });
    const memberIds = async () =>
      (await api.message.thread(a, { conversationId })).group?.members.map((member) => member.id);

    expect(await memberIds()).toContain(leaving.id);
    await db.update(user).set({ deletionRequestedAt: new Date() }).where(eq(user.id, leaving.id));

    const thread = await api.message.thread(a, { conversationId });
    expect(thread.group?.members.map((member) => member.id)).not.toContain(leaving.id);
    expect(thread.items).toMatchObject([
      { senderId: "", senderName: "", senderDeleted: true, body: "my last words" },
    ]);
    const inbox = await api.message.conversations(b);
    expect(inbox.items[0]?.group?.members.map((member) => member.id)).not.toContain(leaving.id);
    // The inbox preview of their last message names no one either.
    expect(inbox.items[0]?.lastMessage).toMatchObject({ senderId: "", body: "my last words" });

    // Signing back in cancels the deletion: the member and the name return.
    await db.update(user).set({ deletionRequestedAt: null }).where(eq(user.id, leaving.id));
    expect(await memberIds()).toContain(leaving.id);
    expect((await api.message.thread(a, { conversationId })).items[0]).toMatchObject({
      senderId: leaving.id,
      senderDeleted: false,
    });
    expect((await api.message.conversations(b)).items[0]?.lastMessage?.senderId).toBe(leaving.id);
  });

  it("is restored, with everything it had, when the owner signs back in", async () => {
    const leaving = await createTestUser();
    const stranger = await createTestUser();
    const target = { id: leaving.id, username: leaving.session.user.username ?? "" };
    await seedPosts(leaving.id, 2);

    await restRequest("/api/v1/me/deletion", confirm, await freshSessionFor(leaving));
    expect(await seenBy(stranger, target)).toMatchObject({ profile: 404 });

    // Signing back in cancels (the Better Auth hook in account-deletion.auth.int.test.ts
    // runs exactly this); everything it hid returns.
    expect(await cancelAccountDeletionPg(db, leaving.id)).toBe(true);
    expect(await pendingRow(leaving.id)).toEqual({ requestedAt: null, scheduledFor: null });
    expect(await db.select().from(moderationEmail)).toHaveLength(0);

    expect(await seenBy(stranger, target)).toEqual({
      profile: 200,
      posts: 2,
      inSearch: true,
      inMentions: true,
    });

    // Cancelling again is a no-op, not an error.
    expect(await cancelAccountDeletionPg(db, leaving.id)).toBe(false);
  });

  it("withdraws a queued reminder and keeps unrelated moderation notices", async () => {
    const account = await createTestUser();
    await db.update(user).set({ deletionRequestedAt: new Date() }).where(eq(user.id, account.id));
    await db.insert(moderationEmail).values([
      {
        id: "a",
        sourceId: "account-deletion:reminder:1",
        userId: account.id,
        locale: "en",
        content: {},
      },
      { id: "b", sourceId: "some-action", userId: account.id, locale: "en", content: {} },
    ]);
    await cancelAccountDeletionPg(db, account.id);
    const rows = await db
      .select({ sourceId: moderationEmail.sourceId })
      .from(moderationEmail)
      .where(and(eq(moderationEmail.userId, account.id), like(moderationEmail.sourceId, "%")));
    expect(rows).toEqual([{ sourceId: "some-action" }]);
  });
});
