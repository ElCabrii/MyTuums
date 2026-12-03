import type { PgDatabase } from "@my-tuums/db/pg";
import { publicGameHead } from "@my-tuums/api/pg/public-game-head";
import { publicPostHead } from "@my-tuums/api/pg/public-post-head";
import { createPublicHeadTransformFrom } from "@my-tuums/api/public-head-transform";

/** The Postgres binding of the crawler-head transform. */
export function createPublicHeadTransform(db: PgDatabase, webOrigin: string) {
  return createPublicHeadTransformFrom(
    {
      post: (id) => publicPostHead(db, id),
      game: (slug) => publicGameHead(db, slug),
    },
    webOrigin,
  );
}
