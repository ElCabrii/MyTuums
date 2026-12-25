import { api } from "./testing/api.js";
import { restRequest } from "./testing/rest.js";
import { closeDb, db } from "./testing/runtime.js";

import { post, postRepost } from "@my-tuums/db/schema";
import { sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { StagedGameRow } from "./games-sync.js";
import { upsertGames } from "./testing/games.js";
import { extractRankHashtagKeys } from "./feed-rank.js";
import { containsHashtag } from "./search-text.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "./testing/harness.js";

/**
 * Discover's search and game filters (`post.list`'s `q` + `gameSlug`): the
 * global feed narrowed by free text, by game hashtag, or both — newest
 * first, keyset-paginated, repost events included. Unknown game slugs answer
 * an empty page (a stale shared URL renders the empty state, not an error),
 * and the filters refuse the reply/profile/bookmarks modes they would
 * otherwise combine with ambiguously.
 */

function seedRow(overrides: Partial<StagedGameRow> & { igdbId: number }): StagedGameRow {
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

let viewer: TestUser;
let zeldaPostId: string;
let doomPostId: string;
let crossoverPostId: string;

beforeAll(async () => {
  await truncateAll();
  await upsertGames(db, [seedRow({ igdbId: 51, slug: "doom", hashtagKey: "doom", name: "DOOM" })]);

  viewer = await createTestUser();
  const marker = randomUUID();
  const inserted = await db
    .insert(post)
    .values([
      { authorId: viewer.id, content: `Exploring Zelda shrines ${marker}` },
      { authorId: viewer.id, content: `Playing #doom all weekend ${marker}` },
      { authorId: viewer.id, content: `Zelda and #doom crossover ${marker}` },
    ])
    .returning({ id: post.id });
  zeldaPostId = inserted[0].id;
  doomPostId = inserted[1].id;
  crossoverPostId = inserted[2].id;

  // Longer tags that only start with the game's, written and reposted.
  const longer = await db
    .insert(post)
    .values([
      { authorId: viewer.id, content: `Playing #doometernal instead ${marker}` },
      { authorId: viewer.id, content: `Trying #doom-like games ${marker}` },
      { authorId: viewer.id, content: `Playing #doomé tonight ${marker}` },
      { authorId: viewer.id, content: `Playing not#doom tonight ${marker}` },
    ])
    .returning({ id: post.id });
  await db
    .insert(postRepost)
    .values([...longer, inserted[1]].map(({ id }) => ({ postId: id, userId: viewer.id })));

  // A reply containing the query — filtered Discover stays top-level only,
  // so this must never surface through `q` or `gameSlug`.
  const [parent] = await db
    .insert(post)
    .values({ authorId: viewer.id, content: `Parent thread ${marker}` })
    .returning({ id: post.id });
  await db.insert(post).values({
    authorId: viewer.id,
    parentId: parent.id,
    content: `Reply about Zelda ${marker}`,
  });
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("post.list Discover filters", () => {
  it("narrows the global feed by free text, newest first", async () => {
    const page = await api.post.list(contextFor(viewer), { q: "Zelda" });
    const ids = page.items.map((item) => item.id);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(zeldaPostId);
  });

  it("narrows the global feed by game hashtag — `#doom` alone, never a longer tag", async () => {
    const page = await api.post.list(contextFor(viewer), { gameSlug: "doom" });
    // The repost event and its original, then the crossover post: nothing else.
    expect(page.items.map((item) => item.id).sort()).toEqual(
      [doomPostId, doomPostId, crossoverPostId].sort(),
    );
    expect(page.items.filter((item) => item.repostedBy)).toHaveLength(1);
  });

  it("leaves out posts a moderator removed and reposts of deleted ones", async () => {
    const before = await api.post.list(contextFor(viewer), { gameSlug: "doom" });
    const hidden = await db
      .insert(post)
      .values([
        { authorId: viewer.id, content: "Removed #doom post", removedAt: new Date() },
        { authorId: viewer.id, content: "Deleted #doom post", deletedAt: new Date() },
      ])
      .returning({ id: post.id });
    await db.insert(postRepost).values(hidden.map(({ id }) => ({ postId: id, userId: viewer.id })));

    const after = await api.post.list(contextFor(viewer), { gameSlug: "doom" });
    expect(after.items.map((item) => item.id)).toEqual(before.items.map((item) => item.id));
  });

  it("finds a tag in SQL exactly where the tag parser does", async () => {
    const texts = [
      "#doom",
      "one\n#DOOM\ntwo",
      "(#doom).",
      "#doom🅱",
      "🅱#doom",
      "#doometernal #doom",
    ];
    const others = [
      "#doometernal",
      "#doom-like",
      "#doom_2",
      "#doomé",
      "x#doom",
      "é#doom",
      "##doom",
    ];
    for (const text of [...texts, ...others]) {
      const { rows } = await db.execute<{ found: boolean }>(
        sql`select ${containsHashtag(sql`${text}::text`, "doom")} as found`,
      );
      expect(rows[0].found, text).toBe(texts.includes(text));
      expect(extractRankHashtagKeys([text]).includes("doom"), text).toBe(texts.includes(text));
    }
  });

  it("lists a post under every tag the filter accepts, whatever character touches it", async () => {
    // Every character up to U+1FFFF on each side; past it there are only ideographs.
    const { rows: beside } = await db.execute<{ accepted: number; missed: number }>(sql`
      select count(*) as accepted,
        count(*) filter (where public.mytuums_hashtags(t.text) @> array['doom'] is not true) as missed
      from generate_series(1, 131071) as code
      cross join lateral (values
        (case when code not between 55296 and 57343 then chr(code) end || '#DoOm'),
        ('#DoOm' || case when code not between 55296 and 57343 then chr(code) end)
      ) as t(text)
      where ${containsHashtag(sql`t.text`, "doom")}`);
    expect(beside[0].accepted).toBeGreaterThan(100_000);
    expect(beside[0].missed).toBe(0);

    // The filter ignores case: no character but A-Z may pass for a letter of a key.
    const { rows: letters } = await db.execute<{ accepted: number; missed: number }>(sql`
      select count(*) as accepted,
        count(*) filter (where public.mytuums_hashtags('#' || chr(code)) is null) as missed
      from generate_series(1, 1114111) as code
      where code not between 55296 and 57343 and regexp_like(chr(code), '^[a-z0-9]$', 'i')`);
    expect(letters[0]).toEqual({ accepted: 62, missed: 0 });
  });

  it("ANDs text and game filters together", async () => {
    const page = await api.post.list(contextFor(viewer), { q: "crossover", gameSlug: "doom" });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].content).toContain("crossover");
  });

  it("answers an empty page for an unknown game slug — never NOT_FOUND", async () => {
    const page = await api.post.list(contextFor(viewer), { gameSlug: "no-such-game" });
    expect(page.items).toEqual([]);
    expect(page.nextCursor).toBeNull();
  });

  it("refuses filters beside the replies and kind options", async () => {
    for (const query of ["q=zelda&includeReplies=true", "gameSlug=doom&kind=posts"]) {
      const response = await restRequest(`/api/v1/feeds/global?${query}`, {}, viewer);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
    }
  });
});
