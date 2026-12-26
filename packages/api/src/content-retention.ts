import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import {
  DELETED_CONTENT_RETENTION_DAYS,
  EXPIRED_SESSION_RETENTION_MONTHS,
  MATCH_CARD_RETENTION_MONTHS,
} from "./constants.js";
import { reportedFiles } from "./message-media.js";
import { releasePostMedia } from "./post-mutations.js";
import { withTransactionRetry, type PgTx } from "./transactions.js";

/**
 * Permanent erasure (docs/product.md, "Content people deleted"): what an author
 * deleted, groups nobody is in, and expired logins; and old match cards and stale
 * link cards, which `CONTENT_ERASURE` does not hold back. Each function is one bounded,
 * restartable step of the daily pruning job. Everything is decided on the
 * database clock and nothing can be undone.
 *
 * An open moderation case keeps the content it is about, and files named by any stored report stay until
 * `pruneModerationRecords` deletes that report.
 */

/** The jobs Worker's `CONTENT_ERASURE`: anything but the two values stops the run. */
export function isContentErasureOn(value: string | undefined): boolean {
  if (value === "on") return true;
  if (value === "off") return false;
  throw new Error('CONTENT_ERASURE must be "on" or "off".');
}

const cutoff = sql`clock_timestamp() - ${DELETED_CONTENT_RETENTION_DAYS} * interval '1 day'`;

/**
 * Runs `run` while no report or appeal can be written. The statements after the
 * lock see every committed one, and `reportContent` takes the conflicting lock
 * before it copies its evidence, so a report is either respected or sees the
 * content already gone. Row locks below skip busy rows, so nobody waits long.
 */
function whileCasesHoldStill<T>(db: PgDatabase, run: (tx: PgTx) => Promise<T>): Promise<T> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      await tx.execute(sql`lock table report, appeal in share mode`);
      return run(tx);
    }),
  );
}

/** Posts an open case shows: its target, and the post that target quotes. */
const casePosts = sql`open_case as (
    select target_id as id from report where target_type = 'post' and resolved_at is null
    union
    select ma.target_id from appeal a join moderation_action ma on ma.id = a.action_id
    where a.status = 'open' and ma.target_type = 'post'
  ), case_post as (
    select id from open_case
    union
    select p.quoted_post_id from post p join open_case on open_case.id = p.id
    where p.quoted_post_id is not null
  )`;
const erasablePost = sql`p.deleted_at <= ${cutoff}
  and not exists (select 1 from case_post where case_post.id = p.id)`;

/** Every file a stored message report names, context messages included. */
const evidence = sql`evidence as materialized (
    select distinct attachment ->> 'url' as url from ${reportedFiles}
    where r.target_type = 'message'
  )`;
const erasableMessage = sql`m.deleted_at <= ${cutoff}
  and not exists (select 1 from report r
    where r.target_type = 'message' and r.target_id = m.id and r.resolved_at is null)`;

/**
 * Erases the text, edit history and files of posts and messages their author
 * deleted more than 30 days ago, at most `batchSize` rows of each. The row stays
 * as the tombstone that replies, quotes, likes and message order rely on.
 */
export async function eraseDeletedContent(db: PgDatabase, batchSize = 1_000) {
  return whileCasesHoldStill(db, async (tx) => {
    const posts = await tx.execute(sql`
      with ${casePosts}
      update post set content = '', edited_at = null
      where id in (
        select p.id from post p
        where (p.content <> '' or p.edited_at is not null) and ${erasablePost}
        limit ${batchSize} for update of p skip locked)`);
    const edits = await tx.execute(sql`
      with ${casePosts}
      delete from post_edit where id in (
        select e.id from post_edit e join post p on p.id = e.post_id
        where ${erasablePost}
        limit ${batchSize} for update of e, p skip locked)`);
    // Deleting a post releases its media at once; only posts a moderator had
    // already removed, from before that was refused, can still hold some.
    const withMedia = await tx.execute<{ id: string }>(sql`
      with ${casePosts}
      select p.id from post p
      where exists (select 1 from post_attachment a where a.post_id = p.id) and ${erasablePost}
      limit ${batchSize} for update of p skip locked`);
    if (withMedia.rows.length > 0) {
      await releasePostMedia(
        tx,
        withMedia.rows.map((row) => row.id),
      );
    }
    const messages = await tx.execute(sql`
      update message set body = '' where id in (
        select m.id from message m
        where m.body <> '' and ${erasableMessage}
        limit ${batchSize} for update of m skip locked)`);
    // The attachment's own triggers record the file and Stream cleanup.
    const files = await tx.execute(sql`
      with ${evidence}
      delete from message_attachment where id in (
        select a.id from message_attachment a join message m on m.id = a.message_id
        where ${erasableMessage}
          and not exists (select 1 from evidence where evidence.url = a.media_path)
        limit ${batchSize} for update of a, m skip locked)`);
    const counts = [posts, edits, withMedia, messages, files].map((result) => result.rowCount ?? 0);
    return {
      erased: counts.reduce((total, count) => total + count, 0),
      hasMore: counts.some((count) => count === batchSize),
    };
  });
}

