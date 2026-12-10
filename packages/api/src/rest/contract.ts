import { createRoute } from "@hono/zod-openapi";
import { LOCALE_PREFERENCES, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import { BADGE_IDS, type BadgeId } from "../badges.js";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  FOLLOW_PAGE_SIZE,
  FOLLOW_PAGE_SIZE_MAX,
  GAME_SLUG_MAX_LENGTH,
  GAMES_PAGE_SIZE,
  GAMES_PAGE_SIZE_MAX,
  IMAGE_KINDS,
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_PAGE_SIZE_MAX,
  NOTIFICATION_TYPES,
  SEARCH_PAGE_SIZE,
  SEARCH_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../constants.js";
import { pushEndpoint, webPushPublicKey } from "../web-push.js";
import { APP_ERROR_CODES } from "./codes.js";

/**
 * The REST contract (plan 004 step 1): route definitions and zod schemas
 * only — no server code, no database, so the web app can import this file
 * (the only allowed `@my-tuums/api/rest/*` subpath) and the OpenAPI document
 * is generated from it (scripts/generate-openapi.ts).
 *
 * Paths carry the `/api/v1` prefix the Worker mounts them under. Input limits
 * are identical to the retired oRPC game procedures; response schemas
 * name every field. Dates are ISO 8601 text — the games surface carries no
 * date columns, only unix-second integers, which stay integers here exactly
 * as oRPC served them.
 */

const slugParam = z.object({
  slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH),
});

const usernameParam = z.object({
  username: z.string().trim().min(USERNAME_MIN_LENGTH).max(USERNAME_MAX_LENGTH),
});

/** Every list is `{ items, nextCursor }`; `nextCursor` is null on the last page. */
const pageOf = <Item extends z.ZodType>(item: Item) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });

export const gameCardSchema = z.object({
  igdbId: z.number().int(),
  slug: z.string(),
  name: z.string(),
  coverMediaPath: z.string().nullable(),
  firstReleaseYear: z.number().int().nullable(),
  /** Unix seconds, null means TBA — the same integer oRPC serves. */
  firstReleaseDate: z.number().int().nullable(),
  hypeCount: z.number().int(),
  popularityRank: z.number().int().nullable(),
  favoriteCount: z.number().int(),
});

export const gamePageSchema = z.object({
  slug: z.string(),
  name: z.string(),
  summary: z.string().nullable(),
  coverMediaPath: z.string().nullable(),
  firstReleaseYear: z.number().int().nullable(),
  firstReleaseDate: z.number().int().nullable(),
  hypeCount: z.number().int(),
  genres: z.array(z.string()),
  platforms: z.array(z.string()),
  favoriteCount: z.number().int(),
  viewerHasFavoritedGame: z.boolean(),
});

export const favoriteResultSchema = z.object({
  slug: z.string(),
  favoriteCount: z.number().int(),
  viewerHasFavoritedGame: z.boolean(),
});

export const favoriteGameItemSchema = z.object({
  slug: z.string(),
  name: z.string(),
  coverMediaPath: z.string().nullable(),
  firstReleaseYear: z.number().int().nullable(),
});

export const gamesPageSchema = pageOf(gameCardSchema);
export const favoriteGamesPageSchema = pageOf(favoriteGameItemSchema);

/** An instant on the wire: oRPC serialises `Date` as its ISO 8601 string. */
const isoDateTime = z.iso.datetime();

/** The search account card — `publicUserColumns` plus the viewer's follow state. */
export const searchUserItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
});

/** A typeahead game suggestion — the five columns the composer reads. */
export const typeaheadGameSchema = z.object({
  slug: z.string(),
  hashtagKey: z.string(),
  name: z.string(),
  coverMediaPath: z.string().nullable(),
  firstReleaseYear: z.number().int().nullable(),
});

export const searchTypeaheadSchema = z.object({
  users: z.array(searchUserItemSchema),
  games: z.array(typeaheadGameSchema),
  /** Empty by construction: kept so an older SPA stays safe during a rollout. */
  posts: z.array(z.unknown()).max(0),
});

const previewAuthorSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
});

const postAuthorSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
});

const postVideoSchema = z.object({
  duration: z.number().nullable(),
  posterUrl: z.string(),
  previewUrl: z.string(),
  captionUrl: z.string().nullable(),
  captionLanguage: z.string().nullable(),
});

const postAttachmentSchema = z.object({
  id: z.string(),
  url: z.string(),
  position: z.number().int(),
  contentType: z.string(),
  byteSize: z.number().int(),
  width: z.number().int(),
  height: z.number().int(),
  video: postVideoSchema.optional(),
});

