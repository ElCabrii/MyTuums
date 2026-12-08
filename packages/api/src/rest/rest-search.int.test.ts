import { post, user, userBlock } from "@my-tuums/db/schema";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { auth, closeDb, db, webOrigin, appealToken } from "../testing/runtime.js";
import {
  contextFor,
  createTestUser,
  setUserBan,
  testEmailSender,
  testMessageNotifier,
  testStorage,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createLinkFetchTransport } from "../link-card-node.js";
import { appRouter } from "../router.js";
import { searchPosts, searchTypeahead, searchUsers } from "../search.js";
import { upsertGames, type StagedGameRow } from "../games-sync.js";
import { createRateLimiter, RATE_LIMITS, type RateLimiter } from "../rate-limit.js";
import type { ApiServices, Context } from "../context.js";
import { createRestApp } from "./server.js";
import {
  restErrorSchema,
  searchPostsPageSchema,
  searchTypeaheadSchema,
  searchUsersPageSchema,
} from "./contract.js";

/**
 * The REST search surface end to end at the api boundary (plan 005, search
 * area): contract + shared middleware + handlers over the real `_test`
 * database and the real Better Auth instance. Every response is parsed
 * against its route schema and compared field for field with the search
 * service it wraps, so a dropped, added or mistyped field fails here.
 */

const app = createRestApp();
const linkTransport = createLinkFetchTransport();

let rateLimiter: RateLimiter = createRateLimiter();

function services(): ApiServices {
  return {
    db,
    webOrigin,
    appealToken,
    rateLimiter,
    storage: testStorage,
    videoUploads: null,
    videoJobs: null,
    linkTransport,
    emailSender: testEmailSender,
    messageNotifier: testMessageNotifier,
    writesBlocked: false,
  };
}

const getSession = (headers: Headers): Promise<Context["session"]> =>
  auth.api.getSession({ headers });

async function rest(path: string, testUser?: TestUser): Promise<Response> {
  const headers = new Headers();
  if (testUser) headers.set("cookie", `better-auth.session_token=${testUser.sessionCookie}`);
  return app.fetch(new Request(`https://mytuums.test${path}`, { headers }), {
    services: services(),
    getSession,
    observe: () => undefined,
    requestId: "rest-search-test-request-id",
  });
}

async function restJson(path: string, testUser?: TestUser) {
  const response = await rest(path, testUser);
  // The response body is JSON by construction; the schemas below parse it.
  return { response, body: await response.json() };
}

/** oRPC's wire form: dates become ISO strings exactly as the REST handler writes them. */
function wire<T>(value: T): T {
  // SAFETY: JSON.parse returns exactly the value JSON.stringify serialised, so
  // the generic T survives the round trip with dates written as ISO strings.
  return JSON.parse(JSON.stringify(value)) as T;
}

