import { and, eq, isNull, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { video, videoCleanup, videoSubmission } from "@my-tuums/db/schema";
import { caughtError, StreamError, type StreamFailure, type StreamService } from "./stream.js";
import { withTransactionRetry } from "./transactions.js";

const timestamp = sql`date_trunc('milliseconds', clock_timestamp())`;

/** Expired unsubmitted uploads lose their capability and record cleanup atomically. */
export async function expireStreamUploads(db: PgDatabase): Promise<number> {
  const expired = await withTransactionRetry(() =>
    db
      .update(video)
      .set({ state: "cancelled", uploadUrl: null })
      .where(
        sql`${video.id} in (select id from video where stream_creator_id is not null
      and state in ('uploading', 'uploaded') and expires_at <= ${timestamp}
      order by expires_at, id limit 50)`,
      )
      .returning({ id: video.id }),
  );
  return expired.length;
}

/**
 * Deletions are idempotent and scoped by the pre-recorded creator identity.
 * Keep an empty cleanup tombstone for 24 hours: a timed-out provider create can
 * become visible after its first recovery scan. No account/post FK owns this
 * debt. The provider calls happen outside the transaction; the cleanup row is
 * claimed by a conditional DELETE ... RETURNING before its dependent rows go,
 * so a concurrent cleaner cannot erase a tombstone the other one still owns.
 */
export async function cleanStreamUploads(
  db: PgDatabase,
  stream: Pick<StreamService, "remove" | "findUploads">,
) {
  const due = await db
    .select()
    .from(videoCleanup)
    .where(sql`${videoCleanup.nextAttemptAt} <= ${timestamp}`)
    .orderBy(videoCleanup.nextAttemptAt, videoCleanup.videoId)
    .limit(10);
  let cleaned = 0;
  let deferred = 0;
  for (const debt of due) {
    const unchanged = and(
      eq(videoCleanup.videoId, debt.videoId),
      debt.streamUid === null
        ? isNull(videoCleanup.streamUid)
        : eq(videoCleanup.streamUid, debt.streamUid),
    );
    try {
      if (debt.streamUid) await stream.remove(debt.videoId, debt.streamUid);
      const remaining = await stream.findUploads(debt.videoId);
      for (const uid of remaining) await stream.remove(debt.videoId, uid);
      if (remaining.length === 0) {
        const claimed = await withTransactionRetry(() =>
          db.transaction(async (tx) => {
            const removed = await tx
              .delete(videoCleanup)
              .where(
                and(
                  unchanged,
                  sql`${videoCleanup.createdAt}
                    <= ${timestamp} - interval '1 day'`,
                ),
              )
              .returning({ videoId: videoCleanup.videoId });
            if (!removed.length) return false;
            await tx.delete(videoSubmission).where(
              sql`${videoSubmission.videoId} in (select id from video
                  where id = ${debt.videoId}
                  and (author_id is null or state in ('failed', 'cancelled', 'deleted')))`,
            );
            await tx
              .delete(video)
              .where(
                and(
                  eq(video.id, debt.videoId),
                  sql`(${video.authorId} is null or ${video.state} in ('failed', 'cancelled', 'deleted'))`,
                  sql`not exists (select 1 from video_cleanup where video_id = ${debt.videoId})`,
                ),
              );
            return true;
          }),
        );
        if (claimed) {
          cleaned += 1;
        } else {
          await db
            .update(videoCleanup)
            .set({ nextAttemptAt: sql`${timestamp} + interval '1 hour'` })
            .where(unchanged);
        }
      } else {
        await db
          .update(videoCleanup)
          .set({ nextAttemptAt: sql`${timestamp} + interval '1 hour'` })
          .where(unchanged);
      }
    } catch (error) {
      deferred += 1;
      await db
        .update(videoCleanup)
        .set({
          attempts: sql`${videoCleanup.attempts} + 1`,
          nextAttemptAt: sql`${timestamp}
            + least(3600000, 30000 * power(2, least(${videoCleanup.attempts}, 7)))
            * interval '1 millisecond'`,
        })
        .where(unchanged);
      // The kind of failure only: provider messages may carry URLs or tokens.
      const { errorClass } = caughtError.parse(error);
      const failure: StreamFailure = error instanceof StreamError ? error.failure : { errorClass };
      const reason =
        error instanceof StreamError
          ? error.reason
          : error instanceof Error
            ? errorClass
            : "unknown";
      console.error({
        event: "stream_cleanup_deferred",
        level: "error",
        service: "jobs",
        reason,
        // Only the keys that are known: operation, status, errorClass.
        ...failure,
        attempts: debt.attempts + 1,
        hasStreamUid: debt.streamUid !== null,
      });
    }
  }
  return { scanned: due.length, cleaned, deferred };
}
