import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_PAGE_SIZE_MAX,
  NOTIFICATION_TYPES,
} from "../../constants.js";
import { postAttachmentSchema } from "../posts/contract.js";
import { userCardSchema } from "../user-card.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf } from "../schema.js";

/** One notification row: `notification.list`'s projection, dates as ISO text. */
export const notificationItemSchema = z.object({
  id: z.string(),
  type: z.enum(NOTIFICATION_TYPES),
  read: z.boolean(),
  createdAt: isoDateTime,
  postId: z.string().nullable(),
  /** The referenced post's preview, null once removed or deleted. */
  postContent: z.string().nullable(),
  postAttachments: z.array(postAttachmentSchema),
  /** The acting account's public card; null for system/moderation rows. */
  actor: userCardSchema.nullable(),
  /** The moderation action behind a moderation row; null for every other type. */
  action: z
    .object({
      code: z.string().nullable(),
      reason: z.string().nullable(),
      targetType: z.string().nullable(),
      targetPostId: z.string().nullable(),
      targetUserId: z.string().nullable(),
    })
    .nullable(),
  targetPostDeletedAt: isoDateTime.nullable(),
});

export const notificationsPageSchema = pageOf(notificationItemSchema);

export const notificationUnreadCountSchema = z.object({ unreadCount: z.number().int() });

export const notificationMarkReadResultSchema = z.object({ read: z.number().int() });

export const notificationDeleteResultSchema = z.object({
  success: z.literal(true),
  id: z.string(),
});

export const notificationClearResultSchema = z.object({ deletedCount: z.number().int() });

/** The notification list window: the same cursor and page bounds oRPC serves. */
export const notificationListQuerySchema = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(NOTIFICATION_PAGE_SIZE_MAX)
    .default(NOTIFICATION_PAGE_SIZE),
});

const notificationIdParam = z.object({ id: z.uuid() });

/** `GET /api/v1/notifications` — the caller's notifications, newest first. */
export const listNotificationsRoute = createRoute({
  method: "get",
  path: "/api/v1/notifications",
  summary: "List the signed-in user's notifications, newest first",
  tags: ["notifications"],
  request: { query: notificationListQuerySchema },
  responses: {
    200: jsonResponse(notificationsPageSchema, "One page of notifications"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/notifications/unread-count` — the damped unread badge. */
export const notificationUnreadCountRoute = createRoute({
  method: "get",
  path: "/api/v1/notifications/unread-count",
  summary: "The signed-in user's damped unread count",
  tags: ["notifications"],
  responses: {
    200: jsonResponse(notificationUnreadCountSchema, "The unread badge count"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/notifications/read` — advance the read cursor to now. */
export const markNotificationsReadRoute = createRoute({
  method: "put",
  path: "/api/v1/notifications/read",
  summary: "Mark every unread notification read",
  tags: ["notifications"],
  responses: {
    200: jsonResponse(notificationMarkReadResultSchema, "How many rows that made read"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/notifications/{id}` — delete one of the caller's rows. */
export const deleteNotificationRoute = createRoute({
  method: "delete",
  path: "/api/v1/notifications/{id}",
  summary: "Delete one of the signed-in user's notifications",
  tags: ["notifications"],
  request: { params: notificationIdParam },
  responses: {
    200: jsonResponse(notificationDeleteResultSchema, "The deleted notification's id"),
    400: errorResponse("Malformed input, including a non-uuid id or a NUL character"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such notification for this user"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/notifications` — empty the caller's inbox. */
export const clearNotificationsRoute = createRoute({
  method: "delete",
  path: "/api/v1/notifications",
  summary: "Delete every notification the signed-in user owns",
  tags: ["notifications"],
  responses: {
    200: jsonResponse(notificationClearResultSchema, "How many rows were deleted"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const notificationRoutes = [
  listNotificationsRoute,
  notificationUnreadCountRoute,
  markNotificationsReadRoute,
  deleteNotificationRoute,
  clearNotificationsRoute,
] as const;
