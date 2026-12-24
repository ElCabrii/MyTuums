import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { game } from "@my-tuums/db/schema";
import type { StagedGameRow } from "../games-sync.js";

/**
 * Seeds catalog rows directly; production publishes through `../game-catalog.ts`.
 * Like a sync, it leaves an existing row's hashtag key and creation time alone.
 */
export async function upsertGames(
  db: Pick<PgDatabase, "insert">,
  rows: readonly StagedGameRow[],
): Promise<void> {
  await db
    .insert(game)
    .values([...rows])
    .onConflictDoUpdate({
      target: game.igdbId,
      set: {
        slug: sql`excluded.slug`,
        name: sql`excluded.name`,
        summary: sql`excluded.summary`,
        coverMediaPath: sql`excluded.cover_media_path`,
        coverImageId: sql`excluded.cover_image_id`,
        firstReleaseYear: sql`excluded.first_release_year`,
        firstReleaseDate: sql`excluded.first_release_date`,
        hypeCount: sql`excluded.hype_count`,
        genres: sql`excluded.genres`,
        platforms: sql`excluded.platforms`,
        popularityRank: sql`excluded.popularity_rank`,
      },
    });
}
