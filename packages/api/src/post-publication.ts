import { AppError } from "./errors.js";
import { and, eq, not, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { post, postAttachment, user } from "@my-tuums/db/schema";
import { insertPostMatchCard } from "./match-card.js";
import { claimPostMediaUpload } from "./post-media-upload.js";
import { insertPostSteamGameCard } from "./steam-game-card.js";
import { withTransactionRetry, type PgTx } from "./transactions.js";
import { invisibleAuthorOf, privatePostHiddenOf } from "./visibility.js";

/**
 * A post, its attachments, its owed notices and the upload claim commit in one
 * transaction. The reply/quote author rows are locked first (users by ID, then
 * the target post rows), and visibility is re-read under that lock, so a block
 * that commits before publication refuses it and a hard target deletion is
 * serialized rather than surfacing as a foreign-key error.
 */

export interface PublishAttachment {
  id?: string;
  postId: string;
  position: number;
  mediaPath: string;
  contentType: string;
  videoId?: string | null;
  byteSize: number;
  width: number;
  height: number;
}

export interface PublishPostArgs {
  postId: string;
  authorId: string;
  content: string;
  parentId: string | null;
  quotedPostId: string | null;
  isPrivate: boolean;
  attachments: PublishAttachment[];
  imageUpload?: boolean;
  matchCard?: Parameters<typeof insertPostMatchCard>[2] | null;
  steamGameCard?: Parameters<typeof insertPostSteamGameCard>[2] | null;
}

export interface CreatedPost {
  id: string;
  content: string;
  createdAt: Date;
  parentId: string | null;
  quotedPostId: string | null;
}

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

/** Compose the same target visibility into a read or the publication write. */
export function postTargetSelection(
  db: Pick<PgDatabase, "select">,
  viewerId: string,
  postId: string,
) {
  return db
    .select({ id: post.id, authorId: post.authorId })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eq(post.id, postId),
        not(invisibleAuthorOf(viewerId, post.authorId, user)),
        not(privatePostHiddenOf(viewerId, post, user)),
      ),
    )
    .limit(1);
}

export async function resolvePostTarget(
  db: Pick<PgDatabase, "select">,
  viewerId: string,
  postId: string,
) {
  const [target] = await postTargetSelection(db, viewerId, postId);
  return target;
}

/**
 * Lock the actor and every target's author in one statement, in ID order.
 * The target authors are resolved by subquery because they are only known once
 * the post rows are read; if a target row is already gone its author is not
 * locked, and the target check below refuses publication.
 */
export async function lockPublicationUsers(
  tx: PgTx,
  args: Pick<PublishPostArgs, "authorId" | "parentId" | "quotedPostId">,
) {
  const ids: SQL[] = [sql`${args.authorId}`];
  if (args.parentId) ids.push(sql`(select author_id from ${post} where id = ${args.parentId})`);
  if (args.quotedPostId)
    ids.push(sql`(select author_id from ${post} where id = ${args.quotedPostId})`);

  const locked = await tx.execute<{ id: string }>(sql`
    select id from "user"
    where id = any(array[${sql.join(ids, sql`, `)}]::text[])
    order by id
    for no key update`);
  return locked.rows.some((row) => row.id === args.authorId);
}

/**
 * Re-read both targets under their row locks. The scalar CTEs return an author
 * only when the row still exists and is visible to the author publishing now;
 * the readers below turn a missing value into the refusal.
 */
export async function lockPublicationTargets(
  tx: PgTx,
  args: Pick<PublishPostArgs, "authorId" | "parentId" | "quotedPostId">,
): Promise<{ parentAuthor: string | null; quotedAuthor: string | null }> {
  if (!args.parentId && !args.quotedPostId) {
    return { parentAuthor: null, quotedAuthor: null };
  }

  const ctes: SQL[] = [];
  if (args.parentId) {
    ctes.push(sql`parent_target as (
      select ${post.authorId} as author_id from ${post}
      inner join ${user} on ${user.id} = ${post.authorId}
      where ${post.id} = ${args.parentId}
        and not ${invisibleAuthorOf(args.authorId, post.authorId, user)}
        and not ${privatePostHiddenOf(args.authorId, post, user)}
      for no key update of ${post}
    )`);
  }
  if (args.quotedPostId) {
    ctes.push(sql`quoted_target as (
      select ${post.authorId} as author_id from ${post}
      inner join ${user} on ${user.id} = ${post.authorId}
      where ${post.id} = ${args.quotedPostId}
        and not ${invisibleAuthorOf(args.authorId, post.authorId, user)}
        and not ${privatePostHiddenOf(args.authorId, post, user)}
      for no key update of ${post}
    )`);
  }
  const parentSelect = args.parentId
    ? sql`(select author_id from parent_target) as parent_author`
    : sql`null::text as parent_author`;
  const quotedSelect = args.quotedPostId
    ? sql`(select author_id from quoted_target) as quoted_author`
    : sql`null::text as quoted_author`;

  const result = await tx.execute<{ parent_author: string | null; quoted_author: string | null }>(
    sql`with ${sql.join(ctes, sql`, `)} select ${parentSelect}, ${quotedSelect}`,
  );
  return {
    parentAuthor: result.rows[0]?.parent_author ?? null,
    quotedAuthor: result.rows[0]?.quoted_author ?? null,
  };
}

