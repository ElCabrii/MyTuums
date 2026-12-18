import { createRoute } from "@hono/zod-openapi";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  SEARCH_PAGE_SIZE,
  SEARCH_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../../constants.js";
import { searchPostItemSchema } from "../posts/contract.js";
import { errorResponse, isoDateTime, jsonResponse, pageOf } from "../schema.js";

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

export const searchUsersPageSchema = pageOf(searchUserItemSchema);

export const searchPostsPageSchema = z.object({
  items: z.array(searchPostItemSchema),
  nextCursor: z.string().nullable(),
  /** Hashtag key to game slug, for the links inside the results. */
  gameMentions: z.record(z.string(), z.string()),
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

export const searchRoutes = [searchTypeaheadRoute, searchUsersRoute, searchPostsRoute] as const;
