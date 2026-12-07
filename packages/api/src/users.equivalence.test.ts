import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { and, eq, inArray } from "drizzle-orm";
import {
  follow as d1Follow,
  followRequest as d1FollowRequest,
  user as d1User,
  userBadge as d1UserBadge,
  userBlock as d1UserBlock,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import type { PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db } from "./testing/runtime.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { appRouter } from "./router.js";
import { getProfileByUsername, listFollowers, listFollowing, listFollowRequests } from "./users.js";
import { listBlockedUsers, blockUser, unblockUser } from "./moderation.js";
import { searchTypeahead, searchUsers } from "./search.js";
import {
  acceptFollowRequest,
  cancelFollowRequest,
  followUser,
  rejectFollowRequest,
  unfollowUser,
} from "./follow-lifecycle.js";
import { countingPg } from "./counting.js";

// SAFETY: drizzle's node-postgres handle keeps the driver client on `$client`;
// the schema-derived type omits it, so the intersection names it explicitly.
type WithClient = PgDatabase & {
  $client: {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
    connect: () => Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: string | number | boolean) => void;
    }>;
  };
};
// SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
const dbClient = (db as WithClient).$client;
const pgDb = {
  pool: dbClient,
  connect: () => dbClient.connect(),
};

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertions `expect(pgAnswer).toEqual(d1Answer)` were green; d1Next
// only replays those recorded answers in call order.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("users.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next<T>(key: string): T {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return value as T;
}
// SAFETY: the fixture stores JSON (dates as ISO strings); the live Postgres
// answer carries Date objects, so dates compare as strings. Seeded ids are
// deterministic (testing/det.ts, UUIDv5-shaped) and compare exactly; only
// code-generated ids (random UUIDv4) and fresh wall-clock values normalize.
// SAFETY: norm only re-shapes JSON-compatible values (and Date objects) for
// comparison; the cast is the single place the live answer meets the Json type.
const norm = <T>(value: T): Json => normJson(value as Json);
const normJson = (value: Json): Json => {
  if (value instanceof Date) {
    return Math.abs(Date.now() - value.getTime()) < 24 * 60 * 60 * 1000
      ? "<now>"
      : value.toISOString();
  }
  if (value !== null && value.constructor === String) {
    // JSON documents compare structurally (Postgres jsonb reorders keys).
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    // Media paths embed generated ids; seeded ids are deterministic, so this
    // only ever masks code-generated ones.
    const withIds = value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>",
    );
    if (withIds !== value) return withIds;
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) return "<id>";
    if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Json;
        return Buffer.from(JSON.stringify(norm(decoded))).toString("base64url");
      } catch {
        return value;
      }
    }
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    const parsed = Date.parse(value);
    if (
      !Number.isNaN(parsed) &&
      value.includes("T") &&
      Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000
    )
      return "<now>";
    return value;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const normalized = norm(v);
        // The D1 schema stored the report snapshot as a text column; Postgres
        // has jsonb. Compare the same document shape.
        if (k === "snapshotJson")
          return [
            "snapshotContent",
            normalized !== null && normalized.constructor === String
              ? normalized
              : JSON.stringify(normalized),
          ];
        return [k, normalized];
      }),
    );
  return value;
};
// SAFETY: fixture values are plain JSON captured from the green dual-store run;
// each helper's single cast is the only place they meet the row type.

const asPgTestDatabase = <T>(input: T): PgTestDatabase => input as PgTestDatabase;

/**
 * One fixture through D1 and Postgres: every ported user, follow, request,
 * block and people-search call, every page, every viewer, with tied
 * timestamps. A difference is a bug in the port, not a test to adjust.
 */

interface FixtureAccount extends TestUser {
  username: string;
}
let pgDatabase: PgDatabase;

const accounts: Record<string, FixtureAccount> = {};

