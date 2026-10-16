import { authEmails, closeDb, auth, db } from "./testing/runtime.js";
import { call } from "@orpc/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mediaIntent, moderationAction, session, user } from "@my-tuums/db/schema";
import { LEGAL_VERSION } from "@my-tuums/auth/rules";
import { appRouter } from "./router.js";
import {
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

/** The account's context after editing its row: the session is re-read through Better Auth. */
async function freshContext(account: TestUser) {
  const resolved = await auth.api.getSession({
    headers: new Headers({ cookie: `better-auth.session_token=${account.sessionCookie}` }),
  });
  if (!resolved) throw new Error("expected the fixture session to resolve");
  return { ...contextFor(account), session: resolved };
}

describe("account state", () => {
  it("reports a complete account as owing nothing", async () => {
    const account = await createTestUser();
    const state = await call(appRouter.account.state, undefined, {
      context: contextFor(account),
    });

    expect(state.user.id).toBe(account.id);
    expect(state.legal).toMatchObject({ required: false, currentVersion: LEGAL_VERSION });
    expect(state.onboarding).toEqual({ required: false, missing: [] });
    expect(state.ban.banned).toBe(false);
    expect(state.deletionConfirmation).toBe("email");
  });

  it("serves an account that owes consent, then records acceptance through Better Auth", async () => {
    const account = await createTestUser();
    await db
      .update(user)
      .set({ legalAcceptedAt: null, legalVersion: null })
      .where(eq(user.id, account.id));
    const context = await freshContext(account);

    const owing = await call(appRouter.account.state, undefined, { context });
    expect(owing.legal).toMatchObject({ required: true, acceptedVersion: null });

    await expect(
      call(appRouter.account.acceptLegal, { version: "2000-01-01" }, { context }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { code: "LEGAL_VERSION_OUTDATED" } });

    const accepted = await call(
      appRouter.account.acceptLegal,
      { version: LEGAL_VERSION },
      { context },
    );
    expect(accepted.legal).toMatchObject({ required: false, acceptedVersion: LEGAL_VERSION });
    const [row] = await db.select().from(user).where(eq(user.id, account.id));
    expect(row.legalVersion).toBe(LEGAL_VERSION);
  });

  it("finishes onboarding with the account rules, and names a taken handle", async () => {
    const taken = await createTestUser();
    const account = await createTestUser();
    await db.update(user).set({ username: null, dateOfBirth: null }).where(eq(user.id, account.id));
    const context = await freshContext(account);
    expect((await call(appRouter.account.state, undefined, { context })).onboarding).toEqual({
      required: true,
      missing: ["username", "dateOfBirth"],
    });

    await expect(
      call(
        appRouter.account.completeOnboarding,
        { username: taken.session.user.username ?? "" },
        { context },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { code: "USERNAME_TAKEN" } });
    await expect(
      call(appRouter.account.completeOnboarding, { dateOfBirth: "2025-01-01" }, { context }),
    ).rejects.toMatchObject({ data: { code: "UNDER_MINIMUM_AGE" } });
    await expect(
      call(appRouter.account.completeOnboarding, { username: "a b" }, { context }),
    ).rejects.toMatchObject({ data: { code: "USERNAME_INVALID_CHARACTERS" } });

    const handle = `claim${crypto.randomUUID().slice(0, 8)}`;
    const done = await call(
      appRouter.account.completeOnboarding,
      { username: handle.toUpperCase(), dateOfBirth: "1990-04-02" },
      { context },
    );
    expect(done.onboarding).toEqual({ required: false, missing: [] });
    expect(done.user.username).toBe(handle);
  });
});

describe("self-serve deletion", () => {
  it("confirms by an emailed link, then deletes the account, its sessions and its media, keeping the audit trail", async () => {
    const actor = await createTestUser();
    const account = await createTestUser();
    const avatar = `/media/avatars/${crypto.randomUUID()}.webp`;
    await db.update(user).set({ image: avatar }).where(eq(user.id, account.id));
    await db.insert(moderationAction).values({
      action: "user_suspended",
      actorId: actor.id,
      targetType: "user",
      targetUserId: account.id,
      reason: "spam",
    });
    const context = await freshContext(account);
    authEmails.length = 0;

    expect(await call(appRouter.account.requestDeletion, undefined, { context })).toEqual({
      method: "email",
    });
    const email = authEmails.find((sent) => sent.to === context.session.user.email);
    const link = /https?:\/\/\S+\/delete-account\?token=([a-z0-9]+)/.exec(email?.text ?? "");
    expect(link).not.toBeNull();
    // Requesting deletes nothing.
    expect(await db.select().from(user).where(eq(user.id, account.id))).toHaveLength(1);

    expect(
      await call(appRouter.account.confirmDeletion, { token: link?.[1] ?? "" }, { context }),
    ).toEqual({ deleted: true });

    expect(await db.select().from(user).where(eq(user.id, account.id))).toHaveLength(0);
    expect(await db.select().from(session).where(eq(session.userId, account.id))).toHaveLength(0);
    expect(endedSessionStreams).toContainEqual({
      userId: account.id,
      sessionId: account.session.session.id,
    });
    // The existing durable cleanup path owns the stored avatar.
    const cleanup = await db
      .select({ paths: mediaIntent.paths })
      .from(mediaIntent)
      .where(eq(mediaIntent.kind, "cleanup"));
    expect(cleanup.flatMap((row) => row.paths)).toContain(avatar);
    // Moderation history about the account survives.
    expect(
      await db.select().from(moderationAction).where(eq(moderationAction.targetUserId, account.id)),
    ).toHaveLength(1);
  });

  it("refuses another account's link and a confirmation without one", async () => {
    const owner = await createTestUser();
    const other = await createTestUser();
    const ownerContext = await freshContext(owner);
    authEmails.length = 0;
    await call(appRouter.account.requestDeletion, undefined, { context: ownerContext });
    const token =
      /token=([a-z0-9]+)/.exec(
        authEmails.find((sent) => sent.to === ownerContext.session.user.email)?.text ?? "",
      )?.[1] ?? "";

    await expect(
      call(appRouter.account.confirmDeletion, { token }, { context: await freshContext(other) }),
    ).rejects.toMatchObject({ data: { code: "INVALID_DELETION_TOKEN" } });
    await expect(
      call(appRouter.account.confirmDeletion, undefined, { context: ownerContext }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", data: { code: "REAUTHENTICATION_REQUIRED" } });
    expect(await db.select().from(user).where(eq(user.id, owner.id))).toHaveLength(1);
    expect(await db.select().from(user).where(eq(user.id, other.id))).toHaveLength(1);
  });

  it("lets an account without a deliverable address delete only from a fresh web sign-in", async () => {
    const stale = await createTestUser();
    await db
      .update(user)
      .set({ email: `${crypto.randomUUID()}@discord.invalid` })
      .where(eq(user.id, stale.id));
    await db
      .update(session)
      .set({ createdAt: sql`cast(unixepoch('subsec') * 1000 as integer) - 3600000` })
      .where(eq(session.id, stale.session.session.id));
    const staleContext = await freshContext(stale);
    expect(
      await call(appRouter.account.requestDeletion, undefined, { context: staleContext }),
    ).toEqual({ method: "reauthenticate" });
    await expect(
      call(appRouter.account.confirmDeletion, undefined, { context: staleContext }),
    ).rejects.toMatchObject({ data: { code: "REAUTHENTICATION_REQUIRED" } });

    const fresh = await createTestUser();
    await db
      .update(user)
      .set({ email: `${crypto.randomUUID()}@twitch.invalid` })
      .where(eq(user.id, fresh.id));
    const freshCtx = await freshContext(fresh);
    expect(await call(appRouter.account.requestDeletion, undefined, { context: freshCtx })).toEqual(
      {
        method: "confirm",
      },
    );
    expect(await call(appRouter.account.confirmDeletion, undefined, { context: freshCtx })).toEqual(
      {
        deleted: true,
      },
    );
    expect(await db.select().from(user).where(eq(user.id, fresh.id))).toHaveLength(0);
  });
});
