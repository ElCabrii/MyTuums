import type { Database } from "@my-tuums/db";
import { publicGameHead } from "@my-tuums/api/public-game-head";
import { publicPostHead } from "@my-tuums/api/public-post-head";
import { createPublicHeadTransformFrom } from "@my-tuums/api/public-head-transform";

/** The D1 binding of the crawler-head transform. */
export function createPublicHeadTransform(db: Database, webOrigin: string) {
  return createPublicHeadTransformFrom(
    {
      post: (id) => publicPostHead(db, id),
      game: (slug) => publicGameHead(db, slug),
    },
    webOrigin,
  );
}
