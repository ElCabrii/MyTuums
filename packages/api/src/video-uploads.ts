import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { video, videoCleanup, videoSubmission } from "@my-tuums/db/schema";
import { VIDEO_MAX_BYTES, VIDEO_MAX_UNFINISHED_UPLOADS } from "./constants.js";
import type { StreamService } from "./stream.js";
import type { JobDispatcher } from "./jobs.js";
import { submitVideo, VideoLifecycleError } from "./video-lifecycle.js";
import { withTransactionRetry, type PgTx } from "./transactions.js";

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

/** Lock the owner first (users by ID), then its video, in that order. */
async function lockVideo(tx: PgTx, id: string, authorId: string) {
  await tx.execute(sql`select id from "user" where id = ${authorId} for no key update`);
  const locked = await tx.execute<{
    id: string;
    author_id: string | null;
    state: typeof video.$inferSelect.state;
    stream_creator_id: string;
    stream_uid: string | null;
    upload_url: string | null;
    byte_size: number;
    post_id: string | null;
    expires_at: Date;
  }>(sql`
    select id, author_id, state, stream_creator_id, stream_uid, upload_url, byte_size,
      post_id, expires_at
    from video where id = ${id} for no key update`);
  return locked.rows[0];
}

/**
 * The one cancel transition, run inside the caller's transaction: the state
 * change fires the database trigger that records the Stream cleanup debt, so no
 * provider call happens here. `begin` reuses it to discard the oldest draft.
 */
async function cancelIn(tx: PgTx, id: string, authorId: string): Promise<void> {
  const row = await lockVideo(tx, id, authorId);
  if (!row || row.author_id !== authorId) throw new VideoLifecycleError("not_found");
  if (row.state === "published") throw new VideoLifecycleError("unavailable");
  await tx
    .update(video)
    .set({
      state: "cancelled",
      uploadUrl: null,
      playbackWidth: null,
      playbackHeight: null,
      playbackDurationSeconds: null,
      playbackCaptionLanguage: null,
    })
    .where(
      and(
        eq(video.id, id),
        eq(video.authorId, authorId),
        notInArray(video.state, ["published", "failed", "cancelled", "deleted"]),
      ),
    );
  await tx.delete(videoSubmission).where(
    sql`${videoSubmission.videoId} in (select id from video
        where id = ${id} and author_id = ${authorId} and state = 'cancelled')`,
  );
}

