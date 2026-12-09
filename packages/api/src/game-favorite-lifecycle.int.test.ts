import { game, gameFavorite, user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, expect, it } from "vitest";
import { getGameBySlug, setGameFavorite } from "./games.js";
import { db, closeDb } from "./testing/runtime.js";
import { createTestUser, failWrites, truncateAll } from "./testing/harness.js";

beforeEach(async () => {
  await truncateAll();
  await db.insert(game).values({
    igdbId: 1,
    slug: "favorite-contract",
    hashtagKey: "favoritecontract",
    name: "Seed",
  });
});
afterAll(closeDb);

it("rolls back the favorite edge when its public count cannot change, in both directions", async () => {
  const viewer = await createTestUser();
  const favorite = () => setGameFavorite(db, "favorite-contract", viewer.id, true);
  const unfavorite = () => setGameFavorite(db, "favorite-contract", viewer.id, false);

  for (const favorited of [false, true]) {
    const undo = await failWrites("update of favorite_count on game");
    try {
      await expect(favorited ? unfavorite() : favorite()).rejects.toThrow();
    } finally {
      await undo();
    }
    expect(await db.select().from(gameFavorite)).toHaveLength(favorited ? 1 : 0);
    const page = await getGameBySlug(db, {
      slug: "favorite-contract",
      locale: "en",
      viewerId: viewer.id,
    });
    expect(page).toMatchObject({
      favoriteCount: favorited ? 1 : 0,
      viewerHasFavoritedGame: favorited,
    });
    if (!favorited) await favorite();
  }
});

it("counts concurrent retries once and removes only the deleted account's contribution", async () => {
  const owner = await createTestUser();
  const other = await createTestUser();
  const results = await Promise.all(
    Array.from({ length: 6 }, () => setGameFavorite(db, "favorite-contract", owner.id, true)),
  );
  expect(results.every((result) => result.favoriteCount === 1)).toBe(true);
  await setGameFavorite(db, "favorite-contract", other.id, true);
  await db.delete(user).where(eq(user.id, owner.id));

  const page = await getGameBySlug(db, {
    slug: "favorite-contract",
    locale: "en",
    viewerId: null,
  });
  expect(page).toMatchObject({ favoriteCount: 1, viewerHasFavoritedGame: false });
  expect(await db.select({ userId: gameFavorite.userId }).from(gameFavorite)).toEqual([
    { userId: other.id },
  ]);
});
