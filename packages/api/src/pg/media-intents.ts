import { and, eq, sql } from "drizzle-orm";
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

/** Bounded recovery, mirroring `../media-intents.ts`; one failure keeps its intent. */
export async function cleanupMediaIntents(
  db: PgDatabase,
  storage: Pick<ObjectStorage, "remove">,
  scope?: string,
) {
  const ready = await db
    .select()
    .from(mediaIntent)
    .where(
      and(
        sql`${mediaIntent.readyAt} <= clock_timestamp()`,
        scope === undefined ? undefined : eq(mediaIntent.scope, scope),
      ),
    )
    .orderBy(mediaIntent.readyAt, mediaIntent.id)
    .limit(50);

  let completed = 0;
  let failed = 0;
  for (const intent of ready) {
    const keys = new Set<string>();
    for (const path of intent.paths) {
      const key = path === null ? null : objectKeyFromMediaPath(path);
      if (key) for (const objectKey of [key, ...mediaVariantKeys(key)]) keys.add(objectKey);
    }
    try {
      for (const key of keys) await storage.remove(key);
      await db.delete(mediaIntent).where(eq(mediaIntent.id, intent.id));
      completed += 1;
    } catch {
      failed += 1;
      console.error({ event: "media_cleanup_failed", intentId: intent.id });
    }
  }
  return { completed, failed };
}
