import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { gamingLinkAttempt, gamingSyncIntent, user, userGamingAccount } from "@my-tuums/db/schema";
import { deliverGamingIntents } from "./gaming-sync.js";
import { base64Url } from "./native-auth.js";
import { fakeGaming } from "./testing/gaming.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/** The jobs duty: what the triggers queued reaches Gaming, however long that takes. */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const newLinkId = () => base64Url(crypto.getRandomValues(new Uint8Array(12)));

async function seedLink(owner: TestUser) {
  const linkId = newLinkId();
  await db.insert(userGamingAccount).values({
    linkId,
    userId: owner.id,
    provider: "steam",
    displayName: "Gordon",
    consentedAt: new Date(),
    consentVersion: "test",
  });
  return linkId;
}

async function seedAttempt(
  owner: TestUser,
  status: "pending" | "verifying",
  minutes: { expires: number; commitBefore?: number },
) {
  const linkId = newLinkId();
  const at = (offset: number) => new Date(Date.now() + offset * 60_000);
  await db.insert(gamingLinkAttempt).values({
    linkId,
    userId: owner.id,
    sessionId: owner.session.session.id,
    provider: "steam",
    stateHash: randomUUID(),
    providerCodeVerifier: "verifier",
    status,
    expiresAt: at(minutes.expires),
    commitBefore: minutes.commitBefore === undefined ? null : at(minutes.commitBefore),
  });
  return linkId;
}

const intentOf = async (linkId: string) =>
  (await db.select().from(gamingSyncIntent).where(eq(gamingSyncIntent.linkId, linkId))).at(0);
const minutesUntil = (date: Date | undefined) =>
  Math.round(((date?.getTime() ?? 0) - Date.now()) / 60_000);

