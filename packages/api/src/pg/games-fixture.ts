import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PgDatabase } from "@my-tuums/db/pg";
import { game } from "@my-tuums/db/pg/schema";
import { readGamesFixture } from "../games-fixture.js";
import { gameCoverObjectKey } from "../game-media.js";
import { mediaPathFor } from "../image.js";
import type { ObjectStorage } from "../object-storage.js";
import type { StagedGameRow } from "../games-sync.js";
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
  return new URL("../../../db/fixtures/covers", import.meta.url).pathname;
}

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
