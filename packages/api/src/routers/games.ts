import { LOCALE_PREFERENCES, USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  GAME_SLUG_MAX_LENGTH,
  GAMES_PAGE_SIZE,
  GAMES_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
} from "../constants.js";
import { AppError } from "../errors.js";
import { RATE_LIMITS } from "../rate-limit.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "../games.js";
import {
  guardedProtectedProcedure,
  publicRateLimit,
  guardedPublicReadProcedure,
  publicReadProcedure,
  rateLimit,
} from "../procedures.js";

// shortcut: legacy oRPC bridge for pre-REST tabs, remove once production tabs are on the REST bundle
/** Compatibility procedures for the production bundle predating REST. */
export const gameRouter = {
  /**
   * One game's public page data, resolved by URL slug. NOT_FOUND for an
   * unknown slug — indistinguishable from a delisted one, because the
   * catalog never delists (Q29): a slug that once resolved always resolves.
   */
  bySlug: guardedPublicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH),
        locale: z.enum(LOCALE_PREFERENCES).default("en"),
      }),
    )
    .handler(async ({ input, context }) => {
      const row = await getGameBySlug(context.db, {
        ...input,
        viewerId: context.user?.id ?? null,
      });
      if (!row) throw new AppError("NOT_FOUND", { message: "No such game." });
      return row;
    }),

  /**
   * The public `/games` index: every game the catalog has ever tracked
   * (Q29 — dropouts included, by last-known rank), 20 per page (Q23),
   * keyset-paginated per sort through the walker above. An optional `q`
   * narrows it with the same matcher the typeahead uses — the page's search
   * bar and the `/search` results' Games section are this one procedure,
   * which is why it stays public rather than riding the session-gated
   * search group: an anonymous visitor's directory search must work (Q6).
   * The `upcoming` sort lists unreleased games only (TBA or future release),
   * most-wanted first by IGDB hypes.
   */
  list: publicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        sort: z.enum(["popularity", "name", "year", "favorites", "upcoming"]).default("popularity"),
        q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH).optional(),
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z.number().int().min(1).max(GAMES_PAGE_SIZE_MAX).default(GAMES_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) => listGames(context.db, input)),

  /**
   * Favorites a game — the `post.bookmark` pair's mirror with one public
   * consequence: the denormalized `favorite_count` moves in the SAME
   * transaction, and only when the insert actually inserted. Idempotent by
   * the composite primary key (`onConflictDoNothing`), so a double-click can
   * neither double the count nor error; a re-favorite after unfavorite
   * re-inserts a fresh row, moving the game back to the top of the rail.
   *
   * No notification, no relationship lock — a favorite stamps a game, not a
   * person (Q17).
   */
  favorite: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.favoriteGame))
    .input(z.object({ slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH) }))
    .handler(({ input, context }) =>
      setGameFavorite(context.db, input.slug, context.user.id, true),
    ),

  /**
   * Unfavorites a game. Idempotent; the count decrements only when a row
   * was actually deleted, in the same transaction. Like `post.unbookmark`,
   * deliberately no visibility check on the target: the only row this can
   * delete is the caller's own, and a favorite must never become stuck.
   * The catalog never delists (Q29), so a slug lookup that fails means
   * there is nothing to unfavorite — NOT_FOUND is honest, not a leak.
   */
  unfavorite: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.favoriteGame))
    .input(z.object({ slug: z.string().trim().min(1).max(GAME_SLUG_MAX_LENGTH) }))
    .handler(({ input, context }) =>
      setGameFavorite(context.db, input.slug, context.user.id, false),
    ),

  /**
   * One profile's favorites rail (Q11/Q25): the games a user has favorited,
   * newest first, with bounded keyset pages. Session-gated
   * like every profile surface, and read through `visibleUser` so a banned
   * owner (or a blocked pair) answers NOT_FOUND exactly like their profile
   * does — the rail never outlives the page that carries it. A private
   * owner's rail reads as EMPTY for viewers who are neither the owner nor an
   * approved follower — the same redaction the follow graphs apply, so the
   * rail cannot disagree with the locked profile carrying it.
   */
  favorites: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        username: z.string().trim().min(USERNAME_MIN_LENGTH).max(USERNAME_MAX_LENGTH),
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
      }),
    )
    .handler(({ input, context }) =>
      listGameFavorites(context.db, { ...input, viewerId: context.user.id }),
    ),
};