describe("deliverGamingIntents", () => {
  it("sends settings, pauses and unlinks, and forgets each once Gaming has it", async () => {
    const [player, banned, leaving] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    const active = await seedLink(player);
    const paused = await seedLink(banned);
    const unlinked = await seedLink(leaving);
    await db
      .update(userGamingAccount)
      .set({
        publicStatsProfile: true,
        achievementsConsentedAt: new Date(),
        achievementsConsentVersion: "test",
      })
      .where(eq(userGamingAccount.linkId, active));
    await db.update(user).set({ banned: true }).where(eq(user.id, banned.id));
    // The account purge: the link goes with the account.
    await db.delete(user).where(eq(user.id, leaving.id));

    const settings: object[] = [];
    const { service, calls } = fakeGaming({
      updateLinkPreferences: (_call, input) => {
        settings.push(input);
        return Promise.resolve({ ok: true, data: { appliedRevision: input.linkRevision } });
      },
    });
    expect(await deliverGamingIntents(db, service)).toEqual({
      attempted: 3,
      delivered: 3,
      failed: 0,
      stuckAttemptsCleaned: 0,
      oldestPendingHours: 0,
    });
    expect(settings).toEqual(
      expect.arrayContaining([
        {
          linkId: active,
          linkRevision: 2,
          publicProfile: true,
          syncLibrary: true,
          syncAchievements: true,
          syncDota2: false,
          paused: false,
        },
        {
          linkId: paused,
          linkRevision: 2,
          publicProfile: false,
          syncLibrary: true,
          syncAchievements: false,
          syncDota2: false,
          paused: true,
        },
      ]),
    );
    expect(calls).toContainEqual({ method: "unlinkAccount", linkId: unlinked });
    expect(await db.select().from(gamingSyncIntent)).toEqual([]);
  });

  it("backs off after each failure, up to an hour, and never gives up", async () => {
    const linkId = await seedLink(await createTestUser());
    const { service, calls } = fakeGaming({
      updateLinkPreferences: () => Promise.reject(new Error("down")),
    });
    for (const [attemptsBefore, waits] of [
      [0, 1],
      [1, 2],
      [5, 32],
      [6, 60],
      [100_000, 60],
    ] as const) {
      await db.update(gamingSyncIntent).set({
        attempts: attemptsBefore,
        nextAttemptAt: sql`now()`,
        createdAt: sql`now() - interval '49 hours'`,
      });
      expect(await deliverGamingIntents(db, service)).toMatchObject({
        attempted: 1,
        delivered: 0,
        failed: 1,
        oldestPendingHours: 49,
      });
      const intent = await intentOf(linkId);
      expect(intent).toMatchObject({ attempts: attemptsBefore + 1, leaseUntil: null });
      expect(minutesUntil(intent?.nextAttemptAt)).toBe(waits);
    }
    // Not due yet.
    expect(await deliverGamingIntents(db, service)).toMatchObject({ attempted: 0 });
    expect(calls).toHaveLength(5);
  });

  it("keeps a change made while the older one was being sent", async () => {
    const linkId = await seedLink(await createTestUser());
    const { service } = fakeGaming({
      updateLinkPreferences: async (_call, { linkRevision }) => {
        await db.delete(userGamingAccount).where(eq(userGamingAccount.linkId, linkId));
        return { ok: true, data: { appliedRevision: linkRevision } };
      },
    });
    await deliverGamingIntents(db, service);
    expect(await intentOf(linkId)).toMatchObject({ desiredState: "unlinked", attempts: 0 });
    await deliverGamingIntents(db, service);
    expect(await intentOf(linkId)).toBeUndefined();
  });

  it("drops settings Gaming has no link for only when Core has none either", async () => {
    const kept = await seedLink(await createTestUser());
    const orphan = newLinkId();
    await db
      .insert(gamingSyncIntent)
      .values({ linkId: orphan, desiredState: "active", revision: 1, payload: {} });
    const { service } = fakeGaming({
      updateLinkPreferences: () => Promise.resolve({ ok: false, error: { code: "NOT_FOUND" } }),
    });
    expect(await deliverGamingIntents(db, service)).toMatchObject({ delivered: 1, failed: 1 });
    expect(await intentOf(orphan)).toBeUndefined();
    expect(await intentOf(kept)).toMatchObject({ attempts: 1 });
  });

  it("claims at most 25, and never one that another run holds", async () => {
    const values = Array.from({ length: 30 }, () => ({
      linkId: newLinkId(),
      desiredState: "unlinked" as const,
      revision: 1,
    }));
    await db.insert(gamingSyncIntent).values(values);
    const { service, calls } = fakeGaming();
    const runs = await Promise.all([
      deliverGamingIntents(db, service),
      deliverGamingIntents(db, service),
    ]);
    expect(Math.max(...runs.map(({ attempted }) => attempted))).toBeLessThanOrEqual(25);
    expect(runs[0].attempted + runs[1].attempted).toBe(30);
    expect(new Set(calls.map(({ linkId }) => linkId)).size).toBe(30);
    expect(calls).toHaveLength(30);
  });

  it("deletes unfinished sign-ins, and undoes one whose answer never came", async () => {
    const account = await createTestUser();
    await seedAttempt(account, "pending", { expires: -1 });
    const open = await seedAttempt(account, "pending", { expires: 5 });
    // Gaming's deadline has passed, but a publication could still be committing.
    const recent = await seedAttempt(account, "verifying", { expires: -1, commitBefore: -1 });
    const stuck = await seedAttempt(account, "verifying", { expires: -1, commitBefore: -3 });
    const { service, calls } = fakeGaming();
    expect(await deliverGamingIntents(db, service)).toMatchObject({
      attempted: 1,
      delivered: 1,
      stuckAttemptsCleaned: 1,
    });
    expect(calls).toEqual([{ method: "unlinkAccount", linkId: stuck }]);
    const left = await db.select({ linkId: gamingLinkAttempt.linkId }).from(gamingLinkAttempt);
    expect(left.map(({ linkId }) => linkId).sort()).toEqual([open, recent].sort());
  });

  it("leaves the queue as it is while no Gaming service is bound", async () => {
    const linkId = await seedLink(await createTestUser());
    const before = await intentOf(linkId);
    expect(await deliverGamingIntents(db, undefined)).toMatchObject({ attempted: 0, failed: 0 });
    expect(await intentOf(linkId)).toEqual(before);
  });
});
