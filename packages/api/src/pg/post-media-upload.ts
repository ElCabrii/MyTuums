import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { mediaIntent } from "@my-tuums/db/pg/schema";
import { mediaPathFor } from "../image.js";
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
