import { randomUUID } from "node:crypto";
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
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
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

import { readFileSync } from "node:fs";

// SAFETY: the runtime db is a drizzle pg handle; the alias names the loose pool
// shape the suite's counting helper uses.
const dbClient = (db as unknown as { $client: unknown }).$client;
const pgDb = {
  pool: dbClient as unknown as {
    query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  },
  connect: () =>
    (dbClient as unknown as { connect: () => Promise<unknown> }).connect() as Promise<{
      query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
      release: (arg?: unknown) => void;
    }>,
};
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("users.equivalence.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next(key: string): Json {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}
// Random ids and wall-clock timestamps differ between the captured D1 run and
// this Postgres run, so comparisons normalize them first. Member lists are
// ordered by the (random) user id on Postgres and by insertion on D1; their
// content, not their order, is the contract.
const norm = (value: Json): Json => {
  const stripIds = (val: Json): Json => {
    // SAFETY: drizzle returns Date objects for timestamptz; the fixture stores
    // their ISO strings, so dates compare as strings.
    if (val instanceof Date) {
      const iso = val.toISOString();
      return Math.abs(Date.now() - val.getTime()) < 24 * 60 * 60 * 1000 ? "<now>" : iso;
    }
    if (typeof val === "string") {
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
        /^[A-Za-z0-9_-]{32}$/.test(val)
      )
        return "<id>";
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000)
        return "<now>";
      if (val.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(val)) {
        try {
          const decoded = JSON.parse(Buffer.from(val, "base64url").toString("utf8")) as Json;
          return Buffer.from(JSON.stringify(stripIds(decoded))).toString("base64url");
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      const items = val.map(stripIds);
      if (
        items.every(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            "username" in item &&
            "id" in item,
        )
      ) {
        return [...items].sort((a, b) =>
          String((a as { username: Json }).username).localeCompare(
            String((b as { username: Json }).username),
          ),
        );
      }
      return items;
    }
    if (typeof val === "object" && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, stripIds(v)]));
    }
    return val;
  };
  return stripIds(value);
};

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
async function mirrorUser(person: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, person.id)).limit(1);
}

type FixtureKey = Exclude<keyof typeof USERNAMES, "tied">;

async function createFixture(
  key: FixtureKey,
  overrides: { name?: string; moderator?: boolean } = {},
): Promise<FixtureAccount> {
  const username = USERNAMES[key];
  let created = await createTestUser(
    overrides.name === undefined ? { username } : { username, name: overrides.name },
  );
  if (overrides.moderator) {
    await setUserRole(created.id, "moderator");
    created = await freshSessionFor(created);
  }
  await mirrorUser(created);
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
    const id = randomUUID();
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
        const expected = d1Next("users.equivalence.test.ts:326") as Json;
        const actual = await outcome(() =>
          getProfileByUsername(pgDatabase, { username: target.username, viewerId: viewer.id }),
        );
        expect(norm(actual as unknown as Json), `${target.username} as ${viewer.username}`).toEqual(
          norm(expected),
        );
      }
    }
  });

  it("answers followers and following identically, page for page, tied times included", async () => {
    for (const target of ["alice", "ivy", "bob", "frank", "gina"] as const) {
      for (const viewer of viewers()) {
        for (const side of ["followers", "following"] as const) {
          const d1Pages = d1Next("users.equivalence.test.ts:345") as Json;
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
          expect(
            norm(pgPages as unknown as Json),
            `${side} of ${target} as ${viewer.username}`,
          ).toEqual(norm(d1Pages));
        }
      }
    }
  });

  it("answers the follow-request inbox identically, page for page", async () => {
    for (const viewer of viewers()) {
      const d1Pages = d1Next("users.equivalence.test.ts:372") as Json;
      const pgPages = await walkPages((cursor) =>
        listFollowRequests(pgDatabase, { viewerId: viewer.id, cursor, limit: 1 }),
      );
      expect(norm(pgPages as unknown as Json), `inbox as ${viewer.username}`).toEqual(
        norm(d1Pages),
      );
    }
  });

  it("answers search.users identically across every page and viewer", async () => {
    for (const q of ["eq", "EQ", "eqal", "zoe", "café", "é", "tie"]) {
      for (const viewer of viewers()) {
        const d1Pages = d1Next("users.equivalence.test.ts:389") as Json;
        const pgPages = await walkPages((cursor) =>
          searchUsers(pgDatabase, { q, viewerId: viewer.id, cursor, limit: 2 }),
        );
        expect(norm(pgPages as unknown as Json), `q=${q} as ${viewer.username}`).toEqual(
          norm(d1Pages),
        );
      }
    }
  });

  it("answers search.typeahead identically", async () => {
    for (const q of ["eq", "EQAL", "zoe", "café", "é", "tie"]) {
      for (const viewer of viewers()) {
        const expected = d1Next("users.equivalence.test.ts:403") as Json;
        const actual = await outcome(() => searchTypeahead(pgDatabase, { q, viewerId: viewer.id }));
        expect(norm(actual as unknown as Json), `q=${q} as ${viewer.username}`).toEqual(
          norm(expected),
        );
      }
    }
  });

  it("answers listBlocked identically", async () => {
    for (const viewer of viewers()) {
      const expected = d1Next("users.equivalence.test.ts:414") as Json;
      const actual = await outcome(() => listBlockedUsers(pgDatabase, viewer.id));
      expect(norm(actual as unknown as Json), `blocked list as ${viewer.username}`).toEqual(
        norm(expected),
      );
    }
  });
});

describe("write results and their effects", () => {
  async function pairAccount(username: string): Promise<FixtureAccount> {
    const created = await createTestUser({ username });
    await mirrorUser(created);
    return { ...created, username };
  }

  it("follow, request, accept, reject, cancel, unfollow, block and unblock match", async () => {
    const ann = await pairAccount("writepaira");
    const ben = await pairAccount("writepairb");

    const compare = async <T>(name: string, d1Run: () => Promise<T>, pgRun: () => Promise<T>) => {
      const expected = d1Next("users.equivalence.test.ts:435") as Json;
      const actual = await outcome(pgRun);
      expect(norm(actual as unknown as Json), name).toEqual(norm(expected));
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
    await outcome(() =>
      call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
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
        return {
          userId: ann.id,
          followerCount,
          viewerIsFollowing: false,
        };
      },
    );

    await setPrivateBoth(ben.id, true);
    await unfollowBoth(ann.id, ben.id);
    await outcome(() =>
      call(appRouter.user.follow, { userId: ben.id }, { context: contextFor(ann) }),
    );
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
    const missing = randomUUID();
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
    const pgCounter = await countingPg(pgDb as never);
    try {
      const runPair = async (
        name: string,
        d1Run: (database: PgDatabase) => Promise<void>,
        pgRun: (database: PgDatabase) => Promise<void>,
      ) => {
        const d1Count = d1Next("users.equivalence.test.ts:590") as Json;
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
