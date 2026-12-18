import type { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "../../errors.js";
import { acceptImage } from "../../image.js";
import {
  cancelFollowRequest,
  followUser,
  rejectFollowRequest,
  unfollowUser,
} from "../../follow-lifecycle.js";
import {
  IMAGE_REJECTION_MESSAGES,
  removeProfileMedia,
  replaceProfileMedia,
  requireStorage,
} from "../../profile-media.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  acceptRequestAndReport,
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
} from "../../users.js";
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
  acceptFollowRequestRoute,
  cancelFollowRequestRoute,
  followRequestsRoute,
  followUserRoute,
  meRoute,
  removeProfileImageRoute,
  rejectFollowRequestRoute,
  unfollowUserRoute,
  uploadProfileImageRoute,
  userFollowersRoute,
  userFollowingRoute,
  userProfileRoute,
} from "./contract.js";
import { wireFollowListUser, wireFollowRequestUser, wireMe, wireProfile } from "./wire.js";

export function registerUserRoutes(app: OpenAPIHono<RestEnv>) {
  const protectedRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.read),
    noNulInput(),
  ];

  /** Avatar/banner uploads: the same gates, on the upload budget. */
  const protectedUpload = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.upload),
    noNulInput(),
  ];

  /** Follows, unfollows and the three request writes, on the follow budget. */
  const protectedFollow = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.follow),
    noNulInput(),
  ];

  app.openapi({ ...meRoute, middleware: protectedRead }, (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    return c.json(wireMe(user), 200);
  });

  app.openapi({ ...userProfileRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { username } = c.req.valid("param");
    const profile = await getProfileByUsername(c.get("services").db, {
      username,
      viewerId: user.id,
    });
    return c.json(wireProfile(profile), 200);
  });

  app.openapi({ ...uploadProfileImageRoute, middleware: protectedUpload }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { kind } = c.req.valid("param");
    const { original, display } = c.req.valid("form");
    const storage = requireStorage(c.get("services"));

    const originalBytes = new Uint8Array(await original.arrayBuffer());
    const originalVerdict = acceptImage(originalBytes, original.type, kind, "original");
    if (!originalVerdict.ok || !originalVerdict.type) {
      throw new AppError("BAD_REQUEST", {
        message: IMAGE_REJECTION_MESSAGES[originalVerdict.reason ?? "type"],
      });
    }

    const displayBytes = new Uint8Array(await display.arrayBuffer());
    const displayVerdict = acceptImage(displayBytes, display.type, kind, "display");
    if (!displayVerdict.ok || !displayVerdict.type) {
      throw new AppError("BAD_REQUEST", {
        message: IMAGE_REJECTION_MESSAGES[displayVerdict.reason ?? "type"],
      });
    }

    const result = await replaceProfileMedia(c.get("services").db, storage, user.id, {
      kind,
      displayBytes,
      displayType: displayVerdict.type,
      originalBytes,
      originalType: originalVerdict.type,
    });
    return c.json({ kind: result.kind, url: result.url, originalUrl: result.originalUrl }, 200);
  });

  app.openapi({ ...removeProfileImageRoute, middleware: protectedUpload }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { kind } = c.req.valid("param");
    const result = await removeProfileMedia(
      c.get("services").db,
      requireStorage(c.get("services")),
      user.id,
      kind,
    );
    return c.json({ kind: result.kind, url: result.url }, 200);
  });

  app.openapi({ ...followUserRoute, middleware: protectedFollow }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { userId } = c.req.valid("param");
    const result = await followUser(c.get("services").db, user.id, userId);
    return c.json(
      {
        userId: result.userId,
        followerCount: result.followerCount,
        viewerIsFollowing: result.viewerIsFollowing,
        requested: result.requested,
      },
      200,
    );
  });

  app.openapi({ ...unfollowUserRoute, middleware: protectedFollow }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { userId } = c.req.valid("param");
    const result = await unfollowUser(c.get("services").db, user.id, userId);
    return c.json(
      {
        userId: result.userId,
        followerCount: result.followerCount,
        viewerIsFollowing: result.viewerIsFollowing,
        requested: result.requested,
      },
      200,
    );
  });

  app.openapi({ ...userFollowersRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { username } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const page = await listFollowers(c.get("services").db, {
      username,
      cursor,
      limit,
      viewerId: user.id,
    });
    return c.json({ items: page.items.map(wireFollowListUser), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...userFollowingRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { username } = c.req.valid("param");
    const { cursor, limit } = c.req.valid("query");
    const page = await listFollowing(c.get("services").db, {
      username,
      cursor,
      limit,
      viewerId: user.id,
    });
    return c.json({ items: page.items.map(wireFollowListUser), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...followRequestsRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { cursor, limit } = c.req.valid("query");
    const page = await listFollowRequests(c.get("services").db, {
      viewerId: user.id,
      cursor,
      limit,
    });
    return c.json(
      { items: page.items.map(wireFollowRequestUser), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi({ ...acceptFollowRequestRoute, middleware: protectedFollow }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { requesterId } = c.req.valid("param");
    const result = await acceptRequestAndReport(c.get("services").db, {
      requesterId,
      targetId: user.id,
    });
    return c.json(
      {
        userId: result.userId,
        followerCount: result.followerCount,
        viewerIsFollowing: result.viewerIsFollowing,
      },
      200,
    );
  });

  app.openapi({ ...rejectFollowRequestRoute, middleware: protectedFollow }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { requesterId } = c.req.valid("param");
    const result = await rejectFollowRequest(c.get("services").db, user.id, requesterId);
    return c.json({ userId: result.userId, rejected: result.rejected }, 200);
  });

  app.openapi({ ...cancelFollowRequestRoute, middleware: protectedFollow }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { targetId } = c.req.valid("param");
    const result = await cancelFollowRequest(c.get("services").db, user.id, targetId);
    return c.json({ userId: result.userId, cancelled: result.cancelled }, 200);
  });
}
