import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  SEARCH_PAGE_SIZE,
  SEARCH_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../../constants.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { protectedProcedure, rateLimit } from "../procedures.js";
import { searchPosts, searchTypeahead, searchUsers } from "../search.js";

/**
 * The `search` procedure group on Postgres: typeahead, users, posts. Inputs,
 * rate limits and the NUL no-match answer are D1's; the database work is the
 * folded Postgres search.
 */
export const searchRouter = {
  /** The header dropdown: up to 5 matching profiles and 3 matching games. */
  typeahead: protectedProcedure
    .use(rateLimit(RATE_LIMITS.search))
    .input(z.object({ q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH) }))
    .handler(({ input, context }) =>
      searchTypeahead(context.db, { q: input.q, viewerId: context.user.id }),
    ),

  /** Pages users matching a query, newest first, keyset-paginated. */
  users: protectedProcedure
    .use(rateLimit(RATE_LIMITS.search))
    .input(
      z.object({
        q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH),
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z.number().int().min(1).max(SEARCH_PAGE_SIZE_MAX).default(SEARCH_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) =>
      searchUsers(context.db, { ...input, viewerId: context.user.id }),
    ),

  /**
   * Pages posts matching a query, newest first. Neither tombstone is a result,
   * replies are excluded, and the visibility filter is D1's.
   */
  posts: protectedProcedure
    .use(rateLimit(RATE_LIMITS.search))
    .input(
      z.object({
        q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH),
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z.number().int().min(1).max(SEARCH_PAGE_SIZE_MAX).default(SEARCH_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) =>
      searchPosts(context.db, { ...input, viewerId: context.user.id }),
    ),
};
