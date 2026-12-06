import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { PgDatabase } from "@my-tuums/db/pg";
import { messageAttachment, video, videoSubmission } from "@my-tuums/db/pg/schema";
import { VIDEO_MAX_DURATION_SECONDS } from "../constants.js";
import {
  insertPostRows,
  lockPublicationTargets,
  lockPublicationUsers,
  noticeCte,
  type PublishAttachment,
} from "./post-publication.js";
import { failStreamVideo } from "./stream-processing.js";
import { withTransactionRetry } from "./transactions.js";
import { effectivelyBanned } from "./visibility.js";

const playbackSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  duration: z.number().positive().max(VIDEO_MAX_DURATION_SECONDS),
  captionLanguage: z.string().min(1).nullable(),
});

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

/** Whether this video's processing outcome belongs to a message (vs a post). */
function hasMessageAttachment(videoId: string | SQL) {
  return sql`exists (select 1 from ${messageAttachment} where ${messageAttachment.videoId} = ${videoId})`;
}

/** Only authenticated, ready Stream metadata enters this boundary. */
export async function recordStreamReady(
  db: PgDatabase,
  id: string,
  uid: string,
  playback: {
    width: number;
    height: number;
    duration: number;
    captionLanguage: string | null;
  },
) {
  const verified = playbackSchema.parse(playback);
  const changed = await withTransactionRetry(() =>
    db
      .update(video)
      .set({
        state: "ready",
        playbackWidth: verified.width,
        playbackHeight: verified.height,
        playbackDurationSeconds: verified.duration,
        playbackCaptionLanguage: verified.captionLanguage,
      })
      .where(
        and(
          eq(video.id, id),
          eq(video.streamUid, uid),
          isNotNull(video.authorId),
          sql`${video.state} in ('queued', 'processing')`,
          sql`${video.expiresAt} > ${timestamp}`,
          // A destination must still exist: a post submission, or a message
          // attachment (issue #408). An orphaned processing row has nowhere to
          // publish and stays unready for expiry to fail.
          sql`(exists (select 1 from ${videoSubmission} where ${videoSubmission.videoId} = ${id})
          or ${hasMessageAttachment(id)})`,
        ),
      )
      .returning({ id: video.id }),
  );
  return changed.length === 1;
}

/**
 * Author eligibility, target visibility and the deadline are decided inside
 * the same transaction as ordinary post effects. The video is locked alone
 * after the users and target posts, then re-read; the claim is one conditional
 * UPDATE ... RETURNING, so duplicate delivery cannot mint a second post or
 * notification. Ineligible work takes the same private failure D1's batch
 * reaches.
 */
export async function publishStreamVideo(db: PgDatabase, id: string) {
  const outcome = await withTransactionRetry(() =>
    db.transaction(async (tx): Promise<"published" | "missing" | "failed"> => {
      const [pending] = await tx
        .select({
          authorId: videoSubmission.authorId,
          postId: videoSubmission.postId,
          content: videoSubmission.content,
          parentId: videoSubmission.parentId,
          quotedPostId: videoSubmission.quotedPostId,
          isPrivate: videoSubmission.isPrivate,
          byteSize: video.byteSize,
          uid: video.streamUid,
          width: video.playbackWidth,
          height: video.playbackHeight,
        })
        .from(videoSubmission)
        .innerJoin(video, eq(video.id, videoSubmission.videoId))
        .where(and(eq(video.id, id), eq(video.state, "ready")));
      if (!pending?.uid || !pending.width || !pending.height) return "missing";

      const authorExists = await lockPublicationUsers(tx, {
        authorId: pending.authorId,
        parentId: pending.parentId,
        quotedPostId: pending.quotedPostId,
      });
      if (!authorExists) return "failed";
      const { parentAuthor, quotedAuthor } = await lockPublicationTargets(tx, {
        authorId: pending.authorId,
        parentId: pending.parentId,
        quotedPostId: pending.quotedPostId,
      });
      if (pending.parentId && !parentAuthor) return "failed";
      if (pending.quotedPostId && !quotedAuthor) return "failed";

      const locked = await tx.execute<{
        state: typeof video.$inferSelect.state;
        author_id: string | null;
        stream_uid: string | null;
        post_id: string | null;
        expires_at: Date;
      }>(sql`
        select state, author_id, stream_uid, post_id, expires_at from video
        where id = ${id} for no key update`);
      const current = locked.rows[0];
      if (!current || current.state !== "ready") return "failed";
      if (
        current.author_id !== pending.authorId ||
        current.stream_uid !== pending.uid ||
        current.post_id !== null
      ) {
        return "failed";
      }
      const [submission] = await tx
        .select({ postId: videoSubmission.postId })
        .from(videoSubmission)
        .where(and(eq(videoSubmission.videoId, id), eq(videoSubmission.postId, pending.postId)));
      if (!submission) return "failed";

      const claimed = await tx
        .update(video)
        .set({ state: "published", uploadUrl: null })
        .where(
          and(
            eq(video.id, id),
            eq(video.state, "ready"),
            eq(video.authorId, pending.authorId),
            eq(video.streamUid, pending.uid),
            sql`${video.postId} is null`,
            sql`${video.expiresAt} > ${timestamp}`,
            sql`exists (select 1 from "user" where id = ${pending.authorId} and not ${effectivelyBanned})`,
          ),
        )
        .returning({ id: video.id });
      if (!claimed.length) return "failed";

      const attachment: PublishAttachment = {
        postId: pending.postId,
        position: 0,
        videoId: id,
        mediaPath: `/media/videos/${id}/master.m3u8`,
        contentType: "application/vnd.apple.mpegurl",
        // This is the accepted upload size; Stream does not expose a derivative inventory.
        byteSize: pending.byteSize,
        width: pending.width,
        height: pending.height,
      };
      const notices = [
        noticeCte(parentAuthor, pending.authorId, "reply", pending.postId),
        noticeCte(quotedAuthor, pending.authorId, "quote", pending.postId),
      ].filter((notice): notice is SQL => notice !== undefined);
      await insertPostRows(
        tx,
        {
          postId: pending.postId,
          authorId: pending.authorId,
          content: pending.content,
          parentId: pending.parentId,
          quotedPostId: pending.quotedPostId,
          isPrivate: pending.isPrivate,
          attachments: [attachment],
        },
        notices,
      );
      await tx
        .update(video)
        .set({ postId: pending.postId })
        .where(and(eq(video.id, id), sql`${video.state} = 'published'`));
      await tx.delete(videoSubmission).where(
        and(
          eq(videoSubmission.videoId, id),
          sql`exists (select 1 from video
          where id = ${id} and post_id = ${pending.postId})`,
        ),
      );
      return "published";
    }),
  );
  if (outcome === "published") return true;
  if (outcome === "failed") await failStreamVideo(db, id);
  return false;
}

/**
 * The message-shaped twin of `publishStreamVideo` (issue #408): the message
 * row already exists — it was sent while the video was still processing — so
 * publication is only the video's own terminal state. Duplicate delivery sees
 * the committed state and cannot re-publish; an expired `ready` row stays for
 * the expiry pass to fail, exactly like the post path.
 */
export async function publishMessageVideo(db: PgDatabase, id: string) {
  const changed = await withTransactionRetry(() =>
    db
      .update(video)
      .set({ state: "published", uploadUrl: null })
      .where(
        and(
          eq(video.id, id),
          eq(video.state, "ready"),
          sql`${video.expiresAt} > ${timestamp}`,
          hasMessageAttachment(id),
        ),
      )
      .returning({ id: video.id }),
  );
  return changed.length === 1;
}
