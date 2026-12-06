import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { mediaIntent } from "@my-tuums/db/pg/schema";
import { mediaVariantKeys } from "../constants.js";
import { objectKeyFromMediaPath } from "../image.js";
import type { ObjectStorage } from "../object-storage.js";
import { withTransactionRetry } from "./transactions.js";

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
  const claimed = await withTransactionRetry(() =>
    db.execute<{ id: string; paths: (string | null)[]; ready_at: Date }>(sql`
    update media_intent
    set kind = 'cleanup', ready_at = clock_timestamp() + interval '5 minutes'
    where id in (
      select id from media_intent
      where kind in ('upload', 'cleanup')
        and ready_at <= clock_timestamp()
        ${scope === undefined ? sql`` : sql`and scope = ${scope}`}
      order by ready_at, id
      limit 50
      for update skip locked
    )
    returning id, paths, ready_at`),
  );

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

/**
 * One snapshot covers every pending-to-live handoff after the bucket listing.
 * The caller lists first, so an upload that lands between the two steps is in
 * this read and kept (issue #52).
 */
export async function readMediaReferences(
  db: Pick<PgDatabase, "execute">,
): Promise<{ mediaPath: string | null }[]> {
  const result = await db.execute<{ media_path: string | null }>(sql`
    select media_path from (
      select unnest(array[image, image_original, banner_image, banner_image_original])
        as media_path from "user"
      union all select media_path from post_attachment
      union all select media_path from message_attachment
      union all select image_media_path from link_card
      union all select cover_media_path from game
      union all select unnest(paths) as media_path from media_intent where kind = 'upload'
    ) media_references`);
  return result.rows.map((row) => ({ mediaPath: row.media_path }));
}
