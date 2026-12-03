import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { videoSubmission } from "@my-tuums/db/pg/schema";
import { jobIntentInsert, type JobDispatcher } from "./jobs.js";
import { withTransactionRetry } from "./transactions.js";

export class VideoLifecycleError extends Error {
  constructor(readonly reason: "not_found" | "not_ready" | "unavailable" | "limit") {
    super("The video is unavailable for this action.");
    this.name = "VideoLifecycleError";
  }
}

/**
 * Explicit submit is the only operation that stores post text or queues work.
 * The author is locked first (users by ID), then the video, and the
 * submission, the queued state and the job obligation commit together or not
 * at all. A retry finds its existing submission and returns the same pending
 * post id without writing again.
 */
export async function submitVideo(
  db: PgDatabase,
  jobs: JobDispatcher,
  args: {
    videoId: string;
    authorId: string;
    content: string;
    parentId: string | null;
    quotedPostId: string | null;
    isPrivate: boolean;
    caption: string | null;
    captionLanguage: string | null;
  },
) {
  const postId = crypto.randomUUID();
  const jobId = `video-${args.videoId}`;
  const result = await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`select id from "user" where id = ${args.authorId} for no key update`);
      const locked = await tx.execute<{
        id: string;
        state: string;
        post_id: string | null;
        expires_at: Date;
      }>(sql`
        select id, state, post_id, expires_at from video
        where id = ${args.videoId} and author_id = ${args.authorId}
        for no key update`);
      const row = locked.rows[0];
      if (!row) throw new VideoLifecycleError("not_found");
      if (row.state === "published" && row.post_id) {
        return { id: row.post_id, videoId: args.videoId, status: "published" as const };
      }

      const [pending] = await tx
        .select({ postId: videoSubmission.postId })
        .from(videoSubmission)
        .where(sql`${videoSubmission.videoId} = ${args.videoId}`);
      if (pending) {
        return { id: pending.postId, videoId: args.videoId, status: "pending" as const };
      }

      const accepted = await tx.execute<{ video_id: string }>(sql`
        insert into video_submission
          (video_id, author_id, post_id, content, parent_id, quoted_post_id, is_private, caption, caption_language, created_at)
        select ${args.videoId}, ${args.authorId}, ${postId}, ${args.content}, ${args.parentId},
          ${args.quotedPostId}, ${args.isPrivate}, ${args.caption}, ${args.captionLanguage},
          date_trunc('milliseconds', clock_timestamp())
        from video
        where id = ${args.videoId} and author_id = ${args.authorId} and state = 'uploaded'
          and expires_at > date_trunc('milliseconds', clock_timestamp())
        on conflict (video_id) do nothing
        returning video_id`);
      if (!accepted.rows[0]) throw new VideoLifecycleError("not_ready");

      await tx.execute(sql`
        update video set state = 'queued',
          expires_at = date_trunc('milliseconds', clock_timestamp()) + interval '30 minutes'
        where id = ${args.videoId} and state = 'uploaded'
          and exists (select 1 from video_submission
            where video_id = ${args.videoId} and post_id = ${postId})`);
      await jobIntentInsert(tx, { id: jobId, kind: "video", entityId: args.videoId });
      return { id: postId, videoId: args.videoId, status: "pending" as const };
    }),
  );

  if (result.status === "pending") {
    // Commit first. Recovery owns a missing/ambiguous Workflow creation acknowledgement.
    await jobs.dispatch(jobId).catch(() => {
      console.error({ event: "video_dispatch_deferred", videoId: args.videoId });
    });
  }
  return result;
}