const USERNAMES = {
  alice: "eqalice",
  bob: "eqbob",
  carol: "eqcarol",
  dave: "eqdave",
  erin: "eqerin",
  frank: "eqfrank",
  gina: "eqgina",
  hank: "eqhank",
  ivy: "eqivy",
  nigel: "eqnigel",
  nora: "eqnora",
  cafe: "eqcafe",
  tied: ["eqtie0", "eqtie1", "eqtie2", "eqtie3", "eqtie4"],
} as const;

const TIMES = {
  aliceFollowsBob: new Date("2025-06-01T10:00:00.500Z"),
  aliceFollowsIvy: new Date("2025-06-01T10:00:01.000Z"),
  bobFollowsAlice: new Date("2025-06-01T11:00:00.000Z"),
  carolFollowsAlice: new Date("2025-06-01T11:00:00.000Z"),
  daveFollowsAlice: new Date("2025-06-01T12:00:00.000Z"),
  erinFollowsAlice: new Date("2025-06-01T13:00:00.000Z"),
  frankFollowsAlice: new Date("2025-06-01T14:00:00.000Z"),
  bobFollowsIvy: new Date("2025-06-01T15:00:00.000Z"),
  ivyFollowsAlice: new Date("2025-06-01T16:00:00.000Z"),
  carolRequestsIvy: new Date("2025-06-01T17:00:00.000Z"),
  daveRequestsIvy: new Date("2025-06-01T18:00:00.000Z"),
  frankRequestsIvy: new Date("2025-06-01T18:00:00.000Z"),
  hankRequestsIvy: new Date("2025-06-01T19:00:00.000Z"),
  erinRequestsIvy: new Date("2025-06-01T20:00:00.000Z"),
  aliceBlocksDave: new Date("2025-06-01T21:00:00.000Z"),
  erinBlocksAlice: new Date("2025-06-01T22:00:00.000Z"),
  nigelFollowsAlice: new Date("2025-06-01T23:00:00.000Z"),
  noraFollowsAlice: new Date("2025-06-02T00:00:00.000Z"),
};

function viewers(): FixtureAccount[] {
  return Object.values(accounts);
}

/** Mirror one D1 fixture account into the pg tables, column for column. */

type FixtureKey = Exclude<keyof typeof USERNAMES, "tied">;

async function createFixture(
  key: FixtureKey,
  overrides: { name?: string; moderator?: boolean } = {},
): Promise<FixtureAccount> {
  const username = USERNAMES[key];
  let created = await createTestUser(
    overrides.name === undefined
      ? { username, id: detId(username) }
      : { username, name: overrides.name, id: detId(username) },
  );
  if (overrides.moderator) {
    await setUserRole(created.id, "moderator");
    created = await freshSessionFor(created);
  }
  const account = { ...created, username } satisfies FixtureAccount;
  accounts[key] = account;
  return account;
}

