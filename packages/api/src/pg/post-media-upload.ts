import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { mediaIntent } from "@my-tuums/db/pg/schema";
import { mediaPathFor, objectKeyFromMediaPath } from "../image.js";
import { mediaVariantKeys } from "../constants.js";
import type { ObjectStorage } from "../object-storage.js";
import type { PgTx } from "./transactions.js";

/**
 * Post uploads are `media_intent` rows now (the design merged
 * `post_media_upload` into it), scoped `post:<id>`. The partial unique index
 * keeps one upload row per post.
 */

/** Record every immutable key before the first storage write. */
export async function beginPostMediaUpload(db: PgDatabase, postId: string, keys: string[]) {
  await db.insert(mediaIntent).values({
    id: crypto.randomUUID(),
    scope: `post:${postId}`,
    kind: "upload",
    // `media_intent.paths` holds `/media/` paths: cleanup turns each back into
    // an object key through `objectKeyFromMediaPath`.
    paths: keys.map(mediaPathFor),
    readyAt: sql`date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'`,
  });
}

/**
 * Claim the live intent inside the publication transaction. The delete is the
 * claim: cleanup only takes due rows, so a claimed row cannot also be cleaned,
 * and a failed publication rolls the delete back. No row means the intent
 * expired or cleanup took it, and publication must not proceed. Returns the
 * uploaded paths, the only images the post may attach.
 */
export async function claimPostMediaUpload(tx: PgTx, postId: string): Promise<string[]> {
  const claimed = await tx.execute<{ paths: string[] }>(sql`
    delete from ${mediaIntent}
    where ${mediaIntent.scope} = ${`post:${postId}`}
      and ${mediaIntent.kind} = 'upload'
      and ${mediaIntent.readyAt} > clock_timestamp()
    returning paths`);
  return claimed.rows[0]?.paths ?? [];
}

/**
 * D1's pending-upload reader, over `media_intent`: the post attachments plus
 * every live post upload path, in one snapshot.
 */
export async function readPostMediaReferences(
  db: Pick<PgDatabase, "execute">,
): Promise<{ mediaPath: string }[]> {
  const result = await db.execute<{ mediaPath: string | null }>(sql`
    select media_path as "mediaPath" from post_attachment
    union all
    select unnest(paths) as "mediaPath" from media_intent
      where kind = 'upload' and scope like 'post:%'`);
  return result.rows
    .filter((row): row is { mediaPath: string } => row.mediaPath !== null)
    .map((row) => ({ mediaPath: row.mediaPath }));
}

/**
 * D1's bounded expired-upload cleanup over `media_intent`: removes the stored
 * objects and their intent rows, and answers how many it took.
 */
export async function cleanupExpiredPostMediaUploads(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove">,
): Promise<number> {
  // D1's helper: removes and throws on a storage failure, leaving the intent.
  const expired = await db.execute<{ id: string; paths: (string | null)[] }>(sql`
    select id, paths from media_intent
    where kind = 'upload' and scope like 'post:%' and ready_at <= clock_timestamp()
    order by ready_at, id limit 50`);
  let removed = 0;
  for (const intent of expired.rows) {
    for (const path of intent.paths) {
      if (path === null) continue;
      const key = objectKeyFromMediaPath(path);
      if (!key) continue;
      for (const objectKey of [key, ...mediaVariantKeys(key)]) await storage.remove(objectKey);
    }
    await db.execute(sql`delete from media_intent where id = ${intent.id}`);
    removed += 1;
  }
  return removed;
}