function uniqueTag(): string {
  return `z${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

async function seedUsers(
  rows: Array<{ username: string; name?: string; createdAt?: Date }>,
): Promise<{ id: string }[]> {
  const inserted: { id: string }[] = [];
  for (const row of rows) {
    const values: typeof user.$inferInsert = {
      id: randomUUID(),
      name: row.name ?? "Seed User",
      email: `seed+${randomUUID()}@example.com`,
      username: row.username,
      displayUsername: row.username,
    };
    if (row.createdAt) values.createdAt = row.createdAt;
    const [created] = await db.insert(user).values(values).returning({ id: user.id });
    inserted.push(created);
  }
  return inserted;
}

async function seedPost(
  authorId: string,
  content: string,
  createdAt: Date,
): Promise<{ id: string }> {
  const [inserted] = await db
    .insert(post)
    .values({ id: randomUUID(), authorId, content, createdAt })
    .returning({ id: post.id });
  return inserted;
}

function seedGame(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
  return {
    slug: `game-${overrides.igdbId}`,
    hashtagKey: `game${overrides.igdbId}`,
    name: `Game ${overrides.igdbId}`,
    summary: null,
    coverMediaPath: null,
    coverImageId: null,
    firstReleaseYear: 2010,
    firstReleaseDate: null,
    hypeCount: 0,
    genres: [],
    platforms: [],
    popularityRank: null,
    ...overrides,
  };
}

const SEARCH_PATHS = [
  "/api/v1/search/typeahead",
  "/api/v1/search/users",
  "/api/v1/search/posts",
] as const;

beforeEach(() => {
  // Each test gets its own search budget, so the 429 test cannot poison the rest.
  rateLimiter = createRateLimiter();
});

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("auth and gates", () => {
  it("answers 401 UNAUTHORIZED on all three routes when signed out", async () => {
    for (const path of SEARCH_PATHS) {
      const { response, body } = await restJson(`${path}?q=alice`);
      expect(response.status).toBe(401);
      expect(restErrorSchema.parse(body).error.code).toBe("UNAUTHORIZED");
    }
  });

  it("answers 403 FORBIDDEN to a banned account on all three routes", async () => {
    const member = await createTestUser();
    await setUserBan(member.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });
    for (const path of SEARCH_PATHS) {
      const { response, body } = await restJson(`${path}?q=alice`, member);
      expect(response.status).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when legal consent is stale", async () => {
    const member = await createTestUser();
    await db.update(user).set({ legalVersion: "2000-01-01" }).where(eq(user.id, member.id));
    for (const path of SEARCH_PATHS) {
      const { response, body } = await restJson(`${path}?q=alice`, member);
      expect(response.status).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });

  it("answers 403 FORBIDDEN when onboarding is incomplete", async () => {
    const member = await createTestUser();
    await db.update(user).set({ dateOfBirth: null }).where(eq(user.id, member.id));
    for (const path of SEARCH_PATHS) {
      const { response, body } = await restJson(`${path}?q=alice`, member);
      expect(response.status).toBe(403);
      expect(restErrorSchema.parse(body).error.code).toBe("FORBIDDEN");
    }
  });
});

describe("REST equals the search service", () => {
  it("typeahead: same users, games and empty posts, schema-valid", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    await seedUsers([
      { username: `${tag}alpha`, createdAt: new Date("2026-01-01T00:00:00.000Z") },
      { username: `${tag}beta`, createdAt: new Date("2026-01-02T00:00:00.000Z") },
    ]);
    await upsertGames(
      db,
      [
        seedGame({
          igdbId: 920_001,
          slug: `${tag}-game`,
          hashtagKey: `${tag}game`,
          name: `${tag} Quest`,
        }),
      ],
      new Date(),
    );

    const { response, body } = await restJson(`/api/v1/search/typeahead?q=${tag}`, viewer);
    expect(response.status).toBe(200);
    expect(searchTypeaheadSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual(wire(await searchTypeahead(db, { q: tag, viewerId: viewer.id })));
  });

  it("users: same page bodies across a cursor walk, schema-valid", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    const base = Date.UTC(2026, 0, 1);
    await seedUsers(
      Array.from({ length: 5 }, (_, i) => ({
        username: `${tag}${i}`,
        createdAt: new Date(base + i * 17),
      })),
    );

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const query = new URLSearchParams({ q: tag, limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await restJson(`/api/v1/search/users?${query.toString()}`, viewer);
      expect(response.status).toBe(200);
      expect(searchUsersPageSchema.safeParse(body).success).toBe(true);
      const parsed = searchUsersPageSchema.parse(body);
      expect(parsed).toEqual(
        wire(await searchUsers(db, { q: tag, limit: 2, cursor, viewerId: viewer.id })),
      );
      seen.push(...parsed.items.map((item) => item.id));
      cursor = parsed.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it("posts: same page bodies across a cursor walk, dates as ISO, gameMentions included", async () => {
    const author = await createTestUser();
    const tag = uniqueTag();
    const base = Date.UTC(2026, 0, 1);
    await upsertGames(
      db,
      [
        seedGame({
          igdbId: 920_002,
          slug: `${tag}-game`,
          hashtagKey: `${tag}game`,
          name: `${tag} Quest`,
        }),
      ],
      new Date(),
    );
    for (let i = 0; i < 5; i += 1) {
      await seedPost(author.id, `${tag} loves #${tag}game`, new Date(base + i * 17));
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const query = new URLSearchParams({ q: tag, limit: "2" });
      if (cursor) query.set("cursor", cursor);
      const { response, body } = await restJson(`/api/v1/search/posts?${query.toString()}`, author);
      expect(response.status).toBe(200);
      expect(searchPostsPageSchema.safeParse(body).success).toBe(true);
      const parsed = searchPostsPageSchema.parse(body);
      expect(parsed).toEqual(
        wire(await searchPosts(db, { q: tag, limit: 2, cursor, viewerId: author.id })),
      );
      expect(parsed.gameMentions).toEqual({ [`${tag}game`]: `${tag}-game` });
      expect(parsed.items.every((item) => item.createdAt.endsWith("Z"))).toBe(true);
      seen.push(...parsed.items.map((item) => item.id));
      cursor = parsed.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });
});

