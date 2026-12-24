import { api } from "./testing/api.js";
import { countingPg } from "./testing/counting.js";
import { closeDb, db, local } from "./testing/runtime.js";
import { randomUUID } from "node:crypto";

import { post, user } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SEARCH_PAGE_SIZE, SEARCH_QUERY_MAX_LENGTH } from "./constants.js";
import { upsertGames } from "./testing/games.js";
import { searchPosts, searchTypeahead, searchUsers } from "./search.js";
import { restRequest } from "./testing/rest.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { followUser } from "./follow-lifecycle.js";

beforeAll(async () => {
  await truncateAll();
});

// testing/harness.ts registers its own beforeEach that gives every test in
// this file a fresh, isolated RateLimiter automatically (see the comment on
// `currentTestRateLimiter` there) — that is what lets the budget-exhaustion
// test below start from a clean slate. Within one `it()`, every call still
// shares that same instance, so the accumulation it relies on works.

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** A user promoted to moderator through the row, re-fetched so the session carries the role (no cookieCache). */
async function moderatorUser() {
  const user = await createTestUser();
  await setUserRole(user.id, "moderator");
  return freshSessionFor(user);
}

/** A tag unique to the calling test, so its queries can't match rows another test seeded. */
function uniqueTag(): string {
  return `z${randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Direct inserts for content-controlled post fixtures — the same idea as
 * `seedPosts` in testing/harness.ts, but with caller-chosen content, which
 * the search services match against (seedPosts' content is hardcoded).
 * `createdAt`/`parentId` are omitted from the insert (rather than passed as
 * `undefined`) when not given, so the column's own defaults apply.
 *
 * Goes through `anonContext.db` — a raw drizzle handle, not a rate-limited
 * procedure call — so this stays unaffected by search now requiring a
 * session (issue #36).
 */
async function seedPostContent(
  authorId: string,
  content: string,
  opts: { createdAt?: Date; parentId?: string } = {},
): Promise<{ id: string; createdAt: Date }> {
  const row: typeof post.$inferInsert = { id: randomUUID(), authorId, content };
  if (opts.parentId) row.parentId = opts.parentId;
  if (opts.createdAt) row.createdAt = opts.createdAt;
  const [inserted] = await anonContext.db
    .insert(post)
    .values(row)
    .returning({ id: post.id, createdAt: post.createdAt });
  return inserted;
}

/** Bulk version of `seedPostContent`, for the pagination fixtures. */
async function seedPostContentMany(
  authorId: string,
  count: number,
  content: string,
  createdAt: Date | ((index: number) => Date),
): Promise<{ id: string; createdAt: Date }[]> {
  const rows: (typeof post.$inferInsert)[] = Array.from({ length: count }, (_, i) => ({
    id: randomUUID(),
    authorId,
    content,
    createdAt: createdAt instanceof Date ? createdAt : createdAt(i),
  }));
  const inserted: { id: string; createdAt: Date }[] = [];
  for (let offset = 0; offset < rows.length; offset += 50) {
    const queries = rows
      .slice(offset, offset + 50)
      .map((row) =>
        anonContext.db
          .insert(post)
          .values(row)
          .returning({ id: post.id, createdAt: post.createdAt }),
      );
    for (const query of queries) inserted.push(...(await query));
  }
  return inserted;
}

/**
 * Direct inserts for user fixtures where `createTestUser` gets in the way —
 * mostly so `createdAt` can be controlled precisely, which sign-up has no way
 * to do at all and the tie-breaking tests need. Columns the search services
 * read are set; the rest are left to defaults, the same way `seedPosts` leaves
 * post columns alone.
 */
async function seedUsers(
  rows: Array<{ username: string; name?: string; createdAt?: Date }>,
): Promise<{ id: string; username: string | null; createdAt: Date }[]> {
  const values: (typeof user.$inferInsert)[] = rows.map((row) => {
    const value: typeof user.$inferInsert = {
      id: randomUUID(),
      name: row.name ?? "Seed User",
      email: `seed+${randomUUID()}@example.com`,
      username: row.username,
      displayUsername: row.username,
    };
    if (row.createdAt) value.createdAt = row.createdAt;
    return value;
  });
  const inserted: { id: string; username: string | null; createdAt: Date }[] = [];
  for (let offset = 0; offset < values.length; offset += 50) {
    const queries = values
      .slice(offset, offset + 50)
      .map((row) =>
        anonContext.db
          .insert(user)
          .values(row)
          .returning({ id: user.id, username: user.username, createdAt: user.createdAt }),
      );
    for (const query of queries) inserted.push(...(await query));
  }
  return inserted;
}

/** Walks user search to exhaustion via `nextCursor`, collecting every id it returns. */
async function walkAllUserPages(q: string, viewer: TestUser, limit?: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page = await searchUsers(db, { q, cursor, viewerId: viewer.id, limit });
    ids.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 500) {
      throw new Error("walkAllUserPages: exceeded 500 pages — pagination looks like it's looping.");
    }
  } while (cursor);

  return ids;
}

/** Walks post search to exhaustion via `nextCursor`, collecting every id it returns. */
async function walkAllPostPages(q: string, viewer: TestUser, limit?: number): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page = await searchPosts(db, { q, cursor, viewerId: viewer.id, limit });
    ids.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 500) {
      throw new Error("walkAllPostPages: exceeded 500 pages — pagination looks like it's looping.");
    }
  } while (cursor);

  return ids;
}

const SEARCH_PATHS = [
  "/api/v1/search/typeahead",
  "/api/v1/search/users",
  "/api/v1/search/posts",
] as const;

describe("search requires authentication", () => {
  it("rejects an anonymous caller on all three routes", async () => {
    for (const path of SEARCH_PATHS) {
      const response = await restRequest(`${path}?q=al`);
      expect(response.status, path).toBe(401);
    }
  });
});

describe("search input validation", () => {
  it("rejects an empty query", async () => {
    const viewer = await createTestUser();
    const response = await restRequest("/api/v1/search/typeahead?q=", {}, viewer);
    expect(response.status).toBe(400);
  });

  it("rejects a whitespace-only query — trimming first is what makes min(1) catch this", async () => {
    const viewer = await createTestUser();
    const response = await restRequest(
      `/api/v1/search/typeahead?q=${encodeURIComponent("   \n\t  ")}`,
      {},
      viewer,
    );
    expect(response.status).toBe(400);
  });

  it("rejects a query one character over SEARCH_QUERY_MAX_LENGTH, and accepts exactly at it", async () => {
    const viewer = await createTestUser();
    const atLimit = await restRequest(
      `/api/v1/search/typeahead?q=${"a".repeat(SEARCH_QUERY_MAX_LENGTH)}`,
      {},
      viewer,
    );
    expect(atLimit.status).toBe(200);
    // SAFETY: a 200 from the typeahead route is the typeahead JSON body.
    const body = (await atLimit.json()) as { users: unknown[] };
    expect(body.users).toEqual([]);

    const overLimit = await restRequest(
      `/api/v1/search/typeahead?q=${"a".repeat(SEARCH_QUERY_MAX_LENGTH + 1)}`,
      {},
      viewer,
    );
    expect(overLimit.status).toBe(400);
  });
});

describe("search.typeahead", () => {
  it("ranks username prefix matches above substring-only matches — even a newer one — and breaks ties deterministically", async () => {
    const viewer = await createTestUser();
    // Direct inserts so the tie-break is fully controlled: alpha and albert
    // share one instant (both prefix matches for "al"); beta matches only
    // via its name (a substring) but is NEWER — ranking must still put it
    // last, or the case expression isn't doing its job.
    const old = new Date("2025-06-01T12:00:00.000Z");
    const newer = new Date("2025-06-02T12:00:00.000Z");
    const seeded = await seedUsers([
      { username: "alpha", name: "Alpha", createdAt: old },
      { username: "albert", name: "Albert", createdAt: old },
      { username: "beta", name: "Alpha Fan", createdAt: newer },
    ]);

    const result = await searchTypeahead(db, { q: "al", viewerId: viewer.id });

    // alpha/albert tie on the timestamp, so the id is the whole tie-break.
    const prefixUsers = [seeded[0], seeded[1]].sort((a, b) => b.id.localeCompare(a.id));
    // `posts` is retained as an empty compatibility field so an older SPA
    // remains safe while the server rolls forward independently; `games` is
    // the issue-#314 widening.
    expect(Object.keys(result)).toEqual(["users", "games", "posts"]);
    expect(result.posts).toEqual([]);
    expect(result.users.map((u) => u.id)).toEqual([...prefixUsers.map((u) => u.id), seeded[2].id]);
  }, 20_000);

  it("caps users at 5 even when more match — the newest five win", async () => {
    const viewer = await createTestUser();
    const seeded = await seedUsers(
      Array.from({ length: 6 }, (_, i) => ({
        username: `cap${i}`,
        createdAt: new Date(Date.UTC(2025, 0, 1, 0, 0, i)),
      })),
    );

    const result = await searchTypeahead(db, { q: "cap", viewerId: viewer.id });

    expect(result.users).toHaveLength(5);
    // cap0 is the oldest — excluded by the cap, not by the filter.
    const expected = seeded.slice(1).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    expect(result.users.map((u) => u.id)).toEqual(expected.map((u) => u.id));
  });

  it("matches case-insensitively — aLice finds the alice username and the Alice name", async () => {
    const alice = await createTestUser({ username: "Alice", name: "Alice" });
    const viewer = await createTestUser();

    const result = await searchTypeahead(db, { q: "aLiCe", viewerId: viewer.id });
    const ids = result.users.map((u) => u.id);

    // She matches on both axes — the prefix match on the normalised username
    // is what ranks her first, ahead of any substring-only matches.
    expect(ids).toContain(alice.id);
    expect(ids[0]).toBe(alice.id);
  });

  it("matches across accents both ways — pokemon finds Zoë, and café finds the cafe username", async () => {
    const viewer = await createTestUser();
    // Her username deliberately cannot match the query: only the accented
    // display name can surface her, and only if the fold ran on the column.
    const [named] = await seedUsers([{ username: "pocketgardener", name: "Zoë" }]);
    // The reverse direction: an accented QUERY must still reach the ASCII,
    // pre-lowercased username column — the JS-side pattern fold that keeps
    // the username prefix arm on its btree index.
    const cafe = await createTestUser({ username: "cafe", name: "Corner Shop" });

    const byPlain = await searchTypeahead(db, { q: "zoe", viewerId: viewer.id });
    expect(byPlain.users.map((u) => u.id)).toContain(named.id);

    const byAccented = await searchTypeahead(db, { q: "café", viewerId: viewer.id });
    expect(byAccented.users.map((u) => u.id)).toContain(cafe.id);

    // The middle of a handle is another arm, which folds the query and not the column.
    const fromTheMiddle = await searchTypeahead(db, { q: "AFÉ", viewerId: viewer.id });
    expect(fromTheMiddle.users.map((u) => u.id)).toEqual([cafe.id]);
  });

  it("treats % in a query as a literal — 100% finds only posts that contain a percent sign", async () => {
    const author = await createTestUser();
    const battery = await seedPostContent(author.id, "battery at 100%");
    await seedPostContent(author.id, "one hundred percent");
    await seedPostContent(author.id, "101 ways to win");

    const byLiteral = await searchPosts(db, { q: "100%", viewerId: author.id });
    expect(byLiteral.items.map((p) => p.id)).toEqual([battery.id]);

    // A bare % must not become a match-everything wildcard either — it finds
    // only content with a literal percent sign in it.
    const byPercent = await searchPosts(db, { q: "%", viewerId: author.id });
    expect(byPercent.items.map((p) => p.id)).toEqual([battery.id]);
  });

  it("excludes replies from post search results, mirroring the global feed", async () => {
    const author = await createTestUser();
    const tag = uniqueTag();
    const root = await seedPostContent(author.id, `${tag} root`);
    await seedPostContent(author.id, `${tag} reply`, { parentId: root.id });

    const posts = await searchPosts(db, { q: tag, viewerId: author.id });
    expect(posts.items.map((p) => p.id)).toEqual([root.id]);
  });

  it("matches post content across accents — pokemon finds a post about Pokémon", async () => {
    const author = await createTestUser();
    const hit = await seedPostContent(author.id, "finally caught them all in Pokémon");
    await seedPostContent(author.id, "unrelated chatter");

    const posts = await searchPosts(db, { q: "pokemon", viewerId: author.id });
    expect(posts.items.map((p) => p.id)).toEqual([hit.id]);
  });
});

describe("search.users", () => {
  it("keyset walk never repeats or skips a row across every page", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    const count = SEARCH_PAGE_SIZE * 2 + 7; // guarantees at least 3 pages at the default page size
    const base = Date.now();
    const seeded = await seedUsers(
      Array.from({ length: count }, (_, i) => ({
        username: `${tag}${i}`,
        createdAt: new Date(base + i * 17),
      })),
    );

    const ids = await walkAllUserPages(tag, viewer);

    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count); // no duplicates
    expect(new Set(ids)).toEqual(new Set(seeded.map((u) => u.id))); // exactly the seeded set
  }, 20_000);

  it("rows sharing a millisecond are still traversed exactly once — the silent-skip hazard posts.int.test.ts pins for posts, here on BetterAuth's text-id tie-break", async () => {
    const viewer = await createTestUser();
    const tag = uniqueTag();
    const tiedAt = new Date("2025-06-01T12:00:00.000Z");
    const tieCount = SEARCH_PAGE_SIZE + 5; // more than a small page, all sharing one createdAt
    const seeded = await seedUsers(
      Array.from({ length: tieCount }, (_, i) => ({
        username: `${tag}${i}`,
        createdAt: tiedAt,
      })),
    );

    // A small explicit limit forces the walk to cross the tied-timestamp
    // boundary several times, which is where a lost fractional-millisecond
    // cursor would silently drop every row in the current window.
    const ids = await walkAllUserPages(tag, viewer, 10);

    expect(ids).toHaveLength(tieCount);
    expect(new Set(ids).size).toBe(tieCount);
    expect(new Set(ids)).toEqual(new Set(seeded.map((u) => u.id)));
  }, 20_000);

  it("items pin the publicUserColumns key set — no email, and no auth-reconnaissance columns", async () => {
    const author = await createTestUser();
    const viewer = await createTestUser();

    const result = await searchUsers(db, { q: author.session.user.username!, viewerId: viewer.id });
    const item = result.items.find((u) => u.id === author.id);

    expect(item).toBeDefined();
    expect(Object.keys(item!).sort()).toEqual(
      [
        "id",
        "name",
        "username",
        "displayUsername",
        "image",
        "bio",
        "bannerImage",
        "createdAt",
        "isPrivate",
        "viewerIsFollowing",
        "hasRequested",
      ].sort(),
    );
    expect(item).not.toHaveProperty("email");
    expect(item).not.toHaveProperty("emailVerified");
    // Reconnaissance, not profile: which accounts a stolen password alone would
    // open, and which provider to phish.
    expect(item).not.toHaveProperty("twoFactorEnabled");
    expect(item).not.toHaveProperty("lastLoginMethod");
    expect(item).not.toHaveProperty("themePreference");
    expect(item).not.toHaveProperty("localePreference");
    expect(item).not.toHaveProperty("dateOfBirth");
  });
});

describe("search.posts", () => {
  it("keyset walk never repeats or skips a row across every page", async () => {
    const author = await createTestUser();
    const tag = uniqueTag();
    const count = SEARCH_PAGE_SIZE * 2 + 7;
    const base = Date.now();
    const seeded = await seedPostContentMany(author.id, count, tag, (i) => new Date(base + i * 17));

    const ids = await walkAllPostPages(tag, author);

    expect(ids).toHaveLength(count);
    expect(new Set(ids).size).toBe(count);
    expect(new Set(ids)).toEqual(new Set(seeded.map((p) => p.id)));
  }, 20_000);

  it("a row inserted mid-walk never duplicates or drops a seeded row — the cursor is a position, not a snapshot", async () => {
    const author = await createTestUser();
    const tag = uniqueTag();
    const count = SEARCH_PAGE_SIZE * 2 + 7;
    const base = Date.now();
    const seeded = await seedPostContentMany(author.id, count, tag, (i) => new Date(base + i * 17));

    // First page at a small limit, then a matching row lands strictly
    // *between* that page's boundary row and the rows the next page will
    // return — the worst case for a cursor that had already walked past
    // this point.
    await searchPosts(db, { q: tag, limit: 10, viewerId: author.id });
    const midWalk = await seedPostContent(author.id, `${tag} mid-walk`, {
      createdAt: new Date(base + (count - 10) * 17 - 8),
    });

    const ids = await walkAllPostPages(tag, author, 10);

    // The mid-walk row sorts inside the not-yet-visited range, so the walk
    // must pick it up without disturbing the seeded rows.
    expect(ids).toHaveLength(count + 1);
    expect(new Set(ids).size).toBe(count + 1);
    expect(new Set(ids)).toEqual(new Set([...seeded.map((p) => p.id), midWalk.id]));
  }, 20_000);

  it("items match post.list's projection exactly — proof both go through postSelection", async () => {
    const author = await createTestUser();
    const tag = uniqueTag();
    const target = await seedPostContent(author.id, `${tag} needle`);
    await seedPostContent(author.id, `${tag} other`);

    const searchResult = await searchPosts(db, { q: tag, viewerId: author.id });
    const listResult = await api.post.list(contextFor(author), { authorId: author.id });
    const searchRow = searchResult.items.find((p) => p.id === target.id);
    const listRow = listResult.items.find((p) => p.id === target.id);

    expect(listRow).toBeDefined();
    expect(searchRow).toEqual(listRow);
  });

  it("finds a tagged post through the `#tag` query a hashtag link issues — case-folded, and not the bare word", async () => {
    // The hashtag tokenizer linkifies `#Tag` to post search with the
    // lowercased, hash-prefixed query `#tag` (apps/web linked-text.tsx) —
    // unless the post batch's gameMentions map resolves the tag, in which
    // case it links to `/games/{slug}` instead (issue #314, Q3; that half's
    // server contract lives in games-mentions.int.test.ts). This pins the
    // search half of the contract: the shared matcher folds the case the client folded,
    // and the `#` keeps posts that merely contain the word out of what is
    // presented as "posts tagged #tag".
    const author = await createTestUser();
    const tag = uniqueTag();
    const tagged = await seedPostContent(author.id, `loving #${tag.toUpperCase()} today`);
    await seedPostContent(author.id, `just saying ${tag} without a hash`);

    const posts = await searchPosts(db, { q: `#${tag}`, viewerId: author.id });
    expect(posts.items.map((p) => p.id)).toEqual([tagged.id]);
  });

  it("a removed post's content is not matchable by a third party, while the feed still shows the stub", async () => {
    const author = await createTestUser();
    const mod = await moderatorUser();
    const stranger = await createTestUser();
    const tag = uniqueTag();
    const removed = await seedPostContent(author.id, `hello ${tag} world`);

    await api.moderation.removePost(contextFor(mod), {
      postId: removed.id,
      reason: "classified content",
    });

    // The phrase exists ONLY in the removed post — a result here would prove
    // the searcher can probe removed content (the substring oracle).
    const posts = await searchPosts(db, { q: tag, viewerId: stranger.id });
    expect(posts.items).toEqual([]);

    // The same post still shows in the feed as a bare stub — search is
    // different in kind from the feed, and this pins the distinction. The
    // feed is scoped to the author rather than the global timeline: earlier
    // pagination tests seed posts with future-dated `createdAt` values, so
    // the global first page is not guaranteed to contain this post and the
    // assertion would flake on it.
    const feed = await api.post.list(contextFor(stranger), { authorId: author.id });
    const stub = feed.items.find((p) => p.id === removed.id);
    expect(stub?.removed).toBe(true);
    expect(stub?.content).toBeNull();
  });

  it("an author-deleted post is absent from both search and fresh feeds", async () => {
    const author = await createTestUser();
    const stranger = await createTestUser();
    const tag = uniqueTag();
    const deleted = await seedPostContent(author.id, `hello ${tag} world`);

    await api.post.delete(contextFor(author), { postId: deleted.id });

    // The same substring oracle the removal test above closes: search matches
    // the raw `content` column, which no projection touches, so a deleted
    // post's text must be unreachable rather than merely unrendered.
    const posts = await searchPosts(db, { q: tag, viewerId: stranger.id });
    expect(posts.items).toEqual([]);

    const feed = await api.post.list(contextFor(stranger), { authorId: author.id });
    expect(feed.items.some((item) => item.id === deleted.id)).toBe(false);
  });
});

