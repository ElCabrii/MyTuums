import { createRoute } from "@hono/zod-openapi";
import { LOCALE_PREFERENCES, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  GAMES_PAGE_SIZE,
  GAMES_PAGE_SIZE_MAX,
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
 * are identical to the oRPC game procedures they mirror; response schemas
 * name every field. Dates are ISO 8601 text — the games surface carries no
 * date columns, only unix-second integers, which stay integers here exactly
 * as oRPC serves them.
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

/** `GET /api/v1/games` — the public directory index (oRPC `game.list`). */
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

/** `GET /api/v1/games/{slug}` — one game's public page (oRPC `game.bySlug`). */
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

/** `GET /api/v1/users/{username}/favorite-games` — a profile's favorites rail (oRPC `game.favorites`). */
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

/** `PUT /api/v1/me/favorite-games/{slug}` — favorite, idempotent (oRPC `game.favorite`). */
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

/** `DELETE /api/v1/me/favorite-games/{slug}` — unfavorite, idempotent (oRPC `game.unfavorite`). */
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

/** Every route the REST surface defines, in mounting order. */
export const restRoutes = [
  listGamesRoute,
  gameBySlugRoute,
  meFavoriteGamesRoute,
  userFavoriteGamesRoute,
  setFavoriteRoute,
  unsetFavoriteRoute,
] as const;
