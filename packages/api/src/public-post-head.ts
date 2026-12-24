import { and, eq, isNull, not, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { post, postAttachment, user } from "@my-tuums/db/schema";
import { mediaVariantPath } from "./constants.js";
import { invisibleAuthor, privatePostHidden } from "./visibility.js";

/**
 * One query for the crawler
 * head of a public permalink. The anonymous visibility rule is the same one
 * `post.thread` applies, so a page the API would 404 never leaks a head.
 */

const TITLE_MAX_LENGTH = 68;
const DESCRIPTION_MAX_LENGTH = 160;

export interface PublicPostHead {
  title: string;
  description: string;
  imagePath: string | null;
}

/** Counts like the web app, in UTF-16 units; an emoji the limit would split is left out whole. */
export function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const cut = value.slice(0, maxLength - 1).replace(/\p{Surrogate}$/u, "");
  return `${cut.trimEnd()}…`;
}

export async function publicPostHead(
  db: Pick<PgDatabase, "select">,
  postId: string,
): Promise<PublicPostHead | null> {
  // Postgres cannot bind NUL; the same answer as an unknown id, never a 500.
  if (postId.includes("\u0000")) return null;
  const uuidFilter = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(postId);

  const [row] = await db
    .select({
      content: post.content,
      image: sql<{ path: string; isVideo: boolean } | null>`(
        select jsonb_build_object(
          'path', ${postAttachment.mediaPath},
          'isVideo', ${postAttachment.videoId} is not null
        )
        from ${postAttachment}
        where ${postAttachment.postId} = ${post.id}
        order by ${postAttachment.position}
        limit 1
      )`,
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        uuidFilter ? eq(post.id, postId) : sql`false`,
        isNull(post.removedAt),
        isNull(post.deletedAt),
        not(invisibleAuthor(null)),
        not(privatePostHidden(null)),
      ),
    )
    .limit(1);

  if (!row) return null;

  const collapsed = row.content?.replace(/\s+/gu, " ").trim();
  return {
    title: collapsed ? truncate(collapsed, TITLE_MAX_LENGTH) : "Post",
    description: collapsed
      ? truncate(collapsed, DESCRIPTION_MAX_LENGTH)
      : "The social media, for gamers.",
    imagePath: row.image
      ? row.image.isVideo
        ? row.image.path.replace(/master\.m3u8$/, "cover.jpg")
        : mediaVariantPath(row.image.path, 1280)
      : null,
  };
}