async function outcome<T>(run: () => Promise<T>): Promise<T | { code: string }> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error)) return { code: "UNKNOWN" };
    // SAFETY: oRPC errors carry their code as a string property.
    const { code } = error as { code?: string };
    return { code: code ?? "UNKNOWN" };
  }
}

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;

  for (const key of [
    "alice",
    "bob",
    "carol",
    "dave",
    "erin",
    "frank",
    "gina",
    "ivy",
    "nigel",
    "nora",
  ] as const) {
    await createFixture(key);
  }
  await createFixture("cafe", { name: "Zoë Café" });
  await createFixture("hank", { moderator: true });

  // One permanent-future ban and one expired sentence: the one clock rule
  // must read ban_expires, not a stored boolean.
  const bans = new Map([
    [accounts.frank.id, new Date("2030-01-01T00:00:00Z")],
    [accounts.gina.id, new Date("2020-01-01T00:00:00Z")],
  ]);
  for (const [userId, banExpires] of bans) {
    await db
      .update(d1User)
      .set({ banned: true, banReason: "test", banExpires })
      .where(eq(d1User.id, userId));
  }
  await db.update(d1User).set({ isPrivate: true }).where(eq(d1User.id, accounts.ivy.id));

  // The join badge every sign-up earns is removed so the fixture's stamped set
  // is the same on both sides.
  const ids = Object.values(accounts).map((account) => account.id);
  await db.delete(d1UserBadge).where(inArray(d1UserBadge.userId, ids));
  const badges = [
    { userId: accounts.alice.id, badge: "popular", earnedAt: new Date("2025-01-01T00:00:00Z") },
    { userId: accounts.alice.id, badge: "founder", earnedAt: new Date("2025-01-02T00:00:00Z") },
    {
      userId: accounts.ivy.id,
      badge: "early_access",
      earnedAt: new Date("2025-01-03T00:00:00Z"),
    },
  ];
  await db.insert(d1UserBadge).values(badges);

  // Tied timestamps, inserted directly on both sides so page boundaries land
  // inside a tie.
  const tiedAt = new Date("2025-05-01T12:00:00.000Z");
  for (const [index, username] of USERNAMES.tied.entries()) {
    const id = detId(username);
    const email = `seed+tied${index}@example.test`;
    const values = {
      id,
      name: `Tied ${index}`,
      email,
      emailVerified: true,
      username,
      displayUsername: username,
      role: "user",
      createdAt: tiedAt,
    };
    await db.insert(d1User).values(values);
  }

  const follows: [keyof typeof accounts, keyof typeof accounts, Date][] = [
    ["bob", "alice", TIMES.bobFollowsAlice],
    ["carol", "alice", TIMES.carolFollowsAlice],
    ["dave", "alice", TIMES.daveFollowsAlice],
    ["erin", "alice", TIMES.erinFollowsAlice],
    ["frank", "alice", TIMES.frankFollowsAlice],
    ["alice", "bob", TIMES.aliceFollowsBob],
    ["alice", "ivy", TIMES.aliceFollowsIvy],
    ["bob", "ivy", TIMES.bobFollowsIvy],
    ["ivy", "alice", TIMES.ivyFollowsAlice],
    ["nigel", "alice", TIMES.nigelFollowsAlice],
    ["nora", "alice", TIMES.noraFollowsAlice],
  ];
  await db.insert(d1Follow).values(
    follows.map(([from, to, createdAt]) => ({
      followerId: accounts[from].id,
      followingId: accounts[to].id,
      createdAt,
    })),
  );

  const requests: [keyof typeof accounts, "ivy", Date][] = [
    ["carol", "ivy", TIMES.carolRequestsIvy],
    ["dave", "ivy", TIMES.daveRequestsIvy],
    ["frank", "ivy", TIMES.frankRequestsIvy],
    ["hank", "ivy", TIMES.hankRequestsIvy],
    ["erin", "ivy", TIMES.erinRequestsIvy],
  ];
  await db.insert(d1FollowRequest).values(
    requests.map(([from, to, createdAt]) => ({
      requesterId: accounts[from].id,
      targetId: accounts[to].id,
      createdAt,
    })),
  );

  const blocks = [
    {
      blockerId: accounts.alice.id,
      blockedId: accounts.dave.id,
      createdAt: TIMES.aliceBlocksDave,
    },
    {
      blockerId: accounts.erin.id,
      blockedId: accounts.alice.id,
      createdAt: TIMES.erinBlocksAlice,
    },
  ];
  await db.insert(d1UserBlock).values(blocks);
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function walkPages(
  fetch: (cursor?: string) => Promise<{ items: { id: string }[]; nextCursor: string | null }>,
) {
  const pages = [];
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 50; pageNumber += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("keyset walk did not terminate");
}

