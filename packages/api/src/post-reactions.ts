import { ORPCError } from "@orpc/server";
import { AppError } from "./errors.js";
import { and, eq, not, sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { post, postBookmark, postLike, postRepost, user } from "@my-tuums/db/schema";
import { POST_LIKE_BADGE_TIERS } from "./badges.js";
import { badgeTierEffect } from "./badge-stamping.js";
import { isForeignKeyViolation, withTransactionRetry, type PgTx } from "./transactions.js";
import { invisibleAuthor, privatePostHidden } from "./visibility.js";

/**
 * The Postgres port of `../post-reactions.ts` and the reaction/bookmark halves
 * of `../posts.ts`.
 *
 * A reaction locks the actor and the target's author (ID order), then the post
 * row, then lets one `INSERT ... ON CONFLICT DO NOTHING` decide. The insert's
 * RETURNING feeds the notice and the badge, so a retry mints nothing while
 * unlike → like is honestly two events. The count is the pre-statement count
 * plus the inserted row, because a CTE's sibling scans do not see its writes.
 */

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

type ReactionKind = "like" | "repost";

const reactionTable = (kind: ReactionKind) => (kind === "like" ? postLike : postRepost);

/**
 * Lock the actor and the target's author. The author is resolved by subquery
 * because the post is read in the next statement; the lock order is still
 * users by ID.
 */
async function lockReactionUsers(tx: PgTx, actorId: string, postId: string) {
  const locked = await tx.execute<{ id: string }>(sql`
    select id from "user"
    where id = any(array[${actorId},
      (select author_id from ${post} where id = ${postId})]::text[])
    order by id
    for no key update`);
  if (!locked.rows.some((row) => row.id === actorId)) {
    throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
  }
}

/** Lock the post row and re-read visibility under that lock; null means refuse. */
async function lockVisiblePost(tx: PgTx, actorId: string, postId: string) {
  const result = await tx.execute<{ author_id: string }>(sql`
    select ${post.authorId} from ${post}
    inner join ${user} on ${user.id} = ${post.authorId}
    where ${post.id} = ${postId}
      and not ${invisibleAuthor(actorId)}
      and not ${privatePostHidden(actorId)}
    for no key update`);
  return result.rows[0]?.author_id;
}

export async function addPostReaction(
  db: PgDatabase,
  args: { postId: string; actorId: string; kind: ReactionKind },
): Promise<number> {
  const reaction = reactionTable(args.kind);
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await lockReactionUsers(tx, args.actorId, args.postId);
      const authorId = await lockVisiblePost(tx, args.actorId, args.postId);
      if (!authorId) throw new AppError("NOT_FOUND", { message: "Post not found." });

      const effects: SQL[] = [
        sql`reaction as (
          insert into ${reaction} (post_id, user_id, created_at)
          values (${args.postId}, ${args.actorId}, ${timestamp})
          on conflict do nothing
          returning user_id
        )`,
      ];
      if (authorId !== args.actorId) {
        effects.push(sql`notice as (
          insert into notification (id, recipient_id, actor_id, type, post_id, created_at)
          select ${crypto.randomUUID()}, ${authorId}, ${args.actorId}, ${args.kind},
            ${args.postId}, ${timestamp}
          from reaction where ${args.actorId} <> ${authorId}
        )`);
      }
      if (args.kind === "like") {
        effects.push(
          badgeTierEffect({
            userId: authorId,
            tiers: POST_LIKE_BADGE_TIERS,
            count: sql<number>`(select count(*) from ${reaction} where post_id = ${args.postId})
              + (select count(*) from reaction)`,
          }),
        );
      }

      const result = await tx.execute<{ count: number }>(sql`
        with ${sql.join(effects, sql`, `)}
        select (select count(*) from ${reaction} where post_id = ${args.postId})
          + (select count(*) from reaction) as count`);
      return result.rows[0]?.count ?? 0;
    }),
  );
}

/**
 * Remove the caller's reaction. No visibility lock: the row is the caller's
 * own, and a saved like must stay removable after losing visibility. The count
 * is read through full visibility, so a hidden target answers 0.
 */
export async function removePostReaction(
  db: Pick<PgDatabase, "select" | "delete">,
  args: { postId: string; actorId: string; kind: ReactionKind },
): Promise<number> {
  const reaction = reactionTable(args.kind);
  await db
    .delete(reaction)
    .where(and(eq(reaction.postId, args.postId), eq(reaction.userId, args.actorId)));

  const [target] = await db
    .select({
      count: sql<number>`(select count(*) from ${reaction} where ${reaction.postId} = ${args.postId})`,
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(
      and(
        eq(post.id, args.postId),
        not(invisibleAuthor(args.actorId)),
        not(privatePostHidden(args.actorId)),
      ),
    )
    .limit(1);
  return target?.count ?? 0;
}

/** The deleted-actor answer, matching `addPostReaction`'s lock check. */
function deletedActor(): ORPCError<"INTERNAL_SERVER_ERROR", undefined> {
  return new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
}

/** Save a post to the caller's private bookmarks; refuses an invisible target. */
export async function addPostBookmark(
  db: Pick<PgDatabase, "select" | "insert">,
  postId: string,
  userId: string,
) {
  // One read resolves the target and whether the actor still exists. The
  // insert's foreign keys can still lose a race with a hard delete, so the
  // catch below re-checks both sides and answers a domain error.
  const [target] = await db
    .select({
      id: post.id,
      actorExists: sql<boolean>`exists (select 1 from "user" where id = ${userId})`,
    })
    .from(post)
    .innerJoin(user, eq(user.id, post.authorId))
    .where(and(eq(post.id, postId), not(invisibleAuthor(userId)), not(privatePostHidden(userId))))
    .limit(1);

  if (!target) {
    const [actor] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId)).limit(1);
    if (!actor) throw deletedActor();
    throw new AppError("NOT_FOUND", { message: "Post not found." });
  }
  if (!target.actorExists) throw deletedActor();

  try {
    await db.insert(postBookmark).values({ postId, userId }).onConflictDoNothing();
  } catch (error) {
    if (!(error instanceof Error) || !isForeignKeyViolation(error)) throw error;
    const [actor] = await db.select({ id: user.id }).from(user).where(eq(user.id, userId)).limit(1);
    if (!actor) throw deletedActor();
    const [stillThere] = await db
      .select({ id: post.id })
      .from(post)
      .where(eq(post.id, postId))
      .limit(1);
    if (!stillThere) throw new AppError("NOT_FOUND", { message: "Post not found." });
    throw error;
  }
  return { postId, viewerHasBookmarked: true };
}

/** Remove the caller's own bookmark; deliberately no target check. */
export async function removePostBookmark(
  db: Pick<PgDatabase, "delete">,
  postId: string,
  userId: string,
) {
  await db
    .delete(postBookmark)
    .where(and(eq(postBookmark.postId, postId), eq(postBookmark.userId, userId)));
  return { postId, viewerHasBookmarked: false };
}
