import type { OpenAPIHono } from "@hono/zod-openapi";
import { ONBOARDING_REQUIRED_MESSAGE } from "@my-tuums/auth/rules";
import { AppError } from "../../errors.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "../../games.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  noNulInput,
  publicRateLimit,
  publicReadGates,
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  gameBySlugRoute,
  listGamesRoute,
  meFavoriteGamesRoute,
  setFavoriteRoute,
  unsetFavoriteRoute,
  userFavoriteGamesRoute,
} from "./contract.js";
import { wireFavoriteGame, wireFavoriteResult, wireGameCard, wireGamePage } from "./wire.js";

export function registerGameRoutes(app: OpenAPIHono<RestEnv>) {
  const protectedRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.read),
    noNulInput(),
  ];

  const protectedWrites = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.favoriteGame),
    noNulInput(),
  ];

  app.openapi(
    {
      ...listGamesRoute,
      middleware: [publicReadGates(), publicRateLimit(RATE_LIMITS.read)],
    },
    (c) => {
      const input = c.req.valid("query");
      return listGames(c.get("services").db, input).then((page) =>
        c.json({ items: page.items.map(wireGameCard), nextCursor: page.nextCursor }, 200),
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
      return c.json(wireGamePage(row), 200);
    },
  );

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
    return c.json({ items: page.items.map(wireFavoriteGame), nextCursor: page.nextCursor }, 200);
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
    return c.json({ items: page.items.map(wireFavoriteGame), nextCursor: page.nextCursor }, 200);
  });

  app.openapi({ ...setFavoriteRoute, middleware: protectedWrites }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { slug } = c.req.valid("param");
    const result = await setGameFavorite(c.get("services").db, slug, user.id, true);
    return c.json(wireFavoriteResult(result), 200);
  });

  app.openapi({ ...unsetFavoriteRoute, middleware: protectedWrites }, async (c) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const { slug } = c.req.valid("param");
    const result = await setGameFavorite(c.get("services").db, slug, user.id, false);
    return c.json(wireFavoriteResult(result), 200);
  });
}