/** Native Stream uploads; post text is stored only by explicit submission. */
export function createVideoUploads(db: PgDatabase, stream: StreamService, jobs: JobDispatcher) {
  async function owned(id: string, authorId: string) {
    const [row] = await db
      .select()
      .from(video)
      .where(and(eq(video.id, id), eq(video.authorId, authorId)));
    if (!row) throw new VideoLifecycleError("not_found");
    if (!row.streamCreatorId || ["failed", "cancelled", "deleted"].includes(row.state))
      throw new VideoLifecycleError("unavailable");
    if (["uploading", "uploaded"].includes(row.state) && row.expiresAt.getTime() <= Date.now())
      throw new VideoLifecycleError("unavailable");
    return row;
  }

  async function cancel(id: string, authorId: string): Promise<void> {
    await withTransactionRetry(() => db.transaction((tx) => cancelIn(tx, id, authorId)));
  }

  return {
    async begin(authorId: string, byteSize: number) {
      if (!Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > VIDEO_MAX_BYTES)
        throw new VideoLifecycleError("unavailable");
      const id = crypto.randomUUID();
      // Lock the owner, then count, evict and insert in the same transaction, so two
      // requests at once cannot both take the last place or evict the same video.
      const created = await withTransactionRetry(() =>
        db.transaction(async (tx) => {
          const author = await tx.execute(
            sql`select id from "user" where id = ${authorId} for no key update`,
          );
          if (!author.rows[0]) throw new VideoLifecycleError("not_found");
          const counted = await tx.execute<{ n: number }>(sql`
            select count(*)::int as n from video
            where author_id = ${authorId} and state in ('uploading', 'uploaded')
              and expires_at > ${timestamp}`);
          if ((counted.rows[0]?.n ?? 0) >= VIDEO_MAX_UNFINISHED_UPLOADS) {
            // A finished upload that was never posted lives only in a page's memory,
            // which a reload loses; discard the oldest one instead of locking the
            // person out. Three uploads still in progress are refused.
            const oldest = await tx.execute<{ id: string }>(sql`
              select id from video
              where author_id = ${authorId} and state = 'uploaded' and expires_at > ${timestamp}
              order by created_at, id limit 1`);
            if (!oldest.rows[0]) return null;
            await cancelIn(tx, oldest.rows[0].id, authorId);
          }
          const [row] = await tx
            .insert(video)
            .values({
              id,
              authorId,
              state: "uploading",
              byteSize,
              streamCreatorId: stream.creatorId(id),
              expiresAt: sql`${timestamp} + interval '1 day'`,
              createdAt: sql`${timestamp}`,
            })
            .returning();
          return row ?? null;
        }),
      );
      if (!created) throw new VideoLifecycleError("limit");

      try {
        const capability = await stream.createUpload(id, byteSize, created.expiresAt);
        const registered = await withTransactionRetry(() =>
          db
            .update(video)
            .set({ streamUid: capability.uid, uploadUrl: capability.uploadUrl })
            .where(
              and(
                eq(video.id, id),
                eq(video.authorId, authorId),
                eq(video.state, "uploading"),
                sql`${video.expiresAt} > ${timestamp}`,
              ),
            )
            .returning({ id: video.id }),
        );
        if (!registered.length) {
          // Account deletion/cleanup can win while Stream is creating the resource.
          await db
            .insert(videoCleanup)
            .values({
              videoId: id,
              streamUid: capability.uid,
              nextAttemptAt: sql`${timestamp}`,
              createdAt: sql`${timestamp}`,
            })
            .onConflictDoUpdate({
              target: videoCleanup.videoId,
              set: { streamUid: capability.uid, nextAttemptAt: sql`${timestamp}` },
            });
          throw new VideoLifecycleError("unavailable");
        }
        return { id, byteSize, expiresAt: created.expiresAt };
      } catch (error) {
        // Even an unknown provider UID is recoverable through the pre-recorded creator ID.
        await cancel(id, authorId).catch(() => {
          console.error({ event: "video_cancel_deferred", videoId: id });
        });
        throw error;
      }
    },
    async status(id: string, authorId: string) {
      const row = await owned(id, authorId);
      return {
        id,
        state: row.state,
        byteSize: row.byteSize,
        expiresAt: row.expiresAt,
        postId: row.postId,
        uploadUrl: row.state === "uploading" ? row.uploadUrl : null,
      };
    },
    async finish(id: string, authorId: string) {
      const row = await owned(id, authorId);
      if (row.state !== "uploading") return { id, state: row.state };
      if (!row.streamUid) throw new VideoLifecycleError("not_ready");
      const status = await stream.status(id, row.streamUid);
      if (!status || status.failed) {
        await cancel(id, authorId);
        throw new VideoLifecycleError("unavailable");
      }
      if (!status.uploaded) throw new VideoLifecycleError("not_ready");
      await withTransactionRetry(() =>
        db
          .update(video)
          .set({ state: "uploaded", uploadUrl: null })
          .where(
            and(
              eq(video.id, id),
              eq(video.authorId, authorId),
              eq(video.state, "uploading"),
              sql`${video.expiresAt} > ${timestamp}`,
            ),
          ),
      );
      const current = await owned(id, authorId);
      if (current.state === "uploading") throw new VideoLifecycleError("not_ready");
      return { id, state: current.state };
    },
    cancel,
    submit(args: Parameters<typeof submitVideo>[2]) {
      return submitVideo(db, jobs, args);
    },
    pending(authorId: string) {
      return db
        .select({
          id: videoSubmission.postId,
          videoId: video.id,
          content: videoSubmission.content,
          parentId: videoSubmission.parentId,
          quotedPostId: videoSubmission.quotedPostId,
          isPrivate: videoSubmission.isPrivate,
          createdAt: videoSubmission.createdAt,
        })
        .from(videoSubmission)
        .innerJoin(video, eq(video.id, videoSubmission.videoId))
        .where(eq(videoSubmission.authorId, authorId))
        .orderBy(desc(videoSubmission.createdAt));
    },
  };
}
export type VideoUploads = ReturnType<typeof createVideoUploads>;
