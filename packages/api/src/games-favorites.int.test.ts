import { closeDb, db } from "./testing/runtime.js";
import { gameFavorite, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "./errors.js";
import { upsertGames, type StagedGameRow } from "./games-sync.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "./games.js";
import { createTestUser, truncateAll } from "./testing/harness.js";
import { followUser } from "./follow-lifecycle.js";
import { acceptRequestAndReport } from "./users.js";

/**
 * The favorite pair's write behavior (issue #314, stage 3), against the real
 * `_test` database. The pair deliberately mirrors `post.bookmark`'s contract
 * — pinned in bookmarks.int.test.ts — so this file pins only what is
 * DIFFERENT about games: the count is public and denormalized (Q26's
 * showcase divergence), maintained transactionally with the pair's own
 * write, and the rail reads it back as a showcase for every signed-in
 * viewer.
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

const SEED = [
  seedRow({ igdbId: 31, name: "Astro" }),
  seedRow({ igdbId: 32, name: "Bramble" }),
  seedRow({ igdbId: 33, name: "Comet" }),
];

beforeAll(async () => {
  await truncateAll();
  await upsertGames(db, SEED, now);
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function favoriteRows(): Promise<number> {
  const rows = await db.select().from(gameFavorite);
  return rows.length;
}

function pageFor(slug: string, viewerId: string | null) {
  return getGameBySlug(db, { slug, locale: "en", viewerId });
}

describe("the favorite / unfavorite pair", () => {
  it("is idempotent — a double favorite neither duplicates the row nor double-counts", async () => {
    const viewer = await createTestUser();
    const first = await setGameFavorite(db, "game-31", viewer.id, true);
    const second = await setGameFavorite(db, "game-31", viewer.id, true);

    expect(first).toMatchObject({
      slug: "game-31",
      favoriteCount: 1,
      viewerHasFavoritedGame: true,
    });
    expect(second.favoriteCount).toBe(1);
    expect(await favoriteRows()).toBe(1);

    // And back down: a real 1 -> 0, then a repeated unfavorite stays at 0.
    const removed = await setGameFavorite(db, "game-31", viewer.id, false);
    const again = await setGameFavorite(db, "game-31", viewer.id, false);
    expect(removed.favoriteCount).toBe(0);
    expect(again.favoriteCount).toBe(0);
  });

  it("unfavorite is a no-op when nothing was favorited, and the count never drops below its rows", async () => {
    const viewer = await createTestUser();
    const result = await setGameFavorite(db, "game-32", viewer.id, false);
    expect(result).toMatchObject({
      slug: "game-32",
      favoriteCount: 0,
      viewerHasFavoritedGame: false,
    });

    // Idempotent on the way out too: a second unfavorite stays at zero.
    const again = await setGameFavorite(db, "game-32", viewer.id, false);
    expect(again.favoriteCount).toBe(0);
  });

  it("maintains the public count across users and directions — the showcase divergence", async () => {
    const [alice, bob] = await Promise.all([createTestUser(), createTestUser()]);
    await setGameFavorite(db, "game-33", alice.id, true);
    const both = await setGameFavorite(db, "game-33", bob.id, true);
    expect(both.favoriteCount).toBe(2);

    // Any viewer reads the same public count — alice's own state does not
    // shade it (Q26).
    const asBob = await pageFor("game-33", bob.id);
    if (!asBob) throw new Error("seeded game missing");
    expect(asBob.favoriteCount).toBe(2);
    expect(asBob.viewerHasFavoritedGame).toBe(true);

    await setGameFavorite(db, "game-33", alice.id, false);
    const after = await pageFor("game-33", bob.id);
    if (!after) throw new Error("seeded game missing");
    expect(after.favoriteCount).toBe(1);
    expect(after.viewerHasFavoritedGame).toBe(true);
  });

  it("refuses an unknown slug with NOT_FOUND on both halves of the pair", async () => {
    const viewer = await createTestUser();
    await expect(setGameFavorite(db, "no-such-game", viewer.id, true)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(setGameFavorite(db, "no-such-game", viewer.id, false)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(setGameFavorite(db, "no-such-game", viewer.id, true)).rejects.toBeInstanceOf(
      AppError,
    );
  });

  it("a re-favorite after unfavorite inserts a fresh row — rail order is last-touched, not remembered", async () => {
    const viewer = await createTestUser();
    await setGameFavorite(db, "game-31", viewer.id, true);
    await setGameFavorite(db, "game-32", viewer.id, true);
    await setGameFavorite(db, "game-31", viewer.id, false);

    // Direct timestamp control for the re-favorite: the harness's clock is
    // the database's, so re-favoriting after the unfavorite above must land
    // strictly later than game-32's row.
    await setGameFavorite(db, "game-31", viewer.id, true);

    const rail = await listGameFavorites(db, {
      username: viewer.session.user.username!,
      viewerId: viewer.id,
    });
    expect(rail.items.map((item) => item.slug)).toEqual(["game-31", "game-32"]);
  });
});

describe("the profile rail", () => {
  it("shows one user's showcase to another viewer, newest first, exactly the rail's fields", async () => {
    const owner = await createTestUser();
    const visitor = await createTestUser();
    await setGameFavorite(db, "game-31", owner.id, true);
    await setGameFavorite(db, "game-32", owner.id, true);
    // Someone else's favorites never join the owner's rail.
    await setGameFavorite(db, "game-33", visitor.id, true);

    const rail = await listGameFavorites(db, {
      username: owner.session.user.username!,
      viewerId: visitor.id,
    });

    expect(rail.items.map((item) => item.slug)).toEqual(["game-32", "game-31"]);
    expect(Object.keys(rail.items[0]).sort()).toEqual([
      "coverMediaPath",
      "firstReleaseYear",
      "name",
      "slug",
    ]);
  });

  it("answers NOT_FOUND for a username that is not there — the rail never outlives its profile", async () => {
    const viewer = await createTestUser();
    await expect(
      listGameFavorites(db, { username: "nobody-such-user", viewerId: viewer.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("pages through every favorite beyond the profile preview without repeats", async () => {
    const owner = await createTestUser();
    const games = Array.from({ length: 20 }, (_value, index) =>
      seedRow({ igdbId: 100 + index, name: `Rail ${index}` }),
    );
    await upsertGames(db, games, now);
    for (const game of games) {
      await setGameFavorite(db, game.slug, owner.id, true);
    }

    const rail = await listGameFavorites(db, {
      username: owner.session.user.username!,
      viewerId: owner.id,
    });
    expect(rail.items).toHaveLength(12);
    // Newest first: the last-favorited game leads.
    expect(rail.items[0].slug).toBe(games.at(-1)?.slug);
    expect(rail.nextCursor).toEqual(expect.any(String));
    const rest = await listGameFavorites(db, {
      username: owner.session.user.username!,
      cursor: rail.nextCursor!,
      viewerId: owner.id,
    });
    expect([...rail.items, ...rest.items].map((item) => item.slug)).toEqual(
      [...games].reverse().map((game) => game.slug),
    );
    expect(rest.nextCursor).toBeNull();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
    const visitor = await createTestUser();
    const hidden = await listGameFavorites(db, {
      username: owner.session.user.username!,
      cursor: rail.nextCursor!,
      viewerId: visitor.id,
    });
    expect(hidden).toEqual({ items: [], nextCursor: null });
  });

  it("hides a private owner's rail from strangers but not from followers or the owner", async () => {
    const owner = await createTestUser();
    const follower = await createTestUser();
    const stranger = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, owner.id));
    await setGameFavorite(db, "game-31", owner.id, true);

    // A stranger gets the locked-graph treatment: the profile still resolves,
    // the showcase redacts to empty — never NOT_FOUND, which would disagree
    // with the page carrying it.
    const forStranger = await listGameFavorites(db, {
      username: owner.session.user.username!,
      viewerId: stranger.id,
    });
    expect(forStranger.items).toEqual([]);

    // An approved follower walks the same rail as a public profile's.
    await followUser(follower.context.db, follower.id, owner.id);
    await acceptRequestAndReport(owner.context.db, {
      requesterId: follower.id,
      targetId: owner.id,
    });
    const forFollower = await listGameFavorites(db, {
      username: owner.session.user.username!,
      viewerId: follower.id,
    });
    expect(forFollower.items.map((item) => item.slug)).toEqual(["game-31"]);

    // The owner always sees their own showcase.
    const forOwner = await listGameFavorites(db, {
      username: owner.session.user.username!,
      viewerId: owner.id,
    });
    expect(forOwner.items.map((item) => item.slug)).toEqual(["game-31"]);
  });
});

describe("the favorites sort", () => {
  it("orders by the live count, descending, exactly-once through the keyset", async () => {
    // Fresh games with a deliberate count spread: Trio 2, Duo 1, Solo 0.
    // Earlier tests in this file have favorited other games, so the
    // assertion compares the trio's order against their CURRENT counts
    // rather than assuming a clean slate.
    const games = [
      seedRow({ igdbId: 201, name: "Solo" }),
      seedRow({ igdbId: 202, name: "Duo" }),
      seedRow({ igdbId: 203, name: "Trio" }),
    ];
    await upsertGames(db, games, now);
    const [fanOne, fanTwo] = await Promise.all([createTestUser(), createTestUser()]);
    for (const slug of ["game-202", "game-203"]) {
      await setGameFavorite(db, slug, fanOne.id, true);
    }
    await setGameFavorite(db, "game-203", fanTwo.id, true);

    const counts = new Map(
      await Promise.all(
        games.map(async (game) => {
          const page = await pageFor(game.slug, fanOne.id);
          if (!page) throw new Error("seeded game missing");
          return [game.igdbId, page.favoriteCount] as const;
        }),
      ),
    );
    // (count DESC, id DESC) — the sort's own rule, over the trio.
    const expectedTrioOrder = [...games]
      .map((game) => game.igdbId)
      .sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || b - a);

    const seen: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listGames(db, { sort: "favorites", limit: 3, cursor });
      seen.push(...page.items.map((item) => item.igdbId));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      if (pages > 40) throw new Error("favorites keyset walk did not terminate");
    } while (cursor);

    // Exactly-once across the whole catalog, ties included, and the trio
    // appears in the order its counts dictate.
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.filter((id) => counts.has(id))).toEqual(expectedTrioOrder);
    // The spread is real, not a tie: Trio outranks Duo outranks Solo.
    expect(counts.get(203) ?? 0).toBeGreaterThan(counts.get(202) ?? 0);
    expect(counts.get(202) ?? 0).toBeGreaterThan(counts.get(201) ?? 0);
  });

  it("refuses a favorites cursor in another sort's list — the codec's fourth arm", async () => {
    const firstPage = await listGames(db, { sort: "favorites", limit: 2 });
    expect(firstPage.nextCursor).toBeTruthy();

    await expect(
      listGames(db, { sort: "popularity", limit: 2, cursor: firstPage.nextCursor ?? undefined }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