const postParentSchema = z.object({
  id: z.string(),
  excerpt: z.string().nullable(),
  truncated: z.boolean(),
  removed: z.boolean(),
  author: previewAuthorSchema,
});

const postQuoteSchema = z.object({
  id: z.string(),
  content: z.string().nullable(),
  removed: z.boolean(),
  deleted: z.boolean(),
  removedReason: z.string().nullable(),
  attachments: z.array(postAttachmentSchema),
  author: previewAuthorSchema,
});

/** One searched post — exactly `postSelection`'s projection, dates as ISO text. */
export const searchPostItemSchema = z.object({
  id: z.string(),
  content: z.string().nullable(),
  removed: z.boolean(),
  deleted: z.boolean(),
  removedReason: z.string().nullable(),
  unavailable: z.boolean(),
  private: z.boolean(),
  createdAt: isoDateTime,
  editedAt: isoDateTime.nullable(),
  parentId: z.string().nullable(),
  parent: postParentSchema.nullable(),
  parentPrivate: z.boolean(),
  quotedPostId: z.string().nullable(),
  quoted: postQuoteSchema.nullable(),
  quotedPrivate: z.boolean(),
  attachments: z.array(postAttachmentSchema),
  author: postAuthorSchema,
  likeCount: z.number().int(),
  replyCount: z.number().int(),
  repostCount: z.number().int(),
  viewerHasLiked: z.boolean(),
  viewerHasReposted: z.boolean(),
  viewerHasBookmarked: z.boolean(),
  /** Search never attributes a repost; the field stays for projection parity. */
  repostedBy: z.null(),
});

export const searchUsersPageSchema = pageOf(searchUserItemSchema);

export const searchPostsPageSchema = z.object({
  items: z.array(searchPostItemSchema),
  nextCursor: z.string().nullable(),
  /** Hashtag key to game slug, for the links inside the results. */
  gameMentions: z.record(z.string(), z.string()),
});

/** The one error code list, as a schema, so clients and tests read the same options. */
export const restErrorCodeSchema = z.enum(APP_ERROR_CODES);

/** The one error body: `{ code, message, details }` (clients read `code`). */
export const restErrorBodySchema = z.object({
  code: restErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});

/** The one error shape: `{ error: { code, message, details } }`. */
export const restErrorSchema = z.object({ error: restErrorBodySchema });

function jsonResponse<Schema extends z.ZodType>(schema: Schema, description: string) {
  return { content: { "application/json": { schema } }, description };
}

function errorResponse(description: string) {
  return { content: { "application/json": { schema: restErrorSchema } }, description };
}

export const gameListQuerySchema = z.object({
  sort: z.enum(["popularity", "name", "year", "favorites", "upcoming"]).default("popularity"),
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(GAMES_PAGE_SIZE_MAX).default(GAMES_PAGE_SIZE),
});

const favoriteGamesQuerySchema = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
});

const localeQuerySchema = z.object({
  locale: z.enum(LOCALE_PREFERENCES).default("en"),
});