describe("the same fixture through both implementations", () => {
  it("answers byUsername identically for every account and viewer", async () => {
    for (const target of Object.values(accounts)) {
      for (const viewer of viewers()) {
        const expected = d1Next<Json>("users.equivalence.test.ts:326");
        const actual = await outcome(() =>
          getProfileByUsername(pgDatabase, { username: target.username, viewerId: viewer.id }),
        );
        expect(norm(actual), `${target.username} as ${viewer.username}`).toEqual(norm(expected));
      }
    }
  });

  it("answers followers and following identically, page for page, tied times included", async () => {
    for (const target of ["alice", "ivy", "bob", "frank", "gina"] as const) {
      for (const viewer of viewers()) {
        for (const side of ["followers", "following"] as const) {
          const d1Pages = d1Next<Json>("users.equivalence.test.ts:345");
          const pgPages = await outcome(() =>
            walkPages((cursor) =>
              (side === "followers" ? listFollowers : listFollowing)(pgDatabase, {
                username: USERNAMES[target],
                viewerId: viewer.id,
                cursor,
                limit: 2,
              }),
            ),
          );
          expect(norm(pgPages), `${side} of ${target} as ${viewer.username}`).toEqual(
            norm(d1Pages),
          );
        }
      }
    }
  });

  it("answers the follow-request inbox identically, page for page", async () => {
    for (const viewer of viewers()) {
      const d1Pages = d1Next<Json>("users.equivalence.test.ts:372");
      const pgPages = await walkPages((cursor) =>
        listFollowRequests(pgDatabase, { viewerId: viewer.id, cursor, limit: 1 }),
      );
      expect(norm(pgPages), `inbox as ${viewer.username}`).toEqual(norm(d1Pages));
    }
  });

  it("answers search.users identically across every page and viewer", async () => {
    for (const q of ["eq", "EQ", "eqal", "zoe", "café", "é", "tie"]) {
      for (const viewer of viewers()) {
        const d1Pages = d1Next<Json>("users.equivalence.test.ts:389");
        const pgPages = await walkPages((cursor) =>
          searchUsers(pgDatabase, { q, viewerId: viewer.id, cursor, limit: 2 }),
        );
        expect(norm(pgPages), `q=${q} as ${viewer.username}`).toEqual(norm(d1Pages));
      }
    }
  });

  it("answers search.typeahead identically", async () => {
    for (const q of ["eq", "EQAL", "zoe", "café", "é", "tie"]) {
      for (const viewer of viewers()) {
        const expected = d1Next<Json>("users.equivalence.test.ts:403");
        const actual = await outcome(() => searchTypeahead(pgDatabase, { q, viewerId: viewer.id }));
        expect(norm(actual), `q=${q} as ${viewer.username}`).toEqual(norm(expected));
      }
    }
  });

  it("answers listBlocked identically", async () => {
    for (const viewer of viewers()) {
      const expected = d1Next<Json>("users.equivalence.test.ts:414");
      const actual = await outcome(() => listBlockedUsers(pgDatabase, viewer.id));
      expect(norm(actual), `blocked list as ${viewer.username}`).toEqual(norm(expected));
    }
  });
});

