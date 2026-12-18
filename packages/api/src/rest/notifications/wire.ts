import type { listNotifications } from "../../notifications.js";
import { wireAttachment } from "../posts/wire.js";

/** One notification row, every projection field named, its dates as ISO text. */
type NotificationItem = Awaited<ReturnType<typeof listNotifications>>["items"][number];

export function wireNotification(item: NotificationItem) {
  return {
    id: item.id,
    type: item.type,
    read: item.read,
    createdAt: item.createdAt.toISOString(),
    postId: item.postId,
    postContent: item.postContent,
    postAttachments: item.postAttachments.map(wireAttachment),
    actor: item.actor
      ? {
          id: item.actor.id,
          name: item.actor.name,
          username: item.actor.username,
          displayUsername: item.actor.displayUsername,
          image: item.actor.image,
        }
      : null,
    action: item.action
      ? {
          code: item.action.code,
          reason: item.action.reason,
          targetType: item.action.targetType,
          targetPostId: item.action.targetPostId,
          targetUserId: item.action.targetUserId,
        }
      : null,
    targetPostDeletedAt: item.targetPostDeletedAt?.toISOString() ?? null,
  };
}
