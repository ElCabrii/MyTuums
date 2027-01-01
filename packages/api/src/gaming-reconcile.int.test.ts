import { randomUUID } from "node:crypto";
import { asc, eq, ne, sql } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  gamingLinkAttempt,
  gamingSyncIntent,
  post,
  postMatchCard,
  user,
  userGamingAccount,
} from "@my-tuums/db/schema";
import type { GamingInternalService } from "@my-tuums/gaming-contract";
import { reconcileGamingLinks } from "./gaming-reconcile.js";
import { deliverGamingIntents } from "./gaming-sync.js";
import { base64Url } from "./native-auth.js";
import { fakeGaming } from "./testing/gaming.js";
import { createTestUser, seedPosts, truncateAll, type TestUser } from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";

/** The daily check that Gaming holds the links and settings Core holds, and no others. */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const newLinkId = () => base64Url(crypto.getRandomValues(new Uint8Array(12)));
const newLinkIds = (length: number) => Array.from({ length }, newLinkId);

async function seedLinks(owner: TestUser, linkIds: string[]) {
  await db.insert(userGamingAccount).values(
    linkIds.map((linkId) => ({
      linkId,
      userId: owner.id,
      provider: "steam" as const,
      displayName: "Gordon",
      consentedAt: new Date(),
      consentVersion: "test",
    })),
  );
}

async function seedLink(owner: TestUser) {
  const linkId = newLinkId();
  await seedLinks(owner, [linkId]);
  return linkId;
}

/**
 * Gaming's links and what it applied to each, with the rules of the real service:
 * pages in ID order over the live and the `ended` links together, and settings no
 * newer than the applied ones are ignored.
 */
