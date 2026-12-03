import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import {
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
  publicUserColumns,
  userCardColumns,
} from "./users.js";
import { searchTypeahead, searchUsers } from "./search.js";
import {
  effectivelyBanned,
  invisibleAuthor,
  invisibleUser,
  privatePostHidden,
  privateUserHidden,
  visibleUser,
} from "./visibility.js";

/**
 * The visibility builders, exercised against real rows: a ban in force, an
 * expired sentence, a permanent ban, both block directions, a private account
 * with and without an approved follower, and a NULL viewer. Every D1
 * `visibility-sql` case is one assertion here; the exact SQL text is not
 * pinned because the pg shape is the predicate's behaviour, not its layout.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;
interface VisibilityIds {
  viewer: string;
  active: string;
  expired: string;
  permanent: string;
  blocked: string;
  blocker: string;
  privateAccount: string;
  follower: string;
  stranger: string;
  staleBan: string;
  nullBan: string;
  banHub: string;
}

let ids: VisibilityIds;

async function insertUser(fields: Partial<typeof pg.user.$inferInsert> = {}): Promise<string> {
  const id = randomUUID();
  await db.insert(pg.user).values({
    id,
    name: "Visibility Fixture",
    email: `vis+${id}@example.test`,
    emailVerified: true,
    username: `v${id.replaceAll("-", "").slice(0, 10)}`,
    role: "user",
    ...fields,
  });
  return id;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);

  ids = {
    viewer: await insertUser(),
    active: await insertUser({
      username: "zzbanactive",
      banned: true,
      banReason: "spam",
      banExpires: new Date("2030-01-01T00:00:00Z"),
    }),
    expired: await insertUser({
      username: "zzbanexpired",
      banned: true,
      banReason: "old",
      banExpires: new Date("2020-01-01T00:00:00Z"),
    }),
    permanent: await insertUser({
      username: "zzbanpermanent",
      banned: true,
      banReason: "gone",
      banExpires: null,
    }),
    blocked: await insertUser(),
    blocker: await insertUser(),
    privateAccount: await insertUser({ isPrivate: true }),
    follower: await insertUser(),
    stranger: await insertUser(),
    // The other ban shapes a database can hold: a stale expiry with
    // banned=false (visible), and banned = NULL (D1 hides it from lists).
    staleBan: await insertUser({
      username: "zzbanstale",
      banned: false,
      banExpires: new Date("2020-01-01T00:00:00Z"),
    }),
    nullBan: await insertUser({ username: "zzbannull", banned: null, banExpires: null }),
    banHub: await insertUser({ username: "zzhub" }),
  };

  await db.insert(pg.userBlock).values([
    { blockerId: ids.viewer, blockedId: ids.blocked },
    { blockerId: ids.blocker, blockedId: ids.viewer },
  ]);
  await db.insert(pg.follow).values({
    followerId: ids.follower,
    followingId: ids.privateAccount,
  });

  const banViewers = [ids.active, ids.expired, ids.permanent, ids.staleBan, ids.nullBan];
  await db
    .insert(pg.follow)
    .values(banViewers.map((followerId) => ({ followerId, followingId: ids.banHub })));
  await db
    .insert(pg.follow)
    .values(banViewers.map((followingId) => ({ followerId: ids.banHub, followingId })));
  await db
    .insert(pg.followRequest)
    .values(banViewers.map((requesterId) => ({ requesterId, targetId: ids.banHub })));

  await db.insert(pg.post).values([
    { id: randomUUID(), authorId: ids.active, content: "banned author" },
    { id: randomUUID(), authorId: ids.expired, content: "expired author" },
    { id: randomUUID(), authorId: ids.blocked, content: "blocked author" },
    { id: randomUUID(), authorId: ids.privateAccount, content: "private author" },
    {
      id: randomUUID(),
      authorId: ids.viewer,
      content: "viewer's own private post",
      isPrivate: true,
    },
    {
      id: randomUUID(),
      authorId: ids.privateAccount,
      content: "followers-only post",
      isPrivate: true,
    },
  ]);
});

afterAll(async () => {
  await pgDb.drop();
});

describe("the visibility predicate", () => {
  it("effectivelyBanned reads ban_expires on the database clock", async () => {
    const rows = await db
      .select({ id: pg.user.id, banned: effectivelyBanned })
      .from(pg.user)
      .then((result) => new Map(result.map((row) => [row.id, row.banned])));

    expect(rows.get(ids.active)).toBe(true);
    expect(rows.get(ids.permanent)).toBe(true);
    expect(rows.get(ids.expired)).toBe(false);
    expect(rows.get(ids.viewer)).toBe(false);
  });

  it("invisibleUser hides both block directions and nothing else", async () => {
    const rows = await db
      .select({ id: pg.user.id, hidden: invisibleUser(ids.viewer) })
      .from(pg.user)
      .then((result) => new Map(result.map((row) => [row.id, row.hidden])));

    expect(rows.get(ids.blocked)).toBe(true);
    expect(rows.get(ids.blocker)).toBe(true);
    expect(rows.get(ids.stranger)).toBe(false);
    expect(rows.get(ids.active)).toBe(false);
  });

  it("a NULL viewer has no blocks, exactly like D1", async () => {
    const rows = await db.select({ id: pg.user.id, hidden: invisibleUser(null) }).from(pg.user);
    expect(rows.every((row) => row.hidden === false)).toBe(true);
  });

  it("visibleUser combines the ban and the block", async () => {
    const rows = await db
      .select({ id: pg.user.id, visible: visibleUser(ids.viewer) })
      .from(pg.user)
      .then((result) => new Map(result.map((row) => [row.id, row.visible])));

    expect(rows.get(ids.active)).toBe(false);
    expect(rows.get(ids.permanent)).toBe(false);
    expect(rows.get(ids.expired)).toBe(true);
    expect(rows.get(ids.blocked)).toBe(false);
    expect(rows.get(ids.blocker)).toBe(false);
    expect(rows.get(ids.stranger)).toBe(true);
    // A stale expiry with banned=false is visible. banned = NULL makes the
    // expression SQL NULL: a WHERE treats it as false (hidden), while a
    // selected value crosses as null exactly as it does on D1.
    expect(rows.get(ids.staleBan)).toBe(true);
    expect(rows.get(ids.nullBan)).toBeFalsy();
    const listed = await db.select({ id: pg.user.id }).from(pg.user).where(visibleUser(ids.viewer));
    expect(listed.map((row) => row.id)).not.toContain(ids.nullBan);
  });

  it("privateUserHidden hides a private account from everyone but itself and its followers", async () => {
    async function hiddenFor(viewerId: string | null): Promise<boolean> {
      const [row] = await db
        .select({ hidden: privateUserHidden(viewerId) })
        .from(pg.user)
        .where(eq(pg.user.id, ids.privateAccount));
      return row.hidden;
    }

    expect(await hiddenFor(ids.stranger)).toBe(true);
    expect(await hiddenFor(ids.follower)).toBe(false);
    expect(await hiddenFor(ids.privateAccount)).toBe(false);
    expect(await hiddenFor(null)).toBe(true);
  });

  it("invisibleAuthor hides a banned, blocked or blocking author; a NULL viewer only the banned", async () => {
    async function authorsHidden(viewerId: string | null) {
      const rows = await db
        .select({ authorId: pg.post.authorId, hidden: invisibleAuthor(viewerId) })
        .from(pg.post)
        .innerJoin(pg.user, eq(pg.user.id, pg.post.authorId));
      const hidden = new Set(rows.filter((row) => row.hidden).map((row) => row.authorId));
      return hidden;
    }

    const signedIn = await authorsHidden(ids.viewer);
    expect(signedIn.has(ids.active)).toBe(true);
    expect(signedIn.has(ids.expired)).toBe(false);
    expect(signedIn.has(ids.blocked)).toBe(true);
    expect(signedIn.has(ids.privateAccount)).toBe(false);

    const anonymous = await authorsHidden(null);
    expect(anonymous.has(ids.active)).toBe(true);
    expect(anonymous.has(ids.blocked)).toBe(false);
  });

  it("privatePostHidden covers the post flag and the author's account", async () => {
    async function hiddenPostIds(viewerId: string | null) {
      const rows = await db
        .select({ id: pg.post.id, hidden: privatePostHidden(viewerId) })
        .from(pg.post)
        .innerJoin(pg.user, eq(pg.user.id, pg.post.authorId));
      return new Set(rows.filter((row) => row.hidden).map((row) => row.id));
    }

    const stranger = await hiddenPostIds(ids.stranger);
    expect(stranger.size).toBe(3); // both private-author posts plus the viewer's private post
    expect((await hiddenPostIds(ids.follower)).size).toBe(1); // only the other account's private post
    expect((await hiddenPostIds(ids.viewer)).size).toBe(2); // the private account they don't follow
    expect((await hiddenPostIds(null)).size).toBe(3); // no anonymous follower exists
  });
});

it("applies all five ban shapes the same way on every people filter", async () => {
  const viewer = ids.stranger;
  const visibleBanIds = [ids.expired, ids.staleBan].sort();

  const followers = await listFollowers(db, { username: "zzhub", viewerId: viewer });
  expect(followers.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

  const following = await listFollowing(db, { username: "zzhub", viewerId: viewer });
  expect(following.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

  const inbox = await listFollowRequests(db, { viewerId: ids.banHub });
  expect(inbox.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

  const search = await searchUsers(db, { q: "zzban", viewerId: viewer });
  expect(search.items.map((item) => item.id).sort()).toEqual(visibleBanIds);

  const typeahead = await searchTypeahead(db, { q: "zzban", viewerId: viewer });
  expect(typeahead.users.map((item) => item.id).sort()).toEqual(visibleBanIds);

  // The profile filter is the block half only, exactly as D1: all five resolve,
  // and only a ban in force (or permanent) redacts to the stub.
  // `suspended` is the selected ban expression, so banned = NULL crosses as
  // null rather than false; D1's column selection does the same. The list
  // filters above are the hiding rule.
  const expected: [string, boolean | null][] = [
    [ids.active, true],
    [ids.permanent, true],
    [ids.expired, false],
    [ids.staleBan, false],
    [ids.nullBan, null],
  ];
  for (const [id, suspended] of expected) {
    const [row] = await db
      .select({ username: pg.user.username })
      .from(pg.user)
      .where(eq(pg.user.id, id));
    const profile = await getProfileByUsername(db, {
      username: row.username!,
      viewerId: viewer,
    });
    expect(profile.suspended, id).toBe(suspended);
  }
});

describe("the projection key sets", () => {
  it("userCardColumns is exactly the five author-card columns", () => {
    expect(Object.keys(userCardColumns()).sort()).toEqual(
      ["displayUsername", "id", "image", "name", "username"].sort(),
    );
  });

  it("publicUserColumns is exactly the public profile shape — widening it fails here", async () => {
    expect(Object.keys(publicUserColumns).sort()).toEqual(
      [
        "bannerImage",
        "bio",
        "createdAt",
        "displayUsername",
        "id",
        "image",
        "isPrivate",
        "name",
        "username",
      ].sort(),
    );

    const [row] = await db
      .select(publicUserColumns)
      .from(pg.user)
      .where(eq(pg.user.id, ids.viewer));
    expect(Object.keys(row).sort()).toEqual(Object.keys(publicUserColumns).sort());
    expect(row).not.toHaveProperty("email");
    expect(row).not.toHaveProperty("emailVerified");
    expect(row).not.toHaveProperty("twoFactorEnabled");
    expect(row).not.toHaveProperty("lastLoginMethod");
    expect(row).not.toHaveProperty("themePreference");
    expect(row).not.toHaveProperty("localePreference");
    expect(row).not.toHaveProperty("dateOfBirth");
  });
});