describe("search viewer context", () => {
  it("a signed-in viewer sees their follow and like reflected; a viewer with no relationship to the same query sees neither", async () => {
    const viewer = await createTestUser();
    const stranger = await createTestUser();
    const tag = uniqueTag();
    const author = await createTestUser({ username: tag });
    const targetPost = await seedPostContent(author.id, `${tag} content`);

    await followUser(viewer.context.db, viewer.id, author.id);
    await api.post.like(contextFor(viewer), { postId: targetPost.id });

    const asViewer = await searchTypeahead(db, { q: tag, viewerId: viewer.id });
    expect(asViewer.users.find((u) => u.id === author.id)?.viewerIsFollowing).toBe(true);
    const viewerPosts = await searchPosts(db, { q: tag, viewerId: viewer.id });
    expect(viewerPosts.items.find((p) => p.id === targetPost.id)?.viewerHasLiked).toBe(true);

    const asStranger = await searchTypeahead(db, { q: tag, viewerId: stranger.id });
    expect(asStranger.users.find((u) => u.id === author.id)?.viewerIsFollowing).toBe(false);
    const strangerPosts = await searchPosts(db, { q: tag, viewerId: stranger.id });
    expect(strangerPosts.items.find((p) => p.id === targetPost.id)?.viewerHasLiked).toBe(false);
  });
});

