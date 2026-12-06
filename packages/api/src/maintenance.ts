/**
 * Maintenance mode's one definition, read by the D1 app, the Postgres app and
 * the jobs Worker. During the database copy the site stays readable while no
 * request writes; the operator deploys with `MAINTENANCE_MODE:writes-blocked`
 * and deploys again with `off` when the checks pass. See docs/operations.md.
 */

/** The Worker variable every entrypoint reads. */
export const MAINTENANCE_MODE = "MAINTENANCE_MODE";

/** The only on value; absent, `off` and anything else mean normal operation. */
export const MAINTENANCE_WRITES_BLOCKED = "writes-blocked";

export function isWritesBlocked(value: string | undefined): boolean {
  return value === MAINTENANCE_WRITES_BLOCKED;
}

/** Shown by the web app's existing error displays; also the 503 JSON body. */
export const MAINTENANCE_MESSAGE =
  "MyTuums is being moved. Browsing still works, but changes are paused for a few minutes.";

export const MAINTENANCE_RETRY_AFTER_SECONDS = 60;

/**
 * The procedures that only read. Kept here, beside the routers, so the
 * classification test can fail when a procedure is neither here nor in
 * `WRITE_PROCEDURES`. Anything not on this list is treated as a write, so a
 * new procedure is blocked during maintenance until someone classifies it.
 */
export const READ_PROCEDURES = [
  "me",
  "game.bySlug",
  "game.favorites",
  "game.list",
  "message.conversationWith",
  "message.conversations",
  "message.requests",
  "message.thread",
  "message.unreadCount",
  "moderation.appealPreview",
  "moderation.auditLog",
  "moderation.case",
  "moderation.listBlocked",
  "moderation.queue",
  "moderation.searchUsers",
  "moderation.team",
  "notification.list",
  "notification.unreadCount",
  "post.linkCard",
  "post.list",
  "post.thread",
  "push.status",
  "search.posts",
  "search.typeahead",
  "search.users",
  "user.byUsername",
  "user.followRequest.list",
  "user.followers",
  "user.following",
  "video.pending",
  "video.status",
] as const;

/** The procedures that can write a row or an object. */
export const WRITE_PROCEDURES = [
  "game.favorite",
  "game.unfavorite",
  "message.accept",
  "message.createGroup",
  "message.decline",
  "message.deleteMessage",
  "message.hide",
  "message.invite",
  "message.join",
  "message.leaveGroup",
  "message.markRead",
  "message.removeMember",
  "message.renameGroup",
  "message.send",
  "moderation.appealOpen",
  "moderation.appealReview",
  "moderation.banUser",
  "moderation.block",
  "moderation.purgeLinkCard",
  "moderation.removePost",
  "moderation.report",
  "moderation.resolve",
  "moderation.restorePost",
  "moderation.setRole",
  "moderation.suspendUser",
  "moderation.unbanUser",
  "moderation.unblock",
  "notification.clearAll",
  "notification.delete",
  "notification.markRead",
  "post.bookmark",
  "post.create",
  "post.delete",
  "post.edit",
  "post.like",
  "post.repost",
  "post.unbookmark",
  "post.unlike",
  "post.unrepost",
  "push.subscribe",
  "push.unsubscribe",
  "user.follow",
  "user.followRequest.accept",
  "user.followRequest.cancel",
  "user.followRequest.reject",
  "user.removeImage",
  "user.unfollow",
  "user.uploadImage",
  "video.begin",
  "video.cancel",
  "video.finish",
] as const;

const READ_SET: ReadonlySet<string> = new Set(READ_PROCEDURES);

/** A read is only a read when it is on the list; an unknown procedure fails closed. */
export function isReadProcedure(name: string): boolean {
  return READ_SET.has(name);
}

export function isWriteProcedure(name: string): boolean {
  return !isReadProcedure(name);
}