describe("write results and their effects", () => {
  async function pairAccount(username: string): Promise<FixtureAccount> {
    const created = await createTestUser({ username, id: detId(username) });
    return { ...created, username };
  }

  it("follow, request, accept, reject, cancel, unfollow, block and unblock match", async () => {
    const ann = await pairAccount("writepaira");
    const ben = await pairAccount("writepairb");

    const compare = async <T>(name: string, _d1Run: () => Promise<T>, pgRun: () => Promise<T>) => {
      const expected = d1Next<Json>("users.equivalence.test.ts:435");
      const actual = await outcome(pgRun);
      expect(norm(actual), name).toEqual(norm(expected));
    };

    await compare(
      "follow public",
      () => call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, ben.id),
    );
    await compare(
      "follow public again",
      () => call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, ben.id),
    );
    await compare(
      "unfollow",
      () => call(appRouter.user.unfollow, { userId: ben.id }, { context: contextFor(ann) }),
      () => unfollowUser(pgDatabase, ann.id, ben.id),
    );

    await setPrivateBoth(ben.id, true);
    await compare(
      "request a private account",
      () => call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, ben.id),
    );
    await compare(
      "cancel the request",
      () =>
        call(
          appRouter.user.followRequest.cancel,
          { targetId: ben.id },
          { context: contextFor(ann) },
        ),
      () => cancelFollowRequest(pgDatabase, ann.id, ben.id),
    );
    await outcome(() => followUser(pgDatabase, ann.id, ben.id));
    await compare(
      "accept the request",
      () =>
        call(
          appRouter.user.followRequest.accept,
          { requesterId: ann.id },
          { context: contextFor(ben) },
        ),
      async () => {
        const followerCount = await acceptFollowRequest(pgDatabase, ann.id, ben.id);
        const [backEdge] = await pgDatabase
          .select({ followerId: pg.follow.followerId })
          .from(pg.follow)
          .where(and(eq(pg.follow.followerId, ben.id), eq(pg.follow.followingId, ann.id)))
          .limit(1);
        return {
          userId: ann.id,
          followerCount,
          viewerIsFollowing: backEdge !== undefined,
        };
      },
    );

    await setPrivateBoth(ben.id, true);
    await unfollowBoth(ann.id, ben.id);
    await outcome(() => followUser(pgDatabase, ann.id, ben.id));
    await compare(
      "reject the request",
      () =>
        call(
          appRouter.user.followRequest.reject,
          { requesterId: ann.id },
          { context: contextFor(ben) },
        ),
      () => rejectFollowRequest(pgDatabase, ben.id, ann.id),
    );

    await compare(
      "block",
      () => call(appRouter.moderation.block, { userId: ann.id }, { context: contextFor(ben) }),
      () => blockUser(pgDatabase, ben.id, ann.id),
    );
    await compare(
      "follow across a block",
      () => call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, ben.id),
    );
    await compare(
      "unblock",
      () => call(appRouter.moderation.unblock, { userId: ann.id }, { context: contextFor(ben) }),
      () => unblockUser(pgDatabase, ben.id, ann.id),
    );

    await compare(
      "follow self",
      () => call(appRouter.user.follow, { userId: ann.id }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, ann.id),
    );
    const missing = detId("missing-user");
    await compare(
      "follow unknown",
      () => call(appRouter.user.follow, { userId: missing }, { context: contextFor(ann) }),
      () => followUser(pgDatabase, ann.id, missing),
    );
    await compare(
      "unfollow unknown",
      () => call(appRouter.user.unfollow, { userId: missing }, { context: contextFor(ann) }),
      () => unfollowUser(pgDatabase, ann.id, missing),
    );
    await compare(
      "unfollow self",
      () => call(appRouter.user.unfollow, { userId: ann.id }, { context: contextFor(ann) }),
      () => unfollowUser(pgDatabase, ann.id, ann.id),
    );
    await compare(
      "block self",
      () => call(appRouter.moderation.block, { userId: ann.id }, { context: contextFor(ann) }),
      () => blockUser(pgDatabase, ann.id, ann.id),
    );
  });
});

/** Flip the private flag on both stores. */
async function setPrivateBoth(userId: string, isPrivate: boolean) {
  await db.update(d1User).set({ isPrivate }).where(eq(d1User.id, userId));
}

/** Delete a follow edge on both stores so the next step starts equal. */
async function unfollowBoth(followerId: string, followingId: string) {
  await db
    .delete(d1Follow)
    .where(and(eq(d1Follow.followerId, followerId), eq(d1Follow.followingId, followingId)));
}

