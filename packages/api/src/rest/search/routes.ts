import type { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "../../errors.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { searchPosts, searchTypeahead, searchUsers } from "../../search.js";
import { wirePost } from "../posts/wire.js";
import {
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import { searchPostsRoute, searchTypeaheadRoute, searchUsersRoute } from "./contract.js";
import { wireSearchUser } from "./wire.js";

export function registerSearchRoutes(app: OpenAPIHono<RestEnv>) {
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
        items: page.items.map((item) => ({ ...wirePost(item), repostedBy: null })),
        nextCursor: page.nextCursor,
        gameMentions: page.gameMentions,
      },
      200,
    );
  });
}