export function noticeCte(
  recipient: string | null,
  actorId: string,
  type: "reply" | "quote",
  postId: string,
): SQL | undefined {
  if (!recipient || recipient === actorId) return undefined;
  return sql`notice_${sql.raw(type)} as (
    insert into notification (id, recipient_id, actor_id, type, post_id, created_at)
    select ${crypto.randomUUID()}, ${recipient}, ${actorId}, ${type}, ${postId}, ${timestamp}
    where ${recipient} <> ${actorId}
  )`;
}

/**
 * Publish one post atomically. Attachments and notices are written only when
 * the post insert succeeds; the upload claim is deleted in the same
 * transaction, so a refusal restores it for cleanup and a commit consumes it.
 */
export async function publishPost(db: PgDatabase, args: PublishPostArgs): Promise<CreatedPost> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const authorExists = await lockPublicationUsers(tx, args);
      if (!authorExists) {
        throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
      }

      const { parentAuthor, quotedAuthor } = await lockPublicationTargets(tx, args);
      if (args.parentId && !parentAuthor) {
        throw new AppError("NOT_FOUND", {
          message: "The post you replied to no longer exists.",
        });
      }
      if (args.quotedPostId && !quotedAuthor) {
        throw new AppError("NOT_FOUND", { message: "The post you quoted no longer exists." });
      }

      const uploaded = args.imageUpload ? await claimPostMediaUpload(tx, args.postId) : [];
      const images = args.attachments.filter((attachment) => !attachment.videoId);
      if (
        (args.imageUpload && uploaded.length === 0) ||
        uploaded.length !== images.length ||
        !images.every((image) => uploaded.includes(image.mediaPath))
      ) {
        throw new AppError("INTERNAL_SERVER_ERROR", {
          message: "The image upload expired or was already used.",
        });
      }

      const notices = [
        noticeCte(parentAuthor, args.authorId, "reply", args.postId),
        noticeCte(quotedAuthor, args.authorId, "quote", args.postId),
      ].filter((notice): notice is SQL => notice !== undefined);

      const created = await insertPostRows(tx, args, notices);
      if (args.matchCard) await insertPostMatchCard(tx, args.postId, args.matchCard);
      if (args.steamGameCard) await insertPostSteamGameCard(tx, args.postId, args.steamGameCard);
      return created;
    }),
  );
}

/**
 * The post row, its notices and its attachments, written inside the caller's
 * transaction. Stream publication shares exactly this shape so a published
 * video's post is indistinguishable from an ordinary one.
 */
export async function insertPostRows(
  tx: PgTx,
  args: PublishPostArgs,
  notices: SQL[],
): Promise<CreatedPost> {
  const attachments = args.attachments.map(
    (attachment) => sql`(${attachment.id ?? crypto.randomUUID()}, ${attachment.position}::integer,
      ${attachment.mediaPath}, ${attachment.contentType}, ${attachment.videoId ?? null},
      ${attachment.byteSize}::integer, ${attachment.width}::integer, ${attachment.height}::integer)`,
  );
  const inserted = await tx.execute<{
    id: string;
    content: string;
    created_at: Date;
    parent_id: string | null;
    quoted_post_id: string | null;
  }>(sql`
    with ${sql.join(
      [
        sql`inserted as (
        insert into ${post} (id, author_id, content, parent_id, quoted_post_id, is_private, created_at)
        values (${args.postId}, ${args.authorId}, ${args.content}, ${args.parentId},
          ${args.quotedPostId}, ${args.isPrivate}, ${timestamp})
        returning id, content, created_at, parent_id, quoted_post_id
      )`,
        ...notices,
        ...(attachments.length > 0
          ? [
              sql`attached as (
        insert into ${postAttachment} (id, post_id, position, media_path, content_type, video_id,
          byte_size, width, height, created_at)
        select v.id, inserted.id, v.position, v.media_path, v.content_type, v.video_id,
          v.byte_size, v.width, v.height, ${timestamp}
        from inserted cross join (values ${sql.join(attachments, sql`, `)})
          as v(id, position, media_path, content_type, video_id, byte_size, width, height)
      )`,
            ]
          : []),
      ],
      sql`, `,
    )}
    select id, content, created_at, parent_id, quoted_post_id from inserted`);

  const row = inserted.rows[0];
  if (!row) throw new Error("Post publication did not return its row.");

  return {
    id: row.id,
    content: row.content,
    createdAt: new Date(row.created_at),
    parentId: row.parent_id,
    quotedPostId: row.quoted_post_id,
  };
}
