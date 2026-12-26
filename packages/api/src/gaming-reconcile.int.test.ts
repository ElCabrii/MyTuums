import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { gamingLinkAttempt, gamingSyncIntent, user, userGamingAccount } from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import { reconcileGamingLinks } from "./gaming-reconcile.js";
import { deliverGamingIntents } from "./gaming-sync.js";
import { base64Url } from "./native-auth.js";
import { fakeGaming } from "./testing/gaming.js";
import { createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/** The daily check that Gaming holds the links and settings Core holds, and no others. */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const newLinkId = () => base64Url(crypto.getRandomValues(new Uint8Array(12)));
const newLinkIds = (length: number) => Array.from({ length }, newLinkId);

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

/**
 * Gaming's links and what it applied to each, with the rules of the real service:
 * pages in ID order, and settings no newer than the applied ones are ignored.
 */
function gamingWith(
  linkIds: string[],
  { pageSize = 1000, ...answers }: Partial<GamingInternalService> & { pageSize?: number } = {},
) {
  const links = new Map(linkIds.map((linkId) => [linkId, { linkRevision: 0, paused: false }]));
  const { service, calls } = fakeGaming({
    reconcileLinks: (_call, { cursor = "" }) => {
      const rest = [...links.keys()].sort().filter((linkId) => linkId > cursor);
      const page = rest.slice(0, pageSize);
      const nextCursor = rest.length > pageSize ? (page.at(-1) ?? null) : null;
      return Promise.resolve({ ok: true, data: { linkIds: page, nextCursor } });
    },
    updateLinkPreferences: (_call, { linkId, linkRevision, paused }) => {
      const applied = links.get(linkId);
      if (!applied) return Promise.resolve({ ok: false, error: { code: "NOT_FOUND" } });
      if (linkRevision > applied.linkRevision) links.set(linkId, { linkRevision, paused });
      return Promise.resolve({
        ok: true,
        data: { appliedRevision: Math.max(linkRevision, applied.linkRevision) },
      });
    },
    unlinkAccount: (_call, { linkId }) =>
      Promise.resolve({ ok: true, data: { removed: links.delete(linkId) } }),
    ...answers,
  });
  return { service, calls, links };
}

let openConnections = 0;
const reconcile = (binding: GamingInternalService | undefined) =>
  reconcileGamingLinks({
    binding,
    step: (_name, work) => work(),
    withDb: async (work) => {
      openConnections += 1;
      try {
        return await work(db);
      } finally {
        openConnections -= 1;
      }
    },
  });

const intents = () =>
  db
    .select({
      linkId: gamingSyncIntent.linkId,
      desiredState: gamingSyncIntent.desiredState,
      revision: gamingSyncIntent.revision,
    })
    .from(gamingSyncIntent)
    .orderBy(asc(gamingSyncIntent.linkId));
const clean = { outcome: "complete", orphans: 0, outdated: 0, missing: 0 };

describe("reconcileGamingLinks", () => {
  it("writes nothing when both sides agree, and holds no connection while Gaming answers", async () => {
    const linkId = await seedLink(await createTestUser());
    const { service, links } = gamingWith([linkId]);
    await deliverGamingIntents(db, service);
    const before = await db.select().from(userGamingAccount);
    const open: number[] = [];
    const watched: GamingInternalService = {
      ...service,
      reconcileLinks: (call, input) => {
        open.push(openConnections);
        return service.reconcileLinks(call, input);
      },
      updateLinkPreferences: (call, input) => {
        open.push(openConnections);
        return service.updateLinkPreferences(call, input);
      },
    };
    expect(await reconcile(watched)).toEqual({ ...clean, listed: 1, checked: 1 });
    expect(open).toEqual([0, 0]);
    expect(await intents()).toEqual([]);
    expect(await db.select().from(userGamingAccount)).toEqual(before);
    expect(links.get(linkId)).toEqual({ linkRevision: 1, paused: false });
  });

  it("unlinks what only Gaming has, on every page", async () => {
    const kept = await seedLink(await createTestUser());
    const orphans = newLinkIds(4);
    const { service, calls, links } = gamingWith([kept, ...orphans], { pageSize: 2 });
    await deliverGamingIntents(db, service);
    expect(await reconcile(service)).toEqual({ ...clean, listed: 5, orphans: 4, checked: 1 });
    expect(calls.filter(({ method }) => method === "reconcileLinks")).toHaveLength(3);
    const queued = await intents();
    expect(queued.map(({ linkId }) => linkId).sort()).toEqual([...orphans].sort());
    expect(new Set(queued.map(({ desiredState }) => desiredState))).toEqual(new Set(["unlinked"]));
    await deliverGamingIntents(db, service);
    expect([...links.keys()]).toEqual([kept]);
  });

  it("leaves a sign-in in progress and an intent already queued alone", async () => {
    const account = await createTestUser();
    const signingIn = newLinkId();
    await db.insert(gamingLinkAttempt).values({
      linkId: signingIn,
      userId: account.id,
      sessionId: account.session.session.id,
      provider: "steam",
      stateHash: randomUUID(),
      providerCodeVerifier: "verifier",
      status: "verifying",
      expiresAt: new Date(Date.now() + 60_000),
      commitBefore: new Date(Date.now() + 15_000),
    });
    // Published while Gaming was listing: its settings are still queued.
    const published = newLinkId();
    const unlinked = await seedLink(account);
    await db.delete(userGamingAccount).where(eq(userGamingAccount.linkId, unlinked));
    const { service, calls } = gamingWith([signingIn, published, unlinked]);
    const listing: GamingInternalService = {
      ...service,
      reconcileLinks: async (call, input) => {
        const answer = await service.reconcileLinks(call, input);
        await db.insert(userGamingAccount).values({
          linkId: published,
          userId: account.id,
          provider: "steam",
          displayName: "Gordon",
          consentedAt: new Date(),
          consentVersion: "test",
        });
        return answer;
      },
    };
    expect(await reconcile(listing)).toEqual({ ...clean, listed: 3, checked: 0 });
    expect(calls.map(({ method }) => method)).toEqual(["reconcileLinks"]);
    expect(await intents()).toEqual(
      [
        { linkId: published, desiredState: "active", revision: 1 },
        { linkId: unlinked, desiredState: "unlinked", revision: 2 },
      ].sort((a, b) => (a.linkId < b.linkId ? -1 : 1)),
    );
  });

  it("pauses a banned account Gaming still syncs, whichever side's revision is behind", async () => {
    const [behind, ahead] = [await createTestUser(), await createTestUser()];
    const gamingBehind = await seedLink(behind);
    const gamingAhead = await seedLink(ahead);
    await db.update(user).set({ banned: true });
    // Lost, as after a restore: neither ban will ever be sent.
    await db.delete(gamingSyncIntent);
    const { service, links } = gamingWith([gamingBehind, gamingAhead]);
    links.set(gamingAhead, { linkRevision: 7, paused: false });

    expect(await reconcile(service)).toEqual({ ...clean, listed: 2, checked: 2, outdated: 1 });
    expect(links.get(gamingBehind)).toEqual({ linkRevision: 2, paused: true });
    expect(await intents()).toEqual([{ linkId: gamingAhead, desiredState: "paused", revision: 8 }]);
    await deliverGamingIntents(db, service);
    expect(links.get(gamingAhead)).toEqual({ linkRevision: 8, paused: true });
    expect(await reconcile(service)).toEqual({ ...clean, listed: 2, checked: 2 });
  });

  it("does not take a change made and delivered meanwhile for drift", async () => {
    const linkId = await seedLink(await createTestUser());
    const { service, links } = gamingWith([linkId]);
    await deliverGamingIntents(db, service);
    const racing: GamingInternalService = {
      ...service,
      updateLinkPreferences: async (call, input) => {
        await db.update(userGamingAccount).set({ publicStatsProfile: true });
        await deliverGamingIntents(db, service);
        return service.updateLinkPreferences(call, input);
      },
    };
    expect(await reconcile(racing)).toEqual({ ...clean, listed: 1, checked: 1 });
    expect(links.get(linkId)?.linkRevision).toBe(2);
    expect(await intents()).toEqual([]);
  });

  it("keeps and counts a link Gaming lost", async () => {
    const linkId = await seedLink(await createTestUser());
    await db.delete(gamingSyncIntent);
    expect(await reconcile(gamingWith([]).service)).toEqual({
      ...clean,
      listed: 0,
      checked: 1,
      missing: 1,
    });
    expect(await intents()).toEqual([]);
    expect(await db.select().from(userGamingAccount)).toMatchObject([{ linkId, revision: 1 }]);
  });

  it("refuses to unlink in bulk when Core looks like it lost its links", async () => {
    const { service, calls } = gamingWith(newLinkIds(20));
    expect(await reconcile(service)).toEqual({
      ...clean,
      outcome: "refused",
      listed: 20,
      orphans: 20,
      checked: 0,
    });
    expect(calls).toHaveLength(1);
    expect(await intents()).toEqual([]);
  });

  it("ends quietly without a service, or when it stops answering", async () => {
    const linkIds = [
      await seedLink(await createTestUser()),
      await seedLink(await createTestUser()),
    ];
    await db.delete(gamingSyncIntent);
    const none = { ...clean, listed: 0, checked: 0 };
    expect(await reconcile(undefined)).toEqual({ ...none, outcome: "unbound" });
    const unlisted = gamingWith(linkIds, {
      reconcileLinks: () => Promise.reject(new Error("down")),
    });
    expect(await reconcile(unlisted.service)).toEqual({ ...none, outcome: "unavailable" });
    const refusing = gamingWith(linkIds, {
      updateLinkPreferences: () => Promise.resolve({ ok: false, error: { code: "MAINTENANCE" } }),
    });
    expect(await reconcile(refusing.service)).toEqual({
      ...none,
      outcome: "unavailable",
      listed: 2,
    });
    expect(await intents()).toEqual([]);
  });
});
