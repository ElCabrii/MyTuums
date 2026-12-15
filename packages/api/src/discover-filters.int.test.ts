import { api } from "./testing/api.js";
import { restRequest } from "./testing/rest.js";
import { closeDb, db } from "./testing/runtime.js";

import { post } from "@my-tuums/db/schema";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { upsertGames, type StagedGameRow } from "./games-sync.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "./testing/harness.js";

/**
 * Discover's search and game filters (`post.list`'s `q` + `gameSlug`): the
 * global feed narrowed by free text, by game hashtag, or both — newest
 * first, keyset-paginated, repost events included. Unknown game slugs answer
 * an empty page (a stale shared URL renders the empty state, not an error),
 * and the filters refuse the reply/profile/bookmarks modes they would
 * otherwise combine with ambiguously.
 */

const now = new Date("2026-09-04T00:00:00.000Z");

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

beforeAll(async () => {
  await truncateAll();
  await upsertGames(
    db,
    [seedRow({ igdbId: 51, slug: "doom", hashtagKey: "doom", name: "DOOM" })],
    now,
  );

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

  it("narrows the global feed by game hashtag — `#doom` posts only", async () => {
    const page = await api.post.list(contextFor(viewer), { gameSlug: "doom" });
    const ids = page.items.map((item) => item.id);
    expect(ids).toContain(doomPostId);
    for (const item of page.items) {
      expect(item.content?.toLowerCase()).toContain("#doom");
    }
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