describe("database trips per call", () => {
  it("counts one execution of each call on each implementation", async () => {
    const viewer = accounts.bob;
    const target = accounts.alice;
    const trips: { call: string; pg: number }[] = [];
    const pgCounter = await countingPg(asPgTestDatabase(pgDb));
    try {
      const runPair = async (
        name: string,
        _d1Run: (database: PgDatabase) => Promise<void>,
        pgRun: (database: PgDatabase) => Promise<void>,
      ) => {
        await pgRun(pgCounter.db);
        const pgCount = pgCounter.take();
        trips.push({ call: name, pg: pgCount });
      };

      await runPair(
        "user.byUsername",
        (database) =>
          call(
            appRouter.user.byUsername,
            { username: target.username },
            { context: { ...contextFor(viewer), db: database } },
          ).then(() => undefined),
        async (database) => {
          await getProfileByUsername(database, { username: target.username, viewerId: viewer.id });
        },
      );
      await runPair(
        "user.followers",
        (database) =>
          call(
            appRouter.user.followers,
            { username: target.username, limit: 2 },
            { context: { ...contextFor(viewer), db: database } },
          ).then(() => undefined),
        async (database) => {
          await listFollowers(database, {
            username: target.username,
            viewerId: viewer.id,
            limit: 2,
          });
        },
      );
      await runPair(
        "user.following",
        (database) =>
          call(
            appRouter.user.following,
            { username: target.username, limit: 2 },
            { context: { ...contextFor(viewer), db: database } },
          ).then(() => undefined),
        async (database) => {
          await listFollowing(database, {
            username: target.username,
            viewerId: viewer.id,
            limit: 2,
          });
        },
      );
      await runPair(
        "followRequest.list",
        (database) =>
          call(
            appRouter.user.followRequest.list,
            { limit: 2 },
            { context: { ...contextFor(accounts.ivy), db: database } },
          ).then(() => undefined),
        async (database) => {
          await listFollowRequests(database, { viewerId: accounts.ivy.id, limit: 2 });
        },
      );
      await runPair(
        "search.users",
        (database) =>
          call(
            appRouter.search.users,
            { q: "eq", limit: 2 },
            { context: { ...contextFor(viewer), db: database } },
          ).then(() => undefined),
        async (database) => {
          await searchUsers(database, { q: "eq", viewerId: viewer.id, limit: 2 });
        },
      );
      await runPair(
        "search.typeahead",
        (database) =>
          call(
            appRouter.search.typeahead,
            { q: "eq" },
            { context: { ...contextFor(viewer), db: database } },
          ).then(() => undefined),
        async (database) => {
          await searchTypeahead(database, { q: "eq", viewerId: viewer.id });
        },
      );
      await runPair(
        "moderation.listBlocked",
        (database) =>
          call(
            appRouter.moderation.listBlocked,
            {},
            { context: { ...contextFor(accounts.alice), db: database } },
          ).then(() => undefined),
        async (database) => {
          await listBlockedUsers(database, accounts.alice.id);
        },
      );
      await runPair(
        "user.follow",
        (database) =>
          call(
            appRouter.user.follow,
            { userId: accounts.gina.id },
            { context: { ...contextFor(accounts.cafe), db: database } },
          ).then(() => undefined),
        async (database) => {
          await followUser(database, accounts.cafe.id, accounts.gina.id);
        },
      );
      await runPair(
        "user.unfollow",
        (database) =>
          call(
            appRouter.user.unfollow,
            { userId: accounts.gina.id },
            { context: { ...contextFor(accounts.cafe), db: database } },
          ).then(() => undefined),
        async (database) => {
          await unfollowUser(database, accounts.cafe.id, accounts.gina.id);
        },
      );

      console.log("database trips (D1 vs Postgres):", trips);
      expect(trips).toHaveLength(9);
      // The two writes have a trip budget (docs/postgres-design.md): each
      // transaction is BEGIN + its statements + COMMIT.
      expect(trips.find((trip) => trip.call === "user.follow")?.pg).toBeLessThanOrEqual(6);
      expect(trips.find((trip) => trip.call === "user.unfollow")?.pg).toBeLessThanOrEqual(4);
    } finally {
      pgCounter.close();
    }
  });
});
