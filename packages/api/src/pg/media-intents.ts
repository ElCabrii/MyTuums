import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { mediaIntent } from "@my-tuums/db/pg/schema";
import { mediaVariantKeys } from "../constants.js";
import { objectKeyFromMediaPath } from "../image.js";
import type { ObjectStorage } from "../object-storage.js";

/**
 * The pg twin of the two media-intent helpers the catalog uses. Provider I/O
 * (`storage.put`/`remove`) always happens outside the caller's transaction.
 */
export async function beginMediaUpload(db: PgDatabase, scope: string, paths: string[]) {
  const id = crypto.randomUUID();
  await db.insert(mediaIntent).values({
    id,
    scope,
    kind: "upload",
    paths,
    readyAt: sql`clock_timestamp() + interval '30 minutes'`,
  });
  return id;
}

/**
 * Bounded recovery, mirroring `../media-intents.ts`, with the design's claim:
 * one `DELETE ... RETURNING` takes up to 50 due intents before any file is
 * removed. A concurrent publish can therefore never see an intent that
 * cleanup has already decided to delete — the row is gone the moment cleanup
 * owns it, and `SKIP LOCKED` keeps two cleaners from fighting over it.
 *
 * A storage failure is logged; the claim is already made, which is the
 * deliberate trade for never publishing a file another transaction is about to
 * delete.
 */
export async function cleanupMediaIntents(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove">,
  scope?: string,
) {
  const claimed = await db.execute<{ id: string; paths: (string | null)[] }>(sql`
    delete from media_intent
    where id in (
      select id from media_intent
      where ready_at <= clock_timestamp()
        ${scope === undefined ? sql`` : sql`and scope = ${scope}`}
      order by ready_at, id
      limit 50
      for update skip locked
    )
    returning id, paths`);

  let completed = 0;
  let failed = 0;
  for (const intent of claimed.rows) {
    const keys = new Set<string>();
    for (const path of intent.paths) {
      if (path === null) continue;
      const key = objectKeyFromMediaPath(path);
      if (key) for (const objectKey of [key, ...mediaVariantKeys(key)]) keys.add(objectKey);
    }
    try {
      for (const key of keys) await storage.remove(key);
      completed += 1;
    } catch {
      failed += 1;
      console.error({ event: "media_cleanup_failed", intentId: intent.id });
    }
  }
  return { completed, failed };
}
