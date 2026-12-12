import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_PAGE_SIZE_MAX,
} from "../constants.js";
import { RATE_LIMITS } from "../rate-limit.js";
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "../notifications.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";

// shortcut: legacy oRPC bridge for pre-REST tabs, remove once production tabs are on the REST bundle
/** Compatibility procedures for the production bundle predating REST. */
export const notificationRouter = {
  /** Pages the caller's notifications, newest first. */
  list: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z
          .number()
          .int()
          .min(1)
          .max(NOTIFICATION_PAGE_SIZE_MAX)
          .default(NOTIFICATION_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) =>
      listNotifications(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** The damped unread badge count. */
  unreadCount: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({}))
    .handler(({ context }) => unreadNotificationCount(context.db, context.user.id)),

  /** Advances the read cursor to now; returns how many rows that made read. */
  markRead: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({}))
    .handler(({ context }) => markNotificationsRead(context.db, context.user.id)),

  /** Deletes one of the caller's own notifications. */
  delete: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({ id: z.uuid() }))
    .handler(({ input, context }) => deleteNotification(context.db, context.user.id, input.id)),

  /** Deletes every notification the caller owns; the cursor is untouched. */
  clearAll: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.markRead))
    .input(z.object({}))
    .handler(({ context }) => clearNotifications(context.db, context.user.id)),
};