describe("search.games", () => {
  // Two match "world" via NAME, one only via its HASHTAG KEY (the resolution
  // half of the matcher), and one unranked match falls past the cap of three.
  // Ranks chosen so the popularity order differs from the seed order.
  const SEEDED = [
    {
      igdbId: 910_000,
      slug: "world-unranked",
      hashtagKey: "worldunranked",
      name: "World Unranked",
      popularityRank: null,
      firstReleaseYear: null,
    },
    {
      igdbId: 910_001,
      slug: "world-at-war",
      hashtagKey: "worldatwar",
      name: "World at War",
      popularityRank: 2,
      firstReleaseYear: 2008,
    },
    {
      igdbId: 910_002,
      slug: "other-world",
      hashtagKey: "otherworld",
      name: "Other World",
      popularityRank: 1,
      firstReleaseYear: 2019,
    },
    {
      igdbId: 910_003,
      slug: "wow-classic",
      hashtagKey: "worldofwarcraft",
      name: "Unrelated Title",
      popularityRank: 3,
      firstReleaseYear: 2019,
    },
    {
      igdbId: 910_004,
      slug: "hades",
      hashtagKey: "hades",
      name: "Hades",
      popularityRank: 4,
      firstReleaseYear: 2020,
    },
    {
      igdbId: 910_005,
      slug: "pokemon-rouge",
      hashtagKey: "pokemonrouge",
      name: "Pokémon Rouge",
      popularityRank: 5,
      firstReleaseYear: 1996,
    },
  ];

  beforeAll(async () => {
    await upsertGames(
      db,
      SEEDED.map(({ igdbId, slug, hashtagKey, name, popularityRank, firstReleaseYear }) => ({
        igdbId,
        slug,
        hashtagKey,
        name,
        summary: null,
        coverMediaPath: null,
        coverImageId: null,
        firstReleaseYear,
        firstReleaseDate: null,
        hypeCount: 0,
        genres: [],
        platforms: [],
        popularityRank,
      })),
    );
  });

  it("typeahead offers games by name and by hashtag key, popularity-first, capped at 3", async () => {
    const viewer = await createTestUser();
    const result = await searchTypeahead(db, { q: "world", viewerId: viewer.id });

    // Other World (rank 1) leads World at War (rank 2); the hashtag-key-only
    // match joins them; Hades matches nothing. Each suggestion carries its
    // hashtag key — the composer's tag popover completes `#<key>` (Q4).
    expect(result.games.map((game) => [game.slug, game.hashtagKey])).toEqual([
      ["other-world", "otherworld"],
      ["world-at-war", "worldatwar"],
      ["wow-classic", "worldofwarcraft"],
    ]);

    // The exact hashtag key matches too — the composer's `#worldofwarcraft`
    // recommendation path (issue Q4) is this same matcher.
    const byKey = await searchTypeahead(db, { q: "worldofwarcraft", viewerId: viewer.id });
    expect(byKey.games.map((game) => game.slug)).toEqual(["wow-classic"]);
  });

  it("answers in one trip, with users and games or with games alone", async () => {
    const viewer = await createTestUser();
    const counted = await countingPg(local);
    try {
      const alone = await searchTypeahead(counted.db, { q: "world", viewerId: viewer.id });
      expect(counted.take()).toBe(1);
      expect(alone.users).toEqual([]);
      expect(alone.games[0]).toEqual({
        slug: "other-world",
        hashtagKey: "otherworld",
        name: "Other World",
        coverMediaPath: null,
        firstReleaseYear: 2019,
      });

      const fan = await createTestUser({ username: "worldfan" });
      const both = await searchTypeahead(counted.db, { q: "world", viewerId: viewer.id });
      expect(counted.take()).toBe(1);
      expect(both.users.map((user) => user.id)).toEqual([fan.id]);
      expect(both.games).toEqual(alone.games);
    } finally {
      counted.close();
    }
  });

  it("matches game names across accents — pokemon finds Pokémon Rouge", async () => {
    const viewer = await createTestUser();
    const result = await searchTypeahead(db, { q: "pokemon", viewerId: viewer.id });
    expect(result.games.map((game) => game.slug)).toEqual(["pokemon-rouge"]);
  });
});
