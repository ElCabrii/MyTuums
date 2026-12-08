import { createRoute } from "@hono/zod-openapi";
import { LOCALE_PREFERENCES, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  GAMES_PAGE_SIZE,
  GAMES_PAGE_SIZE_MAX,
  SEARCH_PAGE_SIZE,
  SEARCH_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../constants.js";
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
] as const;
