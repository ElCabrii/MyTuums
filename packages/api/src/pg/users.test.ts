import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { FOLLOW_PAGE_SIZE } from "../constants.js";
import {
  acceptRequestAndReport,
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
} from "./users.js";
import { searchUsers } from "./search.js";
import { listBlockedUsers } from "./moderation.js";

/**
 * The remaining D1 cases for the user surface that the equivalence fixture
 * does not reach on its own: handle bounds, case folding, cursor refusals,
 * unknown handles, and the two page walks with more rows than one page.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function insertUser(
  username: string,
  fields: Partial<typeof pg.user.$inferInsert> = {},
): Promise<string> {
  const id = randomUUID();
  await db.insert(pg.user).values({
    id,
    name: "User Fixture",
    email: `users+${id}@example.test`,
    emailVerified: true,
    username,
    role: "user",
    ...fields,
  });
  return id;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});
afterAll(async () => {
  await pgDb.drop();
});

it("resolves a handle case-insensitively and returns the canonical lowercase handle", async () => {
  const id = await insertUser("AlexMercer");
  const viewer = await insertUser("viewerone");

  const byMixed = await getProfileByUsername(db, { username: "AlexMercer", viewerId: viewer });
  const byLower = await getProfileByUsername(db, { username: "alexmercer", viewerId: viewer });

  expect(byMixed.id).toBe(id);
  expect(byLower.id).toBe(id);
  expect(byMixed.username).toBe("alexmercer");
  expect(byMixed.displayUsername).toBe("alexmercer");
});

it("rejects handles shorter than the account-rule minimum and longer than the maximum", async () => {
  const viewer = await insertUser("viewertwo");

  await expect(
    getProfileByUsername(db, { username: "ab", viewerId: viewer }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    getProfileByUsername(db, { username: "a".repeat(21), viewerId: viewer }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  // The boundary lengths are valid lengths: not found is the answer, not a
  // refusal, or the check is off by one.
  await expect(
    getProfileByUsername(db, { username: "abc", viewerId: viewer }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("answers an unknown handle and an unknown graph with NOT_FOUND", async () => {
  const viewer = await insertUser("viewerthree");
  await expect(
    getProfileByUsername(db, { username: "nosuchhandleatall", viewerId: viewer }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    listFollowers(db, { username: "nobodyusesthishandle", viewerId: viewer }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    listFollowing(db, { username: "nobodyusesthishandle", viewerId: viewer }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("refuses a malformed cursor on every ported list", async () => {
  const viewer = await insertUser("viewerfour");
  const hub = await insertUser("cursorhub");

  await expect(
    listFollowers(db, { username: "cursorhub", viewerId: viewer, cursor: "garbage" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    listFollowing(db, { username: "cursorhub", viewerId: viewer, cursor: "garbage" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(listFollowRequests(db, { viewerId: hub, cursor: "garbage" })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    searchUsers(db, { q: "cursor", viewerId: viewer, cursor: "garbage" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("walks a user search across pages with tied timestamps exactly once", async () => {
  const viewer = await insertUser("tiedviewer");
  const tiedAt = new Date("2025-06-01T12:00:00.000Z");
  const tag = `tiedwalk${randomUUID().slice(0, 6)}`;
  for (let index = 0; index < FOLLOW_PAGE_SIZE + 5; index += 1) {
    await insertUser(`${tag}${index}`, { createdAt: tiedAt });
  }

  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await searchUsers(db, { q: tag, viewerId: viewer, cursor, limit: 10 });
    seen.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 20) throw new Error("search.users walk did not terminate");
  } while (cursor);

  expect(seen).toHaveLength(FOLLOW_PAGE_SIZE + 5);
  expect(new Set(seen).size).toBe(FOLLOW_PAGE_SIZE + 5);
}, 30_000);

it("walks the follow-request inbox in order across shared timestamps", async () => {
  const target = await insertUser("inboxtarget", { isPrivate: true });
  const times = [3_000, 3_000, 2_000, 2_000, 1_000, 1_000, 500];
  const requesters: { id: string; at: number }[] = [];
  for (const at of times) {
    const requester = await insertUser(`inbox${randomUUID().slice(0, 8)}`);
    await db.insert(pg.followRequest).values({
      requesterId: requester,
      targetId: target,
      createdAt: new Date(at),
    });
    requesters.push({ id: requester, at });
  }
  const expected = [...requesters]
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((requester) => requester.id);

  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await listFollowRequests(db, { viewerId: target, cursor, limit: 2 });
    seen.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    if (seen.length > times.length) throw new Error("inbox walk looped");
  } while (cursor);

  expect(seen).toEqual(expected);
  expect(new Set(seen).size).toBe(times.length);
});

it("reports the acceptor's own back-edge when accepting a request", async () => {
  const target = await insertUser("backtarget", { isPrivate: true });
  const requester = await insertUser("backrequester");
  await db.insert(pg.followRequest).values({ requesterId: requester, targetId: target });

  const result = await acceptRequestAndReport(db, { requesterId: requester, targetId: target });
  expect(result).toEqual({ userId: requester, followerCount: 1, viewerIsFollowing: false });

  // When the acceptor already follows the requester, the profile-shaped flag
  // reports that back edge.
  const other = await insertUser("backother", { isPrivate: true });
  const otherRequester = await insertUser("backotherreq");
  await db.insert(pg.follow).values({ followerId: other, followingId: otherRequester });
  await db.insert(pg.followRequest).values({ requesterId: otherRequester, targetId: other });
  expect(
    await acceptRequestAndReport(db, { requesterId: otherRequester, targetId: other }),
  ).toEqual({ userId: otherRequester, followerCount: 1, viewerIsFollowing: true });
});

it("shows a banned requester's row to nobody and keeps the inbox viewer-keyed", async () => {
  const target = await insertUser("inboxowner", { isPrivate: true });
  const banned = await insertUser("inboxbanned", {
    banned: true,
    banReason: "spam",
    banExpires: new Date("2030-01-01T00:00:00Z"),
  });
  const visible = await insertUser("inboxvisible");
  const stranger = await insertUser("inboxstranger");
  await db.insert(pg.followRequest).values([
    { requesterId: banned, targetId: target },
    { requesterId: visible, targetId: target },
  ]);

  const [page] = await Promise.all([listFollowRequests(db, { viewerId: target })]);
  expect(page.items.map((item) => item.id)).toEqual([visible]);
  const strangerPage = await listFollowRequests(db, { viewerId: stranger });
  expect(strangerPage).toEqual({ items: [], nextCursor: null });
  // The request rows are untouched: this is a read filter, not a delete.
  const remaining = await db
    .select({ requesterId: pg.followRequest.requesterId })
    .from(pg.followRequest)
    .where(eq(pg.followRequest.targetId, target));
  expect(remaining).toHaveLength(2);
});

it("does not list a blocked member and does list a banned one on the blocked list", async () => {
  const viewer = await insertUser("blockviewer");
  const blocked = await insertUser("blocktarget");
  const banned = await insertUser("blockbanned", {
    banned: true,
    banReason: "spam",
    banExpires: null,
  });
  await db.insert(pg.userBlock).values([
    { blockerId: viewer, blockedId: blocked },
    { blockerId: viewer, blockedId: banned },
  ]);

  const { items } = await listBlockedUsers(db, viewer);
  expect(items.map((item) => item.id).sort()).toEqual([blocked, banned].sort());
  expect(Object.keys(items[0])).not.toContain("email");
});

it("keeps the request row when the target switches public, and removes it on approval", async () => {
  const target = await insertUser("switchtarget", { isPrivate: true });
  const requester = await insertUser("switchrequester");
  await db.insert(pg.followRequest).values({ requesterId: requester, targetId: target });

  await db.update(pg.user).set({ isPrivate: false }).where(eq(pg.user.id, target));
  expect(
    await db
      .select({ requesterId: pg.followRequest.requesterId })
      .from(pg.followRequest)
      .where(
        and(eq(pg.followRequest.requesterId, requester), eq(pg.followRequest.targetId, target)),
      ),
  ).toHaveLength(1);

  await acceptRequestAndReport(db, { requesterId: requester, targetId: target });
  expect(
    await db.select().from(pg.followRequest).where(eq(pg.followRequest.targetId, target)),
  ).toHaveLength(0);
  expect(await db.select().from(pg.follow).where(eq(pg.follow.followingId, target))).toHaveLength(
    1,
  );
});

it("treats a NUL or over-length query as no results", async () => {
  const viewer = await insertUser("boundviewer");
  const [row] = await db.select({ id: pg.user.id }).from(pg.user).where(eq(pg.user.id, viewer));
  expect(row?.id).toBe(viewer);

  // A NUL query matches nothing; it never reaches SQL.
  expect(await searchUsers(db, { q: "ali\u0000ce", viewerId: viewer })).toEqual({
    items: [],
    nextCursor: null,
  });
  expect(await searchUsers(db, { q: "x".repeat(200), viewerId: viewer })).toEqual({
    items: [],
    nextCursor: null,
  });
});
