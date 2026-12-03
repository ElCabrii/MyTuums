import { ORPCError } from "@orpc/server";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { withTransactionRetry, type PgTx } from "./transactions.js";

/**
 * The Postgres port of `../post-mutations.ts`. Both writers lock the post row
 * first, then check, then write in one transaction, so two editors cannot lose
 * a version and an edit racing a delete has exactly one outcome.
 */

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

type EditTargetRow = {
  author_id: string;
  content: string;
  edited_at: Date | null;
  removed_at: Date | null;
  deleted_at: Date | null;
  has_attachment: boolean;
};

async function lockPostForEdit(tx: PgTx, postId: string): Promise<EditTargetRow | undefined> {
  const result = await tx.execute<EditTargetRow>(sql`
    select author_id, content, edited_at, removed_at, deleted_at,
      exists (select 1 from post_attachment where post_id = ${postId}) as has_attachment
    from post where id = ${postId}
    for no key update`);
  return result.rows[0];
}

/** Edit the text of the author's own post, recording the version it replaced. */
export async function editPost(db: PgDatabase, authorId: string, postId: string, content: string) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const target = await lockPostForEdit(tx, postId);
      if (!target) throw new ORPCError("NOT_FOUND", { message: "Post not found." });
      if (target.author_id !== authorId) {
        throw new ORPCError("FORBIDDEN", { message: "You can only edit your own posts." });
      }
      if (target.removed_at) {
        throw new ORPCError("BAD_REQUEST", {
          message: "This post was removed by a moderator and can no longer be edited.",
        });
      }
      if (target.deleted_at) {
        throw new ORPCError("BAD_REQUEST", {
          message: "This post was deleted and can no longer be edited.",
        });
      }
      if (content.length === 0 && !target.has_attachment) {
        throw new ORPCError("BAD_REQUEST", { message: "Post cannot be empty." });
      }

      // Equal text is an idempotent no-op: no history row, no restamp.
      if (target.content === content) {
        return {
          postId,
          content: target.content,
          editedAt: target.edited_at === null ? null : new Date(target.edited_at),
        };
      }

      const changed = await tx.execute<{ content: string; edited_at: Date }>(sql`
        with history as (
          insert into post_edit (id, post_id, content, created_at)
          values (${crypto.randomUUID()}, ${postId}, ${target.content}, ${timestamp})
          returning created_at
        )
        update post
        set content = ${content}, edited_at = (select created_at from history)
        where id = ${postId} and exists (select 1 from history)
        returning content, edited_at`);
      const row = changed.rows[0];
      if (!row) throw new Error("Post edit did not return its row.");
      return { postId, content: row.content, editedAt: new Date(row.edited_at) };
    }),
  );
}

/** A tombstone plus attachment, video-submission and Stream cleanup, atomically. */
export async function deletePost(db: PgDatabase, authorId: string, postId: string) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await tx.execute<{
        author_id: string;
        removed_at: Date | null;
        deleted_at: Date | null;
      }>(sql`
        select author_id, removed_at, deleted_at from post
        where id = ${postId}
        for no key update`);
      const target = locked.rows[0];
      if (!target) throw new ORPCError("NOT_FOUND", { message: "Post not found." });
      if (target.author_id !== authorId) {
        throw new ORPCError("FORBIDDEN", { message: "You can only delete your own posts." });
      }
      if (target.removed_at) {
        throw new ORPCError("BAD_REQUEST", {
          message: "This post was removed by a moderator and can no longer be deleted.",
        });
      }

      // A repeat delete keeps the original tombstone. D1 still re-runs the
      // conditional cleanup in that case, so this does too.
      const exercised = await tx.execute<{ deleted_at: Date }>(sql`
        update post set deleted_at = ${timestamp}
        where id = ${postId} and author_id = ${authorId}
          and removed_at is null and deleted_at is null
        returning deleted_at`);
      const deletedAt = exercised.rows[0]?.deleted_at ?? target.deleted_at;
      if (!deletedAt) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Failed to delete post." });
      }

      // The deletion trigger on post_attachment retains the storage obligation.
      await tx.execute(sql`
        with owned as (
          select 1 from post
          where id = ${postId} and author_id = ${authorId}
            and removed_at is null and deleted_at is not null
        ),
        deleted_videos as (
          select id from video where post_id = ${postId} and exists (select 1 from owned)
        ),
        attachments as (
          delete from post_attachment
          where post_id = ${postId} and exists (select 1 from owned)
        ),
        submissions as (
          delete from video_submission
          where video_id in (select id from deleted_videos)
        ),
        videos as (
          update video
          set state = 'deleted', playback_width = null, playback_height = null,
              playback_duration_seconds = null, playback_caption_language = null
          where post_id = ${postId} and exists (select 1 from owned)
        )
        select 1`);

      return { postId, deletedAt: new Date(deletedAt) };
    }),
  );
}
