import { describe, expect, it } from "vitest";
import {
  favoriteGameItemSchema,
  favoriteGamesPageSchema,
  favoriteResultSchema,
  gameBySlugRoute,
  gameCardSchema,
  gameListQuerySchema,
  gamePageSchema,
  gamesPageSchema,
  listGamesRoute,
  meFavoriteGamesRoute,
  restErrorSchema,
  setFavoriteRoute,
  unsetFavoriteRoute,
} from "./contract.js";
import { APP_ERROR_CODES } from "./codes.js";

/**
 * The REST contract (plan 004 step 1): route definitions and zod schemas
 * only, no server code. These pin the five games routes, the oRPC-identical
 * input limits and the named response fields, so the web app and the OpenAPI
 * file are generated from exactly what is asserted here.
 */
describe("REST contract", () => {
  it("defines exactly the five games routes at /api/v1 paths", () => {
    const routes = [
      listGamesRoute,
      gameBySlugRoute,
      meFavoriteGamesRoute,
      setFavoriteRoute,
      unsetFavoriteRoute,
    ];
    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "get /api/v1/games",
      "get /api/v1/games/{slug}",
      "get /api/v1/me/favorite-games",
      "put /api/v1/me/favorite-games/{slug}",
      "delete /api/v1/me/favorite-games/{slug}",
    ]);
  });

  it("keeps the oRPC input limits on every input", () => {
    const query = gameListQuerySchema;
    expect(query.shape.sort.parse(undefined)).toBe("popularity");
    expect(query.shape.limit.parse(undefined)).toBe(20);
    expect(query.shape.limit.safeParse(0).success).toBe(false);
    expect(query.shape.limit.safeParse(51).success).toBe(false);
    expect(query.shape.limit.safeParse(50).success).toBe(true);
    expect(query.shape.q.safeParse("x".repeat(101)).success).toBe(false);
    expect(query.shape.q.safeParse("x".repeat(100)).success).toBe(true);
    expect(query.shape.cursor.safeParse("c".repeat(513)).success).toBe(false);

    const params = gameBySlugRoute.request.params;
    expect(params.shape.slug.safeParse("s".repeat(120)).success).toBe(true);
    expect(params.shape.slug.safeParse("s".repeat(121)).success).toBe(false);
    expect(params.shape.slug.safeParse("").success).toBe(false);
    expect(gameBySlugRoute.request.query.shape.locale.parse(undefined)).toBe("en");

    const favorites = meFavoriteGamesRoute.request.query;
    expect(favorites.shape.cursor.safeParse("c".repeat(513)).success).toBe(false);
  });

  it("names every field of every games response", () => {
    expect(Object.keys(gameCardSchema.shape).sort()).toEqual(
      [
        "coverMediaPath",
        "favoriteCount",
        "firstReleaseDate",
        "firstReleaseYear",
        "hypeCount",
        "igdbId",
        "name",
        "popularityRank",
        "slug",
      ].sort(),
    );
    expect(Object.keys(gamePageSchema.shape).sort()).toEqual(
      [
        "coverMediaPath",
        "favoriteCount",
        "firstReleaseDate",
        "firstReleaseYear",
        "genres",
        "hypeCount",
        "name",
        "platforms",
        "slug",
        "summary",
        "viewerHasFavoritedGame",
      ].sort(),
    );
    expect(Object.keys(favoriteResultSchema.shape).sort()).toEqual(
      ["favoriteCount", "slug", "viewerHasFavoritedGame"].sort(),
    );
    expect(Object.keys(favoriteGameItemSchema.shape).sort()).toEqual(
      ["coverMediaPath", "firstReleaseYear", "name", "slug"].sort(),
    );
    expect(Object.keys(gamesPageSchema.shape).sort()).toEqual(["items", "nextCursor"]);
    expect(Object.keys(favoriteGamesPageSchema.shape).sort()).toEqual(["items", "nextCursor"]);
  });

  it("shapes every error as { error: { code, message, details } } with a fixed code list", () => {
    const body = restErrorSchema.shape.error;
    expect(Object.keys(body.shape).sort()).toEqual(["code", "details", "message"]);
    expect(body.shape.code.options).toEqual([...APP_ERROR_CODES]);
    for (const route of [
      listGamesRoute,
      gameBySlugRoute,
      meFavoriteGamesRoute,
      setFavoriteRoute,
      unsetFavoriteRoute,
    ]) {
      const responses = Object.keys(route.responses);
      expect(responses).toContain("200");
      expect(responses).toContain("400");
    }
  });
});
