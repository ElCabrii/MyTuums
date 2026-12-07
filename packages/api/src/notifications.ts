import { ORPCError } from "@orpc/server";
import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import {
  moderationAction,
  notification,
  notificationLastSeen,
  post,
  user,
} from "@my-tuums/db/schema";
import { z } from "zod";
import {
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_PAGE_SIZE_MAX,
  CURSOR_MAX_ENCODED_LENGTH,
} from "./constants.js";
import { createCursorCodec } from "./cursor.js";
import { keysetPage } from "./pagination.js";
import { postAttachmentsSelection, type PostAttachment } from "./post-media.js";
import { withinNotificationRetention } from "./notification-retention.js";
import { visibleNotification } from "./notification-visibility.js";
import { privatePostHidden } from "./visibility.js";
import { userCardColumns } from "./users.js";

/**
 * The Postgres port of the read half of `../notifications.ts`: the newest-first
 * keyset list, the damped badge, the mark-read cursor, and the recipient's own
 * deletes. Writes that mint notifications ride their cause's transaction and
 * are not this module's.
 */

const notificationCursor = createCursorCodec(z.uuid());

/**
 * One tick per actor, type and clock minute for user-caused rows; actionable
 * and system rows (follow requests, moderation, video failures) each tick.
 * `jsonb_build_array` keeps tuple boundaries and nulls apart exactly as D1's
 * `json_array` did.
 */
const badgeTickKey = sql`jsonb_build_array(
  case when ${notification.type} in ('moderation', 'follow_request', 'video_failed')
    then ${notification.id} end,
  ${notification.actorId},
  ${notification.type},
  floor(extract(epoch from ${notification.createdAt}) / 60)
)`;

const listInput = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.number().int().min(1).max(NOTIFICATION_PAGE_SIZE_MAX).default(NOTIFICATION_PAGE_SIZE),
});

export const NOTIFICATION_TYPES = [
  "like",
  "reply",
  "repost",
  "quote",
  "follow",
  "follow_request",
  "moderation",
  "video_failed",
] as const;

/** One of the eight notification type codes. */
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export type NotificationListInput = z.input<typeof listInput>;

/** List the recipient's visible, retained notifications, newest first. */
export async function listNotifications(
  db: Pick<PgDatabase, "select">,
  args: { viewerId: string } & NotificationListInput,
) {
  const parsed = listInput.parse({ cursor: args.cursor, limit: args.limit });
  const targetPost = alias(post, "target_post");
  const selection = {
    id: notification.id,
    type: notification.type,
    read: sql<boolean>`${notificationLastSeen.seenAt} is not null and ${notification.createdAt} <= ${notificationLastSeen.seenAt}`.mapWith(
      Boolean,
    ),
    createdAt: notification.createdAt,
    postId: notification.postId,
    postContent: sql<string | null>`case
      when ${post.removedAt} is not null or ${post.deletedAt} is not null then null
      when ${privatePostHidden(args.viewerId)} then null
      else ${post.content}
    end`,
    postAttachments: sql<PostAttachment[]>`case
      when ${privatePostHidden(args.viewerId)} then '[]'::jsonb
      else ${postAttachmentsSelection()}
    end`,
    actor: userCardColumns(),
    action: {
      code: moderationAction.action,
      reason: moderationAction.reason,
      targetType: moderationAction.targetType,
      // The pg audit row collapsed D1's two target columns into one; the
      // wire shape still names the target by its type.
      targetPostId: sql<
        string | null
      >`case when ${moderationAction.targetType} = 'post' then ${moderationAction.targetId} end`,
      targetUserId: sql<
        string | null
      >`case when ${moderationAction.targetType} = 'user' then ${moderationAction.targetId} end`,
    },
    targetPostDeletedAt: targetPost.deletedAt,
  };

  return keysetPage({
    codec: notificationCursor,
    cursor: parsed.cursor,
    limit: parsed.limit,
    selection,
    createdAt: notification.createdAt,
    createdAtField: "createdAt",
    id: notification.id,
    idField: "id",
    fetchPage: (cursorFilter) =>
      db
        .select(selection)
        .from(notification)
        .leftJoin(user, eq(user.id, notification.actorId))
        .leftJoin(moderationAction, eq(moderationAction.id, notification.actionId))
        .leftJoin(post, eq(post.id, notification.postId))
        .leftJoin(
          targetPost,
          sql`${moderationAction.targetType} = 'post' and ${targetPost.id} = ${moderationAction.targetId}`,
        )
        .leftJoin(
          notificationLastSeen,
          eq(notificationLastSeen.recipientId, notification.recipientId),
        )
        .where(
          and(
            eq(notification.recipientId, args.viewerId),
            visibleNotification(args.viewerId),
            withinNotificationRetention(),
            cursorFilter,
          ),
        )
        .orderBy(desc(notification.createdAt), desc(notification.id))
        .limit(parsed.limit + 1),
  });
}

/** The badge's tick count, over the same visible, retained, unread set. */
export async function unreadNotificationCount(db: Pick<PgDatabase, "select">, viewerId: string) {
  const [row] = await db
    .select({ count: sql<number>`count(distinct ${badgeTickKey})` })
    .from(notification)
    .leftJoin(user, eq(user.id, notification.actorId))
    .leftJoin(post, eq(post.id, notification.postId))
    .leftJoin(notificationLastSeen, eq(notificationLastSeen.recipientId, notification.recipientId))
    .where(
      and(
        eq(notification.recipientId, viewerId),
        sql`(${notificationLastSeen.seenAt} is null or ${notification.createdAt} > ${notificationLastSeen.seenAt})`,
        visibleNotification(viewerId),
        withinNotificationRetention(),
      ),
    );
  return { unreadCount: row?.count ?? 0 };
}

/**
 * Advance the recipient's cursor to now and report how many rows that made
 * read. One statement: the previous cursor is read from the statement's
 * snapshot, the upsert advances it monotonically, and the count covers rows
 * that were unread before and are read after. A future-dated cursor is never
 * moved backwards.
 */
export async function markNotificationsRead(db: Pick<PgDatabase, "execute">, viewerId: string) {
  const result = await db.execute<{ read: number }>(sql`
    with stamp as (
      insert into notification_last_seen (recipient_id, seen_at)
      values (${viewerId}, date_trunc('milliseconds', statement_timestamp()))
      on conflict (recipient_id) do update
        set seen_at = greatest(notification_last_seen.seen_at, excluded.seen_at)
      returning old.seen_at as previous, new.seen_at as seen_at
    )
    select count(*) as read from notification
    where recipient_id = ${viewerId}
      and created_at > coalesce((select previous from stamp), '-infinity'::timestamptz)
      and created_at <= (select seen_at from stamp)`);
  return { read: result.rows[0]?.read ?? 0 };
}

/** Delete one of the caller's own notifications; a foreign row reads as missing. */
export async function deleteNotification(
  db: Pick<PgDatabase, "delete">,
  viewerId: string,
  id: string,
) {
  const deleted = await db
    .delete(notification)
    .where(and(eq(notification.id, id), eq(notification.recipientId, viewerId)))
    .returning({ id: notification.id });
  if (deleted.length === 0) throw new ORPCError("NOT_FOUND");
  return { success: true as const, id };
}

/** Delete every notification the caller owns; the read cursor is untouched. */
export async function clearNotifications(db: Pick<PgDatabase, "delete">, viewerId: string) {
  const deleted = await db
    .delete(notification)
    .where(eq(notification.recipientId, viewerId))
    .returning({ id: notification.id });
  return { deletedCount: deleted.length };
}
