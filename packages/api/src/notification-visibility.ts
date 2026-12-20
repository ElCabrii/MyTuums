import { sql } from "drizzle-orm";
import { notification, post, user } from "@my-tuums/db/schema";
import { bannedOf, blockedWithOf, deactivated } from "./visibility.js";

/**
 * The Postgres twin of `../notification-visibility.ts`: the one predicate the
 * list, the badge and background push share, so a number can never disagree
 * with the page it opens.
 *
 * Moderation and video-failure rows are system notices (null actor) and always
 * show. Every user-caused row shows only while its actor is visible to the
 * recipient — not banned, not waiting for deletion and not blocked in either direction — and its post
 * (if any) is not author-deleted. The caller must have joined `user` (the
 * actor) and `post`.
 */
export function visibleNotification(viewerId: string) {
  return sql<boolean>`(
    ${notification.type} in ('moderation', 'video_failed')
    or (not ${bannedOf(user)} and not ${deactivated} and not ${blockedWithOf(viewerId, user)})
  ) and (${notification.postId} is null or ${post.deletedAt} is null)`.mapWith(Boolean);
}
