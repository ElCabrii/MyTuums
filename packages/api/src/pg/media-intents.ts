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
 * Bounded recovery, matching D1's durable retry: a row is claimed by changing
 * its kind to `cleanup` and pushing `ready_at` five minutes out in one short
 * statement. Files are removed outside any transaction; the row is deleted
 * only after every file was removed and only while it still carries the
 * `ready_at` this cleaner wrote. A storage failure therefore leaves the row
 * for the next run, and a bad row moves behind every other due row instead of
 * blocking them or staying first.
 *
 * Publishing claims only `kind = 'upload'` rows that are still live, so a row
 * cleanup has taken can never be published.
 */
export async function cleanupMediaIntents(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove">,
  scope?: string,
) {
  const claimed = await db.execute<{ id: string; paths: (string | null)[]; ready_at: Date }>(sql`
    update media_intent
    set kind = 'cleanup', ready_at = clock_timestamp() + interval '5 minutes'
    where id in (
      select id from media_intent
      where kind in ('upload', 'cleanup')
        -- A cleanup row is stamped by a trigger through a timestamptz(3)
        -- column, which rounds to the nearest millisecond and can therefore
        -- read up to 0.5 ms into the future. Only cleanup rows get that 1 ms
        -- of slack; an upload's deadline stays exact.
        and (ready_at <= clock_timestamp()
          or (kind = 'cleanup' and ready_at <= clock_timestamp() + interval '1 millisecond'))
        ${scope === undefined ? sql`` : sql`and scope = ${scope}`}
      order by ready_at, id
      limit 50
      for update skip locked
    )
    returning id, paths, ready_at`);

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
    } catch {
      failed += 1;
      console.error({ event: "media_cleanup_failed", intentId: intent.id });
      continue;
    }
    // Delete only this claim: a later cleaner that re-claimed the row wrote a
    // different ready_at and owns it now.
    await db.execute(sql`
      delete from media_intent
      where id = ${intent.id} and kind = 'cleanup' and ready_at = ${intent.ready_at}`);
    completed += 1;
  }
  return { completed, failed };
}