/** `GET /api/v1/games` — the public directory index. */
export const listGamesRoute = createRoute({
  method: "get",
  path: "/api/v1/games",
  summary: "List games, keyset-paginated per sort",
  tags: ["games"],
  request: { query: gameListQuerySchema },
  responses: {
    200: jsonResponse(gamesPageSchema, "One page of game cards"),
    400: errorResponse("Malformed input (including a NUL character)"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/games/{slug}` — one game's public page. */
export const gameBySlugRoute = createRoute({
  method: "get",
  path: "/api/v1/games/{slug}",
  summary: "One game by URL slug",
  tags: ["games"],
  request: { params: slugParam, query: localeQuerySchema },
  responses: {
    200: jsonResponse(gamePageSchema, "The game page projection"),
    400: errorResponse("Malformed input (including a NUL character)"),
    404: errorResponse("No such game"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/me/favorite-games` — the signed-in user's own favorites rail. */
export const meFavoriteGamesRoute = createRoute({
  method: "get",
  path: "/api/v1/me/favorite-games",
  summary: "The signed-in user's favorite games, newest first",
  tags: ["games"],
  request: { query: favoriteGamesQuerySchema },
  responses: {
    200: jsonResponse(favoriteGamesPageSchema, "One page of favorited games"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/users/{username}/favorite-games` — a profile's favorites rail. */
export const userFavoriteGamesRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}/favorite-games",
  summary: "A profile's favorite games, newest first",
  tags: ["games"],
  request: { params: usernameParam, query: favoriteGamesQuerySchema },
  responses: {
    200: jsonResponse(favoriteGamesPageSchema, "One page of favorited games"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/me/favorite-games/{slug}` — favorite, idempotent. */
export const setFavoriteRoute = createRoute({
  method: "put",
  path: "/api/v1/me/favorite-games/{slug}",
  summary: "Favorite a game (idempotent)",
  tags: ["games"],
  request: { params: slugParam },
  responses: {
    200: jsonResponse(favoriteResultSchema, "The game's new favorite state"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such game"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/favorite-games/{slug}` — unfavorite, idempotent. */
export const unsetFavoriteRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/favorite-games/{slug}",
  summary: "Unfavorite a game (idempotent)",
  tags: ["games"],
  request: { params: slugParam },
  responses: {
    200: jsonResponse(favoriteResultSchema, "The game's new favorite state"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such game"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** The search term and page window shared by `search.users` and `search.posts`. */
export const searchPageQuerySchema = z.object({
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH),
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(SEARCH_PAGE_SIZE_MAX).default(SEARCH_PAGE_SIZE),
});

/** The typeahead window: a term only, as `search.typeahead` took it. */
export const searchTypeaheadQuerySchema = z.object({
  q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH),
});

/** `GET /api/v1/search/typeahead` — the header dropdown's users and games. */
export const searchTypeaheadRoute = createRoute({
  method: "get",
  path: "/api/v1/search/typeahead",
  summary: "Typeahead users and games for a query",
  tags: ["search"],
  request: { query: searchTypeaheadQuerySchema },
  responses: {
    200: jsonResponse(searchTypeaheadSchema, "Up to five users and three games"),
    400: errorResponse("Malformed input (including a NUL in the cursor)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/search/users` — accounts matching a query, newest first. */
export const searchUsersRoute = createRoute({
  method: "get",
  path: "/api/v1/search/users",
  summary: "Search accounts, newest first",
  tags: ["search"],
  request: { query: searchPageQuerySchema },
  responses: {
    200: jsonResponse(searchUsersPageSchema, "One page of matching accounts"),
    400: errorResponse("Malformed input (including a NUL in the cursor)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/search/posts` — top-level posts matching a query, newest first. */
export const searchPostsRoute = createRoute({
  method: "get",
  path: "/api/v1/search/posts",
  summary: "Search posts, newest first",
  tags: ["search"],
  request: { query: searchPageQuerySchema },
  responses: {
    200: jsonResponse(searchPostsPageSchema, "One page of matching posts"),
    400: errorResponse("Malformed input (including a NUL in the cursor)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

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
  actor: postAuthorSchema.nullable(),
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

export const pushStatusSchema = z.object({
  publicKey: z.string().nullable(),
  endpoint: z.string().nullable(),
});

/** The browser's subscription input, the same two fields `push.subscribe` took. */
export const pushSubscriptionBodySchema = z.object({
  endpoint: pushEndpoint,
  applicationServerKey: webPushPublicKey,
});

export const pushSubscribeResultSchema = z.object({ enabled: z.literal(true) });
export const pushUnsubscribeResultSchema = z.object({ enabled: z.literal(false) });

/** `GET /api/v1/push/subscription` — this login session's opt-in state. */
export const pushStatusRoute = createRoute({
  method: "get",
  path: "/api/v1/push/subscription",
  summary: "The signed-in session's browser-push state",
  tags: ["push"],
  responses: {
    200: jsonResponse(pushStatusSchema, "The public key and this session's endpoint"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/push/subscription` — opt this login session in. */
export const subscribePushRoute = createRoute({
  method: "put",
  path: "/api/v1/push/subscription",
  summary: "Subscribe this login session to browser push",
  tags: ["push"],
  request: {
    body: { content: { "application/json": { schema: pushSubscriptionBodySchema } } },
  },
  responses: {
    200: jsonResponse(pushSubscribeResultSchema, "Push is enabled for this session"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    409: errorResponse("The endpoint is owned by another login session"),
    412: errorResponse("Push is disabled, or the VAPID key does not match"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/push/subscription` — opt this login session out. */
export const unsubscribePushRoute = createRoute({
  method: "delete",
  path: "/api/v1/push/subscription",
  summary: "Unsubscribe this login session from browser push",
  tags: ["push"],
  responses: {
    200: jsonResponse(pushUnsubscribeResultSchema, "Push is disabled for this session"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** The caller's own session user — the one route carrying account-private fields. */
export const meSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  image: z.string().nullable(),
  createdAt: isoDateTime,
  updatedAt: isoDateTime,
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  role: z.string().nullable(),
  banned: z.boolean().nullable(),
  banReason: z.string().nullable(),
  banExpires: isoDateTime.nullable(),
  twoFactorEnabled: z.boolean().nullable(),
  lastLoginMethod: z.string().nullable(),
  dateOfBirth: isoDateTime.nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  imageOriginal: z.string().nullable(),
  bannerImageOriginal: z.string().nullable(),
  themePreference: z.string().nullable(),
  localePreference: z.string().nullable(),
  legalAcceptedAt: isoDateTime.nullable(),
  legalVersion: z.string().nullable(),
  isPrivate: z.boolean().nullable(),
});

// SAFETY: BADGE_IDS is the closed catalog; spreading it only loses the tuple type.
const badgeIdSchema = z.enum([...BADGE_IDS] as [BadgeId, ...BadgeId[]]);

/** One user's profile: the public columns, the counts and the viewer's state. */
export const profileSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  followerCount: z.number().int(),
  followingCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
  suspended: z.boolean(),
  badges: z.array(badgeIdSchema),
});

/** One account on a followers/following page. */
export const followListUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  followedAt: isoDateTime,
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
});

/** One account in the inbound follow-request inbox. */
export const followRequestUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable(),
  displayUsername: z.string().nullable(),
  image: z.string().nullable(),
  bio: z.string().nullable(),
  bannerImage: z.string().nullable(),
  createdAt: isoDateTime,
  isPrivate: z.boolean().nullable(),
  requestedAt: isoDateTime,
  viewerIsFollowing: z.boolean(),
  hasRequested: z.boolean(),
});

export const followListPageSchema = pageOf(followListUserSchema);
export const followRequestPageSchema = pageOf(followRequestUserSchema);

export const followResultSchema = z.object({
  userId: z.string(),
  followerCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
  requested: z.boolean(),
});

export const followAcceptResultSchema = z.object({
  userId: z.string(),
  followerCount: z.number().int(),
  viewerIsFollowing: z.boolean(),
});

export const followRejectResultSchema = z.object({ userId: z.string(), rejected: z.literal(true) });
export const followCancelResultSchema = z.object({
  userId: z.string(),
  cancelled: z.literal(true),
});

export const profileImageResultSchema = z.object({
  kind: z.enum(IMAGE_KINDS),
  url: z.string(),
  originalUrl: z.string(),
});

export const profileImageRemoveResultSchema = z.object({
  kind: z.enum(IMAGE_KINDS),
  url: z.null(),
});

/** The follow-list window: the same cursor and page bounds oRPC serves. */
export const followPageQuerySchema = z.object({
  cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
  limit: z.coerce.number().int().min(1).max(FOLLOW_PAGE_SIZE_MAX).default(FOLLOW_PAGE_SIZE),
});

const userIdParam = z.object({ userId: z.string().min(1) });
const requesterIdParam = z.object({ requesterId: z.string().min(1) });
const targetIdParam = z.object({ targetId: z.string().min(1) });
const imageKindParam = z.object({ kind: z.enum(IMAGE_KINDS) });

/** The two files `user.uploadImage` took: the untouched original and the display copy. */
export const profileImageFormSchema = z.object({
  original: z.instanceof(File).openapi({ type: "string", format: "binary" }),
  display: z.instanceof(File).openapi({ type: "string", format: "binary" }),
});

/** `GET /api/v1/me` — the caller's own session user, private fields included. */
export const meRoute = createRoute({
  method: "get",
  path: "/api/v1/me",
  summary: "The signed-in user's own account",
  tags: ["me"],
  responses: {
    200: jsonResponse(meSchema, "The caller's session user"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/users/{username}` — one profile through the privacy boundary. */
export const userProfileRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}",
  summary: "One user's public profile by handle",
  tags: ["users"],
  request: { params: usernameParam },
  responses: {
    200: jsonResponse(profileSchema, "The profile projection"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/me/images/{kind}` — multipart avatar or banner replacement. */
export const uploadProfileImageRoute = createRoute({
  method: "put",
  path: "/api/v1/me/images/{kind}",
  summary: "Replace the signed-in user's avatar or banner",
  tags: ["users"],
  request: {
    params: imageKindParam,
    body: {
      content: { "multipart/form-data": { schema: profileImageFormSchema } },
      required: true,
    },
  },
  responses: {
    200: jsonResponse(profileImageResultSchema, "The stored image and original URLs"),
    400: errorResponse("Malformed input, a NUL character or a rejected image"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    413: errorResponse("Payload too large"),
    429: errorResponse("Rate limited"),
    501: errorResponse("Image uploads are not configured on this server"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/images/{kind}` — clear one image slot. */
export const removeProfileImageRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/images/{kind}",
  summary: "Clear the signed-in user's avatar or banner",
  tags: ["users"],
  request: { params: imageKindParam },
  responses: {
    200: jsonResponse(profileImageRemoveResultSchema, "The cleared slot"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    501: errorResponse("Image uploads are not configured on this server"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `PUT /api/v1/users/{userId}/follow` — follow or request, idempotent. */
export const followUserRoute = createRoute({
  method: "put",
  path: "/api/v1/users/{userId}/follow",
  summary: "Follow a user, or request to follow a private one",
  tags: ["users"],
  request: { params: userIdParam },
  responses: {
    200: jsonResponse(followResultSchema, "The target's new follower state"),
    400: errorResponse("Malformed input, a self-follow or a blocked pair"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such user"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/users/{userId}/follow` — unfollow or withdraw a request, idempotent. */
export const unfollowUserRoute = createRoute({
  method: "delete",
  path: "/api/v1/users/{userId}/follow",
  summary: "Unfollow a user, or withdraw a pending request",
  tags: ["users"],
  request: { params: userIdParam },
  responses: {
    200: jsonResponse(followResultSchema, "The target's new follower state"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such user"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `GET /api/v1/users/{username}/followers` — a profile's followers, newest first. */
export const userFollowersRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}/followers",
  summary: "List a profile's followers, newest first",
  tags: ["users"],
  request: { params: usernameParam, query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followListPageSchema, "One page of followers"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/users/{username}/following` — the users a profile follows. */
export const userFollowingRoute = createRoute({
  method: "get",
  path: "/api/v1/users/{username}/following",
  summary: "List the users a profile follows, newest first",
  tags: ["users"],
  request: { params: usernameParam, query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followListPageSchema, "One page of followed accounts"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    404: errorResponse("No such user, or hidden"),
    429: errorResponse("Rate limited"),
  },
});

/** `GET /api/v1/me/follow-requests` — the caller's inbound request inbox. */
export const followRequestsRoute = createRoute({
  method: "get",
  path: "/api/v1/me/follow-requests",
  summary: "List the signed-in user's inbound follow requests",
  tags: ["users"],
  request: { query: followPageQuerySchema },
  responses: {
    200: jsonResponse(followRequestPageSchema, "One page of pending requests"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/me/follow-requests/{requesterId}/accept` — approve a request. */
export const acceptFollowRequestRoute = createRoute({
  method: "put",
  path: "/api/v1/me/follow-requests/{requesterId}/accept",
  summary: "Accept a pending follow request",
  tags: ["users"],
  request: { params: requesterIdParam },
  responses: {
    200: jsonResponse(followAcceptResultSchema, "The requester and the new follower count"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    404: errorResponse("No such follow request"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/follow-requests/{requesterId}` — reject a request. */
export const rejectFollowRequestRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/follow-requests/{requesterId}",
  summary: "Reject a pending follow request",
  tags: ["users"],
  request: { params: requesterIdParam },
  responses: {
    200: jsonResponse(followRejectResultSchema, "The rejected requester"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/users/{targetId}/follow-request` — withdraw an outgoing request. */
export const cancelFollowRequestRoute = createRoute({
  method: "delete",
  path: "/api/v1/users/{targetId}/follow-request",
  summary: "Withdraw the signed-in user's outgoing follow request",
  tags: ["users"],
  request: { params: targetIdParam },
  responses: {
    200: jsonResponse(followCancelResultSchema, "The target whose request was withdrawn"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** Every route the REST surface defines, in mounting order. */
export const restRoutes = [
  listGamesRoute,
  gameBySlugRoute,
  meFavoriteGamesRoute,
  userFavoriteGamesRoute,
  setFavoriteRoute,
  unsetFavoriteRoute,
  searchTypeaheadRoute,
  searchUsersRoute,
  searchPostsRoute,
  listNotificationsRoute,
  notificationUnreadCountRoute,
  markNotificationsReadRoute,
  deleteNotificationRoute,
  clearNotificationsRoute,
  pushStatusRoute,
  subscribePushRoute,
  unsubscribePushRoute,
  meRoute,
  userProfileRoute,
  uploadProfileImageRoute,
  removeProfileImageRoute,
  followUserRoute,
  unfollowUserRoute,
  userFollowersRoute,
  userFollowingRoute,
  followRequestsRoute,
  acceptFollowRequestRoute,
  rejectFollowRequestRoute,
  cancelFollowRequestRoute,
] as const;
