import { and, eq } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { user } from "@my-tuums/db/pg/schema";
import { mediaPathFor } from "../image.js";
import { visibleUser } from "./visibility.js";

/**
 * The Postgres twin of `../profile-media-authorization.ts`: the same key
 * shape, the same two rules, and the same `visibleUser` predicate every other
 * surface applies. A stale or forged key still reads as a 404 because the
 * row's current column must equal the requested path.
 */
const PROFILE_KEY_RE =
  /^(avatars|banners)\/([A-Za-z0-9_-]+)\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(\.orig)?\.(webp|png|jpg|gif)$/;

export async function canViewProfileMedia(
  db: Pick<PgDatabase, "select">,
  key: string,
  viewerId: string | null,
): Promise<boolean> {
  const match = key.match(PROFILE_KEY_RE);
  if (!match) return false;

  const [, kind, ownerId, , original] = match;
  const path = mediaPathFor(key);

  const [row] = await db
    .select({
      display: kind === "avatars" ? user.image : user.bannerImage,
      original: kind === "avatars" ? user.imageOriginal : user.bannerImageOriginal,
      visibleToViewer: visibleUser(viewerId),
    })
    .from(user)
    .where(and(eq(user.id, ownerId)))
    .limit(1);
  if (!row) return false;

  if (!original) {
    return row.display === path && (ownerId === viewerId || row.visibleToViewer);
  }
  return viewerId !== null && ownerId === viewerId && row.original === path;
}
