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
  restErrorBodySchema,
  restErrorCodeSchema,
  restErrorSchema,
  setFavoriteRoute,
  unsetFavoriteRoute,
  userFavoriteGamesRoute,
} from "./contract.js";
import { APP_ERROR_CODES } from "./codes.js";
import { sendMessageRoute } from "./messages/contract.js";
import { createPostRoute } from "./posts/contract.js";

/**
 * The REST contract (plan 004 step 1): route definitions and zod schemas
 * only, no server code. These pin the six games routes, the
 * input limits and the named response fields, so the web app and the OpenAPI
 * file are generated from exactly what is asserted here.
 */
describe("REST contract", () => {
  it("defines exactly the six games routes at /api/v1 paths", () => {
    const routes = [
      listGamesRoute,
      gameBySlugRoute,
      meFavoriteGamesRoute,
      userFavoriteGamesRoute,
      setFavoriteRoute,
      unsetFavoriteRoute,
    ];
    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      "get /api/v1/games",
      "get /api/v1/games/{slug}",
      "get /api/v1/me/favorite-games",
      "get /api/v1/users/{username}/favorite-games",
      "put /api/v1/me/favorite-games/{slug}",
      "delete /api/v1/me/favorite-games/{slug}",
    ]);
  });

  it("keeps the input limits on every input", () => {
    const query = gameListQuerySchema;
    expect(query.parse({})).toMatchObject({ sort: "popularity", limit: 20 });
    expect(query.safeParse({ limit: 0 }).success).toBe(false);
    expect(query.safeParse({ limit: 51 }).success).toBe(false);
    expect(query.safeParse({ limit: 50 }).success).toBe(true);
    expect(query.safeParse({ q: "x".repeat(101) }).success).toBe(false);
    expect(query.safeParse({ q: "x".repeat(100) }).success).toBe(true);
    expect(query.safeParse({ cursor: "c".repeat(513) }).success).toBe(false);

    const params = gameBySlugRoute.request.params;
    expect(params.safeParse({ slug: "s".repeat(120) }).success).toBe(true);
    expect(params.safeParse({ slug: "s".repeat(121) }).success).toBe(false);
    expect(params.safeParse({ slug: "" }).success).toBe(false);
    expect(gameBySlugRoute.request.query.parse({}).locale).toBe("en");

    const favorites = meFavoriteGamesRoute.request.query;
    expect(favorites.safeParse({ cursor: "c".repeat(513) }).success).toBe(false);
  });

  it("names every field of every games response", () => {
    expect([...gameCardSchema.keyof().options].sort()).toEqual(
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
    expect([...gamePageSchema.keyof().options].sort()).toEqual(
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
    expect([...favoriteResultSchema.keyof().options].sort()).toEqual(
      ["favoriteCount", "slug", "viewerHasFavoritedGame"].sort(),
    );
    expect([...favoriteGameItemSchema.keyof().options].sort()).toEqual(
      ["coverMediaPath", "firstReleaseYear", "name", "slug"].sort(),
    );
    expect([...gamesPageSchema.keyof().options].sort()).toEqual(["items", "nextCursor"]);
    expect([...favoriteGamesPageSchema.keyof().options].sort()).toEqual(["items", "nextCursor"]);
  });

  it("shapes every error as { error: { code, message, details } } with a fixed code list", () => {
    expect([...restErrorSchema.keyof().options]).toEqual(["error"]);
    expect([...restErrorBodySchema.keyof().options].sort()).toEqual(["code", "details", "message"]);
    expect([...restErrorCodeSchema.options]).toEqual([...APP_ERROR_CODES]);
    for (const route of [
      listGamesRoute,
      gameBySlugRoute,
      meFavoriteGamesRoute,
      userFavoriteGamesRoute,
      setFavoriteRoute,
      unsetFavoriteRoute,
    ]) {
      const responses = Object.keys(route.responses);
      expect(responses).toContain("200");
      expect(responses).toContain("400");
    }
  });
});

describe("the post and message forms", () => {
  const post = createPostRoute.request.body.content["multipart/form-data"].schema;
  const message = sendMessageRoute.request.body.content["multipart/form-data"].schema;
  const conversationId = "0d97ee29-7896-4c53-9161-c54fc1ca1b51";
  // The parts Kotlin's generated client really sends for the options an app leaves out.
  const unsetInPost = {
    parentId: "",
    quotedPostId: "",
    attachments: "",
    videoId: "",
    isPrivate: "",
  };
  const unsetInMessage = {
    recipientId: "",
    images: "",
    voice: "",
    voiceDurationMs: "",
    videoId: "",
  };

  it("read an empty optional part as an absent one", () => {
    expect(post.parse({ content: "hello", ...unsetInPost })).toEqual(
      post.parse({ content: "hello" }),
    );
    expect(message.parse({ conversationId, body: "hi", ...unsetInMessage })).toEqual(
      message.parse({ conversationId, body: "hi" }),
    );
  });

  it("still refuse an empty post, an empty message and a malformed option", () => {
    const image = new File(["x"], "a.png");
    expect(post.safeParse({ ...unsetInPost, content: "", attachments: image }).success).toBe(true);
    expect(message.safeParse({ ...unsetInMessage, conversationId, images: image }).success).toBe(
      true,
    );

    expect(post.safeParse({ ...unsetInPost, content: "" }).success).toBe(false);
    expect(post.safeParse({ ...unsetInPost, attachments: image }).success).toBe(false);
    expect(post.safeParse({ ...unsetInPost, content: "hi", parentId: "x" }).success).toBe(false);
    expect(post.safeParse({ ...unsetInPost, content: "hi", captions: "x" }).success).toBe(false);
    expect(message.safeParse({ ...unsetInMessage, conversationId, body: "" }).success).toBe(false);
    expect(message.safeParse({ ...unsetInMessage, conversationId: "", body: "hi" }).success).toBe(
      false,
    );
  });
});