function gamingWith(
  linkIds: string[],
  {
    pageSize = 1000,
    ended = [],
    ...answers
  }: Partial<GamingInternalService> & { pageSize?: number; ended?: string[] } = {},
) {
  const links = new Map(linkIds.map((linkId) => [linkId, { linkRevision: 0, paused: false }]));
  const { service, calls } = fakeGaming({
    reconcileLinks: (_call, { cursor = "" }) => {
      const rest = [...links.keys(), ...ended].sort().filter((linkId) => linkId > cursor);
      const page = rest.slice(0, pageSize);
      const nextCursor = rest.length > pageSize ? (page.at(-1) ?? null) : null;
      return Promise.resolve({
        ok: true,
        data: {
          linkIds: page.filter((linkId) => !ended.includes(linkId)),
          endedLinkIds: page.filter((linkId) => ended.includes(linkId)),
          nextCursor,
        },
      });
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
const clean = { outcome: "complete", orphans: 0, ended: 0, outdated: 0, missing: 0 };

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

  it("sends whether achievements and Dota 2 are on for every link, because Gaming keeps them when it is not said", async () => {
    const owner = await createTestUser();
    const [achievements, dota2] = [await seedLink(owner), await seedLink(owner)];
    await db
      .update(userGamingAccount)
      .set({ achievementsConsentedAt: new Date(), achievementsConsentVersion: "test" })
      .where(eq(userGamingAccount.linkId, achievements));
    await db
      .update(userGamingAccount)
      .set({ dota2ConsentedAt: new Date(), dota2ConsentVersion: "test" })
      .where(eq(userGamingAccount.linkId, dota2));
    await db.delete(gamingSyncIntent);
    const sent = new Map<string, object>();
    const { service } = gamingWith([achievements, dota2]);
    const watched: GamingInternalService = {
      ...service,
      updateLinkPreferences: (call, input) => {
        const { syncAchievements, syncDota2 } = input;
        sent.set(input.linkId, { syncAchievements, syncDota2 });
        return service.updateLinkPreferences(call, input);
      },
    };
    expect(await reconcile(watched)).toEqual({ ...clean, listed: 2, checked: 2 });
    expect(sent).toEqual(
      new Map([
        [achievements, { syncAchievements: true, syncDota2: false }],
        [dota2, { syncAchievements: false, syncDota2: true }],
      ]),
    );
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
        await seedLinks(account, [published]);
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

  it("needs the revisions raised after a restore to see a lost ban under an equal revision", async () => {
    const linkId = await seedLink(await createTestUser());
    await db.update(user).set({ banned: true });
    await db.delete(gamingSyncIntent);
    const { service, links } = gamingWith([linkId]);
    links.set(linkId, { linkRevision: 2, paused: false });
    expect(await reconcile(service)).toEqual({ ...clean, listed: 1, checked: 1 });
    expect(links.get(linkId)?.paused).toBe(false);
    // The statement of docs/operations.md, "Maintenance".
    await db.execute(sql`update user_gaming_account set revision = revision + 1000`);
    await deliverGamingIntents(db, service);
    expect(links.get(linkId)).toEqual({ linkRevision: 1002, paused: true });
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

  it("ends the links that ended in Gaming, with their match cards, and tells Gaming nothing", async () => {
    const owner = await createTestUser();
    const linkIds = Array.from(
      { length: 103 },
      (_, index) => `opt${String(index).padStart(13, "0")}`,
    );
    const kept = newLinkIds(104);
    await seedLinks(owner, [...linkIds, ...kept]);
    const [optedOut, unaffected] = await seedPosts(owner.id, 2);
    await db.insert(postMatchCard).values(
      [
        { postId: optedOut.id, linkId: linkIds[102] },
        { postId: unaffected.id, linkId: kept[0] },
      ].map((card) => ({
        ...card,
        version: 1,
        game: "lol" as const,
        matchId: "EUW1_1",
        matchStartedAt: new Date(),
        card: {},
      })),
    );
    // Its settings were never delivered: that intent must not outlive the link either.
    await db.delete(gamingSyncIntent).where(ne(gamingSyncIntent.linkId, linkIds[0]));
    // Unlinked in Core: Gaming lists it as ended too, and the queue still settles it.
    const unlinkedHere = await seedLink(owner);
    await db.delete(userGamingAccount).where(eq(userGamingAccount.linkId, unlinkedHere));
    const { service, calls } = gamingWith(kept, {
      ended: [...linkIds, unlinkedHere],
      pageSize: 50,
    });

    expect(await reconcile(service)).toEqual({ ...clean, listed: 104, ended: 103, checked: 104 });
    const left = await db.select({ linkId: userGamingAccount.linkId }).from(userGamingAccount);
    expect(left.map(({ linkId }) => linkId).sort()).toEqual([...kept].sort());
    expect(await db.select({ postId: postMatchCard.postId }).from(postMatchCard)).toEqual([
      { postId: unaffected.id },
    ]);
    expect(await db.$count(post)).toBe(2);
    expect(await intents()).toEqual([
      { linkId: unlinkedHere, desiredState: "unlinked", revision: 2 },
    ]);
    const asked = new Set(calls.map(({ linkId }) => linkId));
    expect(linkIds.some((linkId) => asked.has(linkId))).toBe(false);
    // Still listed for 90 days: the next run finds nothing more to do.
    expect(await reconcile(service)).toEqual({ ...clean, listed: 104, checked: 104 });
  });

  it("ends them even when the listing breaks off, or Core looks like the side that lost data", async () => {
    const owner = await createTestUser();
    const [first, second] = ["ended00000000001", "ended00000000002"];
    await seedLinks(owner, [first, second, ...newLinkIds(1)]);
    await db.delete(gamingSyncIntent);
    const breaking = gamingWith([], { ended: [first, "ended0000000000x"], pageSize: 1 });
    const once: GamingInternalService = {
      ...breaking.service,
      reconcileLinks: (call, input) =>
        input.cursor
          ? Promise.reject(new Error("down"))
          : breaking.service.reconcileLinks(call, input),
    };
    expect(await reconcile(once)).toEqual({
      ...clean,
      outcome: "unavailable",
      listed: 0,
      ended: 1,
      checked: 0,
    });
    const { service } = gamingWith(newLinkIds(5), { ended: [second] });
    expect(await reconcile(service)).toEqual({
      ...clean,
      outcome: "refused",
      listed: 5,
      orphans: 5,
      ended: 1,
      checked: 0,
    });
    expect(await db.$count(userGamingAccount)).toBe(1);
    expect(await intents()).toEqual([]);
  });

  it.each([
    { links: 4, ended: 4, outcome: "complete" },
    { links: 5, ended: 5, outcome: "refused" },
    { links: 39, ended: 20, outcome: "refused" },
    { links: 40, ended: 20, outcome: "complete" },
  ])(
    "answers $outcome when $ended of Core's $links links ended",
    async ({ links, ended, outcome }) => {
      const linkIds = newLinkIds(links);
      await seedLinks(await createTestUser(), linkIds);
      await db.delete(gamingSyncIntent);
      const { service } = gamingWith(linkIds.slice(ended), { ended: linkIds.slice(0, ended) });
      expect(await reconcile(service)).toMatchObject({ outcome, ended, missing: 0 });
      expect(await db.$count(userGamingAccount)).toBe(
        outcome === "refused" ? links : links - ended,
      );
      expect(await intents()).toEqual([]);
    },
  );

  it("judges the whole listing before it unlinks anything", async () => {
    // Sorted: 20 kept and 10 orphans on the first page, then orphans only.
    const ids = Array.from({ length: 60 }, (_, index) => `link${String(index).padStart(12, "0")}`);
    await seedLinks(await createTestUser(), ids.slice(0, 20));
    await db.delete(gamingSyncIntent);
    const { service, calls } = gamingWith(ids, { pageSize: 30 });
    expect(await reconcile(service)).toEqual({
      ...clean,
      outcome: "refused",
      listed: 60,
      orphans: 40,
      checked: 0,
    });
    expect(calls.map(({ method }) => method)).toEqual(["reconcileLinks", "reconcileLinks"]);
    expect(await intents()).toEqual([]);
  });

  it.each([
    { links: 4, outcome: "complete" },
    { links: 5, outcome: "refused" },
    { links: 19, outcome: "refused" },
  ])("answers $outcome when Core knows none of $links links", async ({ links, outcome }) => {
    const { service } = gamingWith(newLinkIds(links));
    expect(await reconcile(service)).toEqual({
      ...clean,
      outcome,
      listed: links,
      orphans: links,
      checked: 0,
    });
    expect(await intents()).toHaveLength(outcome === "refused" ? 0 : links);
  });

  it("checks settings on every page and stops listing at its cap", async () => {
    const linkIds = newLinkIds(51);
    await seedLinks(await createTestUser(), linkIds);
    await db.delete(gamingSyncIntent);
    // One link a page, so the 50 pages a run reads leave one out.
    const { service, links, calls } = gamingWith(linkIds, { pageSize: 1 });
    expect(await reconcile(service)).toEqual({
      ...clean,
      outcome: "truncated",
      listed: 50,
      checked: 51,
    });
    expect([...links.values()].every(({ linkRevision }) => linkRevision === 1)).toBe(true);
    const checked = calls.filter(({ method }) => method === "updateLinkPreferences");
    expect(new Set(checked.map(({ linkId }) => linkId)).size).toBe(51);
    expect(checked).toHaveLength(51);
  });

  it("leaves a link unlinked during the settings check to its own intent", async () => {
    const owner = await createTestUser();
    const [deleted, ahead] = [await seedLink(owner), await seedLink(owner)];
    await db.delete(gamingSyncIntent);
    const { service } = gamingWith([deleted, ahead]);
    const racing: GamingInternalService = {
      ...service,
      updateLinkPreferences: async (_call, { linkId }) => {
        await db.delete(userGamingAccount).where(eq(userGamingAccount.linkId, linkId));
        return linkId === ahead
          ? { ok: true, data: { appliedRevision: 7 } }
          : { ok: false, error: { code: "NOT_FOUND" } };
      },
    };
    expect(await reconcile(racing)).toEqual({ ...clean, listed: 2, checked: 2 });
    const queued = await intents();
    expect(queued.map(({ desiredState }) => desiredState)).toEqual(["unlinked", "unlinked"]);
  });

  it("does not follow a revision so high that the next ban would overflow", async () => {
    const linkId = await seedLink(await createTestUser());
    await db.delete(gamingSyncIntent);
    const { service, links } = gamingWith([linkId]);
    links.set(linkId, { linkRevision: 2_147_483_647, paused: false });
    expect(await reconcile(service)).toEqual({ ...clean, listed: 1, checked: 1, outdated: 1 });
    expect(await db.select().from(userGamingAccount)).toMatchObject([{ revision: 1 }]);
    await db.update(user).set({ banned: true });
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
