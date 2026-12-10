import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context as HonoContext } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import type { ApiServices, Context } from "../context.js";
import { ONBOARDING_REQUIRED_MESSAGE } from "@my-tuums/auth/rules";
import {
  AppError,
  failureDetails,
  restErrorBody,
  type ApiFailureEvent,
  type AppErrorCode,
} from "../errors.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "../games.js";
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "../notifications.js";
import type { PostAttachment } from "../post-media.js";
import { pushStatus, subscribePush, unsubscribePush } from "../push.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { searchPosts, searchTypeahead, searchUsers } from "../search.js";
import {
  clearNotificationsRoute,
  deleteNotificationRoute,
  gameBySlugRoute,
  listGamesRoute,
  listNotificationsRoute,
  markNotificationsReadRoute,
  meFavoriteGamesRoute,
  notificationUnreadCountRoute,
  pushStatusRoute,
  searchPostsRoute,
  searchTypeaheadRoute,
  searchUsersRoute,
  setFavoriteRoute,
  subscribePushRoute,
  unsetFavoriteRoute,
  unsubscribePushRoute,
  userFavoriteGamesRoute,
} from "./contract.js";
import {
  csrfProtection,
  maintenanceWrites,
  noNulInput,
  publicRateLimit,
  publicReadGates,
  rateLimit,
  refuseBanned,
  requestContext,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "./middleware.js";

/**
 * The server half of the REST surface (plan 004 step 5): the contract's
 * routes mounted with the shared middleware, each handler reusing the
 * existing games service functions and building its response from named
 * fields — the library checks what comes in, never what goes out, so the
 * tests validate every response against the route's schema.
 *
 * The Worker mounts this at `/api/v1` behind the same Access check, request
 * scope and headers as `/rpc` (apps/server/src/worker-request-handler.ts).
 */

/** The maintenance-mode details the 503 carries, parsed not asserted. */
const maintenanceDetails = z.object({
  reason: z.literal("writes-blocked"),
  retryAfterSeconds: z.number().int().positive(),
});

/** Hono's own refusal (usually from the framework) mapped onto our error codes. */
function clientErrorCode(status: number): AppErrorCode {
  switch (status) {
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 413:
      return "PAYLOAD_TOO_LARGE";
    case 429:
      return "TOO_MANY_REQUESTS";
    default:
      // 400, 415 and anything else below 500 the framework calls a client error.
      return "BAD_REQUEST";
  }
}

/** The REST app's one error handler; exported so tests can prove its branches. */
export function restOnError(error: Error, c: HonoContext<RestEnv>) {
  if (error instanceof AppError) {
    const headers: Record<string, string> = {};
    const maintenance = maintenanceDetails.safeParse(error.data);
    if (error.code === "SERVICE_UNAVAILABLE" && maintenance.success) {
      headers["retry-after"] = String(maintenance.data.retryAfterSeconds);
    }
    // SAFETY: AppError's status is oRPC's own code-to-status mapping, so it
    // is always a status Hono's c.json accepts.
    return c.json(restErrorBody(error), error.status as never, headers);
  }
  // The framework refuses some requests with a client-status HTTPException;
  // answer in our error format and do not log it as an API failure.
  if (error instanceof HTTPException && error.status < 500) {
    return c.json(
      restErrorBody(
        new AppError(clientErrorCode(error.status), {
          message: error.message || "Invalid request.",
        }),
      ),
      error.status,
    );
  }
  // Unexpected: 500 with no details, logged content-free exactly like the
  // oRPC layer's api_failed event.
  try {
    const details = failureDetails(error);
    const event: ApiFailureEvent = {
      event: "api_failed",
      requestId: c.get("requestId") || "unknown",
      // The matched route template, never the caller's path or params.
      procedure: `${c.req.method} ${c.req.routePath}`,
      error: details.error,
    };
    if (details.code) event.code = details.code;
    c.env.observe(event);
  } catch {
    /* Logging cannot replace the response. */
  }
  return c.json(
    { error: { code: "INTERNAL_SERVER_ERROR" as const, message: "Internal server error." } },
    500,
  );
}

/** The search row shapes the handlers project; derived, never redeclared. */
type SearchUser = Awaited<ReturnType<typeof searchUsers>>["items"][number];
type SearchPost = Awaited<ReturnType<typeof searchPosts>>["items"][number];
type PreviewAuthor = NonNullable<SearchPost["parent"]>["author"];

/** The account card: every `publicUserColumns` field plus the viewer's state. */
function wireSearchUser(item: SearchUser) {
  return {
    id: item.id,
    name: item.name,
    username: item.username,
    displayUsername: item.displayUsername,
    image: item.image,
    bio: item.bio,
    bannerImage: item.bannerImage,
    createdAt: item.createdAt.toISOString(),
    isPrivate: item.isPrivate,
    viewerIsFollowing: item.viewerIsFollowing,
    hasRequested: item.hasRequested,
  };
}

function wirePreviewAuthor(author: PreviewAuthor) {
  return {
    id: author.id,
    name: author.name,
    username: author.username,
    displayUsername: author.displayUsername,
    image: author.image,
  };
}

function wireAttachment(attachment: PostAttachment) {
  const wire = {
    id: attachment.id,
    url: attachment.url,
    position: attachment.position,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    width: attachment.width,
    height: attachment.height,
  };
  const video = attachment.video;
  return video
    ? {
        ...wire,
        video: {
          duration: video.duration,
          posterUrl: video.posterUrl,
          previewUrl: video.previewUrl,
          captionUrl: video.captionUrl,
          captionLanguage: video.captionLanguage,
        },
      }
    : wire;
}

/** One searched post, every projection field named, its dates as ISO text. */
function wireSearchPost(item: SearchPost) {
  return {
    id: item.id,
    content: item.content,
    removed: item.removed,
    deleted: item.deleted,
    removedReason: item.removedReason,
    unavailable: item.unavailable,
    private: item.private,
    createdAt: item.createdAt.toISOString(),
    editedAt: item.editedAt?.toISOString() ?? null,
    parentId: item.parentId,
    parent: item.parent
      ? {
          id: item.parent.id,
          excerpt: item.parent.excerpt,
          truncated: item.parent.truncated,
          removed: item.parent.removed,
          author: wirePreviewAuthor(item.parent.author),
        }
      : null,
    parentPrivate: item.parentPrivate,
    quotedPostId: item.quotedPostId,
    quoted: item.quoted
      ? {
          id: item.quoted.id,
          content: item.quoted.content,
          removed: item.quoted.removed,
          deleted: item.quoted.deleted,
          removedReason: item.quoted.removedReason,
          attachments: item.quoted.attachments.map(wireAttachment),
          author: wirePreviewAuthor(item.quoted.author),
        }
      : null,
    quotedPrivate: item.quotedPrivate,
    attachments: item.attachments.map(wireAttachment),
    author: {
      id: item.author.id,
      name: item.author.name,
      username: item.author.username,
      displayUsername: item.author.displayUsername,
      image: item.author.image,
    },
    likeCount: item.likeCount,
    replyCount: item.replyCount,
    repostCount: item.repostCount,
    viewerHasLiked: item.viewerHasLiked,
    viewerHasReposted: item.viewerHasReposted,
    viewerHasBookmarked: item.viewerHasBookmarked,
    repostedBy: null,
  };
}

/** One notification row, every projection field named, its dates as ISO text. */
type NotificationItem = Awaited<ReturnType<typeof listNotifications>>["items"][number];

function wireNotification(item: NotificationItem) {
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

export function createRestApp() {
  const app = new OpenAPIHono<RestEnv>({
    defaultHook: (result) => {
      if (!result.success) {
        throw new AppError("BAD_REQUEST", {
          message: "Invalid request input.",
          data: { issues: result.error.issues },
        });
      }
    },
  });

  app.onError(restOnError);

  app.use("*", requestContext(), maintenanceWrites(), csrfProtection());

  app.openapi(
    { ...listGamesRoute, middleware: [publicReadGates(), publicRateLimit(RATE_LIMITS.read)] },
    (c) => {
      const input = c.req.valid("query");
      return listGames(c.get("services").db, input).then((page) =>
        c.json(
          {
            items: page.items.map((game) => ({
              igdbId: game.igdbId,
              slug: game.slug,
              name: game.name,
              coverMediaPath: game.coverMediaPath,
              firstReleaseYear: game.firstReleaseYear,
              firstReleaseDate: game.firstReleaseDate,
              hypeCount: game.hypeCount,
              popularityRank: game.popularityRank,
              favoriteCount: game.favoriteCount,
            })),
            nextCursor: page.nextCursor,
          },
          200,
        ),
      );
    },
  );

  app.openapi(
    {
      ...gameBySlugRoute,
      middleware: [publicReadGates(), publicRateLimit(RATE_LIMITS.read), noNulInput()],
    },
    async (c) => {
      const { slug } = c.req.valid("param");
      const { locale } = c.req.valid("query");
      const row = await getGameBySlug(c.get("services").db, {
        slug,
        locale,
        viewerId: c.get("user")?.id ?? null,
      });
      if (!row) throw new AppError("NOT_FOUND", { message: "No such game." });
      return c.json(
        {
          slug: row.slug,
          name: row.name,
          summary: row.summary,
          coverMediaPath: row.coverMediaPath,
          firstReleaseYear: row.firstReleaseYear,
          firstReleaseDate: row.firstReleaseDate,
          hypeCount: row.hypeCount,
          genres: row.genres,
          platforms: row.platforms,
          favoriteCount: row.favoriteCount,
          viewerHasFavoritedGame: row.viewerHasFavoritedGame,
        },
        200,
      );
    },
  );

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

  app.openapi({ ...meFavoriteGamesRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    if (!user.username) throw new AppError("FORBIDDEN", { message: ONBOARDING_REQUIRED_MESSAGE });
    const { cursor } = c.req.valid("query");
    const page = await listGameFavorites(c.get("services").db, {
      username: user.username,
      cursor,
      viewerId: user.id,
    });
    return c.json(
      {
        items: page.items.map((item) => ({
          slug: item.slug,
          name: item.name,
          coverMediaPath: item.coverMediaPath,
          firstReleaseYear: item.firstReleaseYear,
        })),
        nextCursor: page.nextCursor,
      },
      200,
    );
  });

  app.openapi({ ...userFavoriteGamesRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { username } = c.req.valid("param");
    const { cursor } = c.req.valid("query");
    const page = await listGameFavorites(c.get("services").db, {
      username,
      cursor,
      viewerId: user.id,
    });
    return c.json(
      {
        items: page.items.map((item) => ({
          slug: item.slug,
          name: item.name,
          coverMediaPath: item.coverMediaPath,
          firstReleaseYear: item.firstReleaseYear,
        })),
        nextCursor: page.nextCursor,
      },
      200,
    );
  });

  const protectedWrites = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.favoriteGame),
    noNulInput(),
  ];

  app.openapi({ ...setFavoriteRoute, middleware: protectedWrites }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { slug } = c.req.valid("param");
    const result = await setGameFavorite(c.get("services").db, slug, user.id, true);
    return c.json(
      {
        slug: result.slug,
        favoriteCount: result.favoriteCount,
        viewerHasFavoritedGame: result.viewerHasFavoritedGame,
      },
      200,
    );
  });

  app.openapi({ ...unsetFavoriteRoute, middleware: protectedWrites }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { slug } = c.req.valid("param");
    const result = await setGameFavorite(c.get("services").db, slug, user.id, false);
    return c.json(
      {
        slug: result.slug,
        favoriteCount: result.favoriteCount,
        viewerHasFavoritedGame: result.viewerHasFavoritedGame,
      },
      200,
    );
  });

  /** The search gates: no `noNulInput` — search answers a NUL in `q` with no rows. */
  const protectedSearch = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.search),
  ];

  app.openapi({ ...searchTypeaheadRoute, middleware: protectedSearch }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { q } = c.req.valid("query");
    const result = await searchTypeahead(c.get("services").db, { q, viewerId: user.id });
    return c.json(
      {
        users: result.users.map(wireSearchUser),
        games: result.games.map((game) => ({
          slug: game.slug,
          hashtagKey: game.hashtagKey,
          name: game.name,
          coverMediaPath: game.coverMediaPath,
          firstReleaseYear: game.firstReleaseYear,
        })),
        posts: [],
      },
      200,
    );
  });

  app.openapi({ ...searchUsersRoute, middleware: protectedSearch }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { q, cursor, limit } = c.req.valid("query");
    const page = await searchUsers(c.get("services").db, {
      q,
      cursor,
      limit,
      viewerId: user.id,
    });
    return c.json({ items: page.items.map(wireSearchUser), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...searchPostsRoute, middleware: protectedSearch }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { q, cursor, limit } = c.req.valid("query");
    const page = await searchPosts(c.get("services").db, {
      q,
      cursor,
      limit,
      viewerId: user.id,
    });
    return c.json(
      {
        items: page.items.map(wireSearchPost),
        nextCursor: page.nextCursor,
        gameMentions: page.gameMentions,
      },
      200,
    );
  });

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

  app.openapi({ ...pushStatusRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    const session = c.get("session");
    if (!user || !session) throw new AppError("UNAUTHORIZED");
    const status = await pushStatus(c.get("services").db, {
      viewerId: user.id,
      sessionId: session.session.id,
      publicKey: c.get("services").webPushPublicKey ?? null,
    });
    return c.json({ publicKey: status.publicKey, endpoint: status.endpoint }, 200);
  });

  app.openapi({ ...subscribePushRoute, middleware: protectedMarkRead }, async (c) => {
    const user = c.get("user");
    const session = c.get("session");
    if (!user || !session) throw new AppError("UNAUTHORIZED");
    const { endpoint, applicationServerKey } = c.req.valid("json");
    const result = await subscribePush(c.get("services").db, {
      userId: user.id,
      sessionId: session.session.id,
      publicKey: c.get("services").webPushPublicKey ?? null,
      endpoint,
      applicationServerKey,
    });
    return c.json({ enabled: result.enabled }, 200);
  });

  app.openapi({ ...unsubscribePushRoute, middleware: protectedMarkRead }, async (c) => {
    const session = c.get("session");
    if (!session) throw new AppError("UNAUTHORIZED");
    const result = await unsubscribePush(c.get("services").db, session.session.id);
    return c.json({ enabled: result.enabled }, 200);
  });

  // Unknown /api/v1 paths answer in the same error format, not the SPA's 404.
  app.all("*", (c) =>
    c.json(restErrorBody(new AppError("NOT_FOUND", { message: "Not found." })), 404),
  );

  return app;
}

/**
 * Binds the REST app the way the Worker binds oRPC: one shared session lookup
 * per request, the isolate's services, and the content-free failure observer.
 */
export function createWorkerRest(
  getSession: (headers: Headers) => Promise<Context["session"]>,
  services: ApiServices,
  observe: (event: ApiFailureEvent) => void,
) {
  const app = createRestApp();
  return (request: Request, requestId: string): Promise<Response> =>
    Promise.resolve(app.fetch(request, { services, getSession, observe, requestId }));
}
