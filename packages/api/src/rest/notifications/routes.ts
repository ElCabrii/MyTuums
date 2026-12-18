import type { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "../../errors.js";
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "../../notifications.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  noNulInput,
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  clearNotificationsRoute,
  deleteNotificationRoute,
  listNotificationsRoute,
  markNotificationsReadRoute,
  notificationUnreadCountRoute,
} from "./contract.js";
import { wireNotification } from "./wire.js";

export function registerNotificationRoutes(app: OpenAPIHono<RestEnv>) {
  const protectedRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.read),
    noNulInput(),
  ];

  const protectedMarkRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.markRead),
    noNulInput(),
  ];

  app.openapi({ ...listNotificationsRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { cursor, limit } = c.req.valid("query");
    const page = await listNotifications(c.get("services").db, {
      viewerId: user.id,
      cursor,
      limit,
    });
    return c.json({ items: page.items.map(wireNotification), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...notificationUnreadCountRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { unreadCount } = await unreadNotificationCount(c.get("services").db, user.id);
    return c.json({ unreadCount }, 200);
  });

  app.openapi({ ...markNotificationsReadRoute, middleware: protectedMarkRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { read } = await markNotificationsRead(c.get("services").db, user.id);
    return c.json({ read }, 200);
  });

  app.openapi({ ...deleteNotificationRoute, middleware: protectedMarkRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { id } = c.req.valid("param");
    const result = await deleteNotification(c.get("services").db, user.id, id);
    return c.json({ success: result.success, id: result.id }, 200);
  });

  app.openapi({ ...clearNotificationsRoute, middleware: protectedMarkRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { deletedCount } = await clearNotifications(c.get("services").db, user.id);
    return c.json({ deletedCount }, 200);
  });
}
