import { z } from "zod";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PgDatabase } from "@my-tuums/db";
import { game } from "@my-tuums/db/schema";
import { gameCoverObjectKey } from "./game-media.js";
import { mediaPathFor } from "./image.js";
import type { ObjectStorage } from "./object-storage.js";
import type { StagedGameRow } from "./games-sync.js";
import {
  beginGameCatalog,
  cleanupGameCatalogLease,
  publishGameCatalog,
  releaseGameCatalog,
} from "./game-catalog.js";
import { beginMediaUpload } from "./media-intents.js";
import { validateStaged } from "./games-sync.js";

/**
 * The Postgres twin of `../games-fixture.ts`. The fixture JSON and cover
 * files are shared; only the database calls differ. The pg publisher writes
 * the whole catalog in one fenced transaction instead of D1's staged version
 * tables, so there is no stage step here.
 */
function gamesFixtureCoversDir(): string {
  return new URL("../../../packages/db/fixtures/covers", import.meta.url).pathname;
}

function gamesFixturePath(): string {
  return new URL("../../../packages/db/fixtures/games.json", import.meta.url).pathname;
}

export const stagedGameFixtureSchema = z.object({
  igdbId: z.number(),
  slug: z.string().min(1),
  hashtagKey: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().nullable(),
  coverImageId: z.string().nullable(),
  firstReleaseYear: z.number().nullable(),
  firstReleaseDate: z.number().nullable().optional(),
  hypeCount: z.number().optional(),
  genres: z.array(z.string()),
  platforms: z.array(z.string()),
  popularityRank: z.number().nullable(),
});

export async function seedGamesFixture(deps: {
  db: PgDatabase;
  storage: ObjectStorage | null;
  now?: () => Date;
}): Promise<{ seeded: number; coversUploaded: number }> {
  const now = deps.now?.() ?? new Date();
  const rows = readGamesFixture();
  let coversUploaded = 0;

  const runningId = await beginGameCatalog(deps.db, now);
  try {
    if (deps.storage) {
      for (const row of rows) {
        if (!row.coverImageId) continue;
        const bytes = new Uint8Array(
          readFileSync(join(gamesFixtureCoversDir(), `${row.coverImageId}.jpg`)),
        );
        const key = gameCoverObjectKey(row.igdbId, row.coverImageId, "jpg", runningId);
        await beginMediaUpload(deps.db, `catalog:${runningId}`, [mediaPathFor(key)]);
        await deps.storage.put(key, bytes, "image/jpeg");
        row.coverMediaPath = mediaPathFor(key);
        coversUploaded++;
      }
    }

    const existing = await deps.db.select().from(game);
    const merged = new Map<number, StagedGameRow>(existing.map((row) => [row.igdbId, row]));
    for (const row of rows)
      merged.set(row.igdbId, {
        ...row,
        hashtagKey: merged.get(row.igdbId)?.hashtagKey ?? row.hashtagKey,
      });
    const staged = [...merged.values()];
    validateStaged(staged, now.getUTCFullYear() + 5);
    await publishGameCatalog(deps.db, runningId, staged, now, staged.length);
  } finally {
    await releaseGameCatalog(deps.db, runningId);
    await cleanupGameCatalogLease(deps.db).catch(() => {
      console.error({ event: "catalog_lease_cleanup_deferred" });
    });
  }
  return { seeded: rows.length, coversUploaded };
}

/** Reads and shape-checks the fixture; throws plainly on a hand-edit that breaks it. */
export function readGamesFixture(): StagedGameRow[] {
  const parsed = stagedGameFixtureSchema
    .array()
    .safeParse(JSON.parse(readFileSync(gamesFixturePath(), "utf8")));
  if (!parsed.success) {
    throw new Error(
      `packages/db/fixtures/games.json failed its schema: ${parsed.error.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join(", ")}`,
    );
  }
  // Older fixture rows predate the hype fields — default them so a hand-edit
  // adding only the catalog columns keeps seeding. New rows carry both.
  return parsed.data.map((row) => ({
    ...row,
    firstReleaseDate: row.firstReleaseDate ?? null,
    hypeCount: row.hypeCount ?? 0,
    coverMediaPath: null,
  }));
}