describe("blocked and banned accounts stay hidden", () => {
  async function searchEverything(viewer: TestUser, q: string) {
    return {
      typeahead: searchTypeaheadSchema.parse(
        (await restJson(`/api/v1/search/typeahead?q=${q}`, viewer)).body,
      ),
      users: searchUsersPageSchema.parse(
        (await restJson(`/api/v1/search/users?q=${q}`, viewer)).body,
      ),
      posts: searchPostsPageSchema.parse(
        (await restJson(`/api/v1/search/posts?q=${q}`, viewer)).body,
      ),
    };
  }

  it("hides a blocked author from typeahead, users and posts", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    const author = await createTestUser({ username: `${tag}blocked` });
    const target = await seedPost(author.id, `${tag} visible to nobody`, new Date());
    await db.insert(userBlock).values({ blockerId: viewer.id, blockedId: author.id });

    const results = await searchEverything(viewer, tag);
    expect(results.typeahead.users.map((item) => item.id)).not.toContain(author.id);
    expect(results.users.items.map((item) => item.id)).not.toContain(author.id);
    expect(results.posts.items.map((item) => item.id)).not.toContain(target.id);
  });

  it("hides a banned author from typeahead, users and posts", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    const author = await createTestUser({ username: `${tag}banned` });
    const target = await seedPost(author.id, `${tag} banned content`, new Date());
    await setUserBan(author.id, { reason: "test", expiresAt: new Date(Date.now() + 60_000) });

    const results = await searchEverything(viewer, tag);
    expect(results.typeahead.users.map((item) => item.id)).not.toContain(author.id);
    expect(results.users.items.map((item) => item.id)).not.toContain(author.id);
    expect(results.posts.items.map((item) => item.id)).not.toContain(target.id);
  });
});

describe("NUL input and rate limiting", () => {
  it("answers a NUL in q with empty results, never a 500", async () => {
    const member = await createTestUser();

    const typeahead = await restJson("/api/v1/search/typeahead?q=alice%00", member);
    expect(typeahead.response.status).toBe(200);
    expect(searchTypeaheadSchema.parse(typeahead.body)).toEqual({
      users: [],
      games: [],
      posts: [],
    });

    const users = await restJson("/api/v1/search/users?q=alice%00", member);
    expect(users.response.status).toBe(200);
    expect(searchUsersPageSchema.parse(users.body)).toEqual({ items: [], nextCursor: null });

    const posts = await restJson("/api/v1/search/posts?q=alice%00", member);
    expect(posts.response.status).toBe(200);
    expect(searchPostsPageSchema.parse(posts.body)).toEqual({
      items: [],
      nextCursor: null,
      gameMentions: {},
    });
  });

  it("refuses a NUL in the cursor with 400, not a 500", async () => {
    const member = await createTestUser();
    for (const path of ["/api/v1/search/users", "/api/v1/search/posts"]) {
      const { response, body } = await restJson(`${path}?q=alice&cursor=%00`, member);
      expect(response.status).toBe(400);
      expect(restErrorSchema.parse(body).error.code).toBe("BAD_REQUEST");
    }
  });

  it("answers 429 with retryAfterSeconds once the search budget is spent", async () => {
    const member = await createTestUser();
    for (let i = 0; i < RATE_LIMITS.search.limit; i += 1) {
      const response = await rest(`/api/v1/search/users?q=budget${i}`, member);
      expect(response.status).toBe(200);
    }
    const { response, body } = await restJson("/api/v1/search/users?q=budget", member);
    expect(response.status).toBe(429);
    const parsed = restErrorSchema.parse(body);
    expect(parsed.error.code).toBe("TOO_MANY_REQUESTS");
    const details = z.object({ retryAfterSeconds: z.number() }).parse(parsed.error.details);
    expect(details.retryAfterSeconds).toBeGreaterThan(0);

    // All three search routes share the one search namespace.
    const typeahead = await rest("/api/v1/search/typeahead?q=budget", member);
    expect(typeahead.status).toBe(429);

    // The read tier is a different namespace: a search abuser must not be
    // able to take the feeds down with them.
    const list = await call(appRouter.post.list, {}, { context: contextFor(member, rateLimiter) });
    expect(list.items).toBeDefined();
  });
});
