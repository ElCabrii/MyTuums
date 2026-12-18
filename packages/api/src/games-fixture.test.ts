import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { game, mediaIntent } from "@my-tuums/db/schema";
import { seedGamesFixture } from "./games-fixture.js";
import { db } from "./testing/runtime.js";

it("seeds the committed game catalog without storage", async () => {
  // SAFETY: this is the repository's hand-authored game fixture.
  const fixture = JSON.parse(
    readFileSync(new URL("../../db/fixtures/games.json", import.meta.url), "utf8"),
  ) as { igdbId: number; slug: string; name: string }[];
  const result = await seedGamesFixture({ db, storage: null });
  expect(result).toEqual({ seeded: fixture.length, coversUploaded: 0 });
  const rows = await db
    .select({ igdbId: game.igdbId, slug: game.slug, name: game.name })
    .from(game);
  expect(rows.sort((a, b) => a.igdbId - b.igdbId)).toEqual(
    fixture
      .map(({ igdbId, slug, name }) => ({ igdbId, slug, name }))
      .sort((a, b) => a.igdbId - b.igdbId),
  );
});

it("uploads fixture covers and consumes their intents", async () => {
  const keys: string[] = [];
  const storage = {
    put(key: string) {
      keys.push(key);
      return Promise.resolve();
    },
    remove() {
      return Promise.resolve();
    },
    head() {
      return Promise.resolve(null);
    },
    get() {
      return Promise.resolve(null);
    },
  };
  const result = await seedGamesFixture({ db, storage });
  expect(result.coversUploaded).toBeGreaterThan(0);
  expect(keys).toHaveLength(result.coversUploaded);
  expect(await db.select().from(mediaIntent)).toHaveLength(0);
});