/**
 * A group nobody is in, and nobody has been for 30 days. Joining and inviting
 * both need a joined member, so it can never fill again. Leaving and removal
 * stamp `departed_at`; so does declining, which is nobody leaving and is ignored.
 * A deleted account's membership row goes with it, so then the group's last other
 * trace decides; that account had been closed for its own 30 days first.
 */
const abandonedGroup = sql`c.kind = 'group'
  and not exists (select 1 from conversation_participant p
    where p.conversation_id = c.id and p.membership = 'joined')
  and greatest(c.last_message_at,
    (select max(greatest(
        case when p.membership <> 'declined' then p.departed_at end, p.invited_at))
      from conversation_participant p where p.conversation_id = c.id)) <= ${cutoff}`;
/** A reported message stays while its report does: retention reads its sender. */
const unreportedMessage = sql`not exists (select 1 from report r
    where r.target_type = 'message' and r.target_id = m.id)
  and not exists (select 1 from message_attachment a join evidence on evidence.url = a.media_path
    where a.message_id = m.id)`;

/**
 * Deletes abandoned groups: at most `batchSize` messages, then each group left
 * with none. A group holding evidence keeps those messages until their report is
 * deleted, and goes on a later run.
 */
export async function deleteAbandonedGroups(db: PgDatabase, batchSize = 1_000) {
  return whileCasesHoldStill(db, async (tx) => {
    // Locked first, checked again after: a join holds this same row lock.
    const locked = await tx.execute<{ id: string }>(sql`
      with ${evidence}
      select c.id from conversation c
      where ${abandonedGroup}
        and (not exists (select 1 from message m where m.conversation_id = c.id)
          or exists (select 1 from message m
            where m.conversation_id = c.id and ${unreportedMessage}))
      limit ${batchSize} for update of c skip locked`);
    if (locked.rows.length === 0) return { messages: 0, groups: 0, hasMore: false };
    const ids = sql.param(locked.rows.map((row) => row.id));
    const messages = await tx.execute(sql`
      with ${evidence}
      delete from message where id in (
        select m.id from message m join conversation c on c.id = m.conversation_id
        where c.id = any(${ids}) and ${abandonedGroup} and ${unreportedMessage}
        limit ${batchSize})`);
    const groups = await tx.execute(sql`
      delete from conversation c
      where c.id = any(${ids}) and ${abandonedGroup}
        and not exists (select 1 from message m where m.conversation_id = c.id)`);
    return {
      messages: messages.rowCount ?? 0,
      groups: groups.rowCount ?? 0,
      hasMore: messages.rowCount === batchSize || locked.rows.length === batchSize,
    };
  });
}

/** Deletes logins (IP address, browser) twelve months after they expired. */
export async function deleteExpiredSessions(db: Pick<PgDatabase, "execute">, batchSize = 5_000) {
  const deleted = await db.execute(sql`
    delete from session where id in (
      select id from session
      where expires_at <= clock_timestamp()
        - ${EXPIRED_SESSION_RETENTION_MONTHS} * interval '1 month'
      limit ${batchSize} for update skip locked)`);
  return { deleted: deleted.rowCount ?? 0, hasMore: deleted.rowCount === batchSize };
}

/**
 * Deletes posted match cards 13 months after the match, however recent the post.
 * The post stays. A card in an open case goes too: the limit has no exception.
 */
export async function pruneExpiredPostMatchCards(
  db: Pick<PgDatabase, "execute">,
  batchSize = 5_000,
) {
  const deleted = await db.execute(sql`
    delete from post_match_card where post_id in (
      select post_id from post_match_card
      where match_started_at < clock_timestamp()
        - ${MATCH_CARD_RETENTION_MONTHS} * interval '1 month'
      order by match_started_at
      limit ${batchSize} for update skip locked)`);
  return { deleted: deleted.rowCount ?? 0, hasMore: deleted.rowCount === batchSize };
}

const LINK_CARD_RETENTION_DAYS = 90;

/**
 * Deletes link cards 90 days after their last fetch, and queues their stored
 * images for cleanup here because no trigger covers a deleted card. This is a
 * cache, not something a person deleted: the next signed-in view of the link
 * fetches it again. A purged card is a moderator's decision and is kept.
 */
export async function deleteStaleLinkCards(db: Pick<PgDatabase, "execute">, batchSize = 1_000) {
  // shortcut: fetched_at has no index, so a batch reads the whole table; add one past ~1M links.
  const result = await db.execute<{ deleted: number }>(sql`
    with stale as (
      delete from link_card where id in (
        select id from link_card
        where purged_at is null
          and fetched_at <= clock_timestamp() - ${LINK_CARD_RETENTION_DAYS} * interval '1 day'
        limit ${batchSize} for update skip locked)
      returning url, image_media_path
    ), queued as (
      insert into media_intent (id, scope, kind, paths, ready_at)
      select gen_random_uuid()::text, 'link:' || url, 'cleanup', array[image_media_path],
        date_trunc('milliseconds', clock_timestamp())
      from stale where image_media_path is not null
    )
    select count(*)::int as deleted from stale`);
  const deleted = result.rows[0]?.deleted ?? 0;
  return { deleted, hasMore: deleted === batchSize };
}
