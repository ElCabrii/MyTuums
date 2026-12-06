import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { video, videoSubmission } from "@my-tuums/db/pg/schema";
import { notificationInsert } from "./notification-writer.js";
import { withTransactionRetry } from "./transactions.js";

const processingStates = ["queued", "processing", "ready"] as const;
const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;
const expired = sql`${video.expiresAt} <= ${timestamp}`;

/**
 * Provider failures and the processing deadline use the same terminal commit.
 * The video row is locked alone first; the transition's trigger records Stream
 * cleanup, and the notification and erasure of private text/captions commit or
 * roll back with it. A cancelled or published video cannot be failed by a late
 * provider response or duplicate Workflow.
 */
export async function failStreamVideo(db: PgDatabase, id: string, onlyExpired = false) {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const [initial] = await tx
        .select({ authorId: videoSubmission.authorId })
        .from(videoSubmission)
        .where(eq(videoSubmission.videoId, id));
      // Users before video: account deletion locks the user and cascades into
      // this row, so taking the video first would be a deadlock.
      if (initial) {
        await tx.execute(
          sql`select id from "user" where id = ${initial.authorId} for no key update`,
        );
      }
      const locked = await tx.execute<{
        state: typeof video.$inferSelect.state;
        stream_creator_id: string | null;
        expires_at: Date;
      }>(sql`
        select state, stream_creator_id, expires_at from video
        where id = ${id} for no key update`);
      const row = locked.rows[0];
      if (!row || !row.stream_creator_id) return false;
      if (!processingStates.some((state) => state === row.state)) return false;

      const changed = await tx
        .update(video)
        .set({
          state: "failed",
          uploadUrl: null,
          playbackWidth: null,
          playbackHeight: null,
          playbackDurationSeconds: null,
          playbackCaptionLanguage: null,
        })
        .where(
          and(
            eq(video.id, id),
            isNotNull(video.streamCreatorId),
            inArray(video.state, [...processingStates]),
            onlyExpired ? expired : undefined,
          ),
        )
        .returning({ id: video.id });
      if (!changed.length) return false;

      const [submission] = await tx
        .select({ authorId: videoSubmission.authorId })
        .from(videoSubmission)
        .where(eq(videoSubmission.videoId, id));
      if (submission) {
        await notificationInsert(tx, {
          recipientId: submission.authorId,
          actorId: null,
          type: "video_failed",
          videoId: id,
        });
      }
      await tx.delete(videoSubmission).where(eq(videoSubmission.videoId, id));
      return true;
    }),
  );
}

/** The database clock enforces the deadline even when no Workflow is running. */
export async function expireStreamProcessing(db: PgDatabase) {
  const due = await db
    .select({ id: video.id })
    .from(video)
    .where(
      and(isNotNull(video.streamCreatorId), inArray(video.state, [...processingStates]), expired),
    )
    .orderBy(video.expiresAt, video.id)
    .limit(50);
  let failed = 0;
  for (const candidate of due) if (await failStreamVideo(db, candidate.id, true)) failed += 1;
  return { scanned: due.length, failed };
}
