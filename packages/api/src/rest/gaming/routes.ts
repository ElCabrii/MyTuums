import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { AppError } from "../../errors.js";
import {
  completeGamingLink,
  createSteamGameCardToken,
  listGamingAccounts,
  readFollowedGamePlayers,
  readOwnGameData,
  readSteamLibrary,
  readUserGaming,
  refreshGamingAccount,
  refuseDeactivated,
  removeGamingAccount,
  startGamingLink,
  updateGamingAccount,
} from "../../gaming-accounts.js";
import { createGamingClient } from "../../gaming-client.js";
import {
  createCs2MatchCardToken,
  createDota2MatchCardToken,
  createMatchCardToken,
  readOwnCs2Matches,
  readOwnDota2Matches,
  readOwnMatches,
  readSharedCs2Matches,
  readSharedDota2Matches,
  readSharedMatches,
  readUserCs2Matches,
  readUserDota2Matches,
  readUserMatches,
} from "../../gaming-matches.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { wirePostCs2MatchCard, wirePostDota2MatchCard, wirePostMatchCard } from "../match-card.js";
import { memberGates, type RestEnv } from "../middleware.js";
import { wirePostSteamGameCard } from "../steam-game-card.js";
import {
  completeGamingLinkRoute,
  createCs2MatchCardRoute,
  createDota2MatchCardRoute,
  createMatchCardRoute,
  createSteamGameCardRoute,
  followedGamePlayersRoute,
  listGamingAccountsRoute,
  ownCs2MatchesRoute,
  ownDota2MatchesRoute,
  ownGameDataRoute,
  ownMatchesRoute,
  refreshGamingAccountRoute,
  removeGamingAccountRoute,
  sharedCs2MatchesRoute,
  sharedDota2MatchesRoute,
  sharedMatchesRoute,
  startGamingLinkRoute,
  updateGamingAccountRoute,
  userCs2MatchesRoute,
  userDota2MatchesRoute,
  userGamingRoute,
  userMatchesRoute,
  userSteamLibraryRoute,
} from "./contract.js";
import {
  wireFollowedGamePlayers,
  wireGamingAccount,
  wireOwnGameData,
  wireRecentCs2Matches,
  wireRecentDota2Matches,
  wireRecentMatches,
  wireSharedCs2Matches,
  wireSharedDota2Matches,
  wireSharedMatches,
  wireSteamLibrary,
  wireUserGaming,
} from "./wire.js";

/** The signed-in caller with what every gaming handler needs. */
function caller(c: HonoContext<RestEnv>) {
  const current = c.get("session");
  if (!current) throw new AppError("UNAUTHORIZED");
  const { db, webOrigin, gaming, writesBlocked } = c.get("services");
  return {
    db,
    webOrigin,
    writesBlocked: writesBlocked === true,
    userId: current.user.id,
    sessionId: current.session.id,
    gaming: createGamingClient(gaming, { service: "server", requestId: c.get("requestId") }),
  };
}

/** A deactivated account has no session; this stops a request that had already passed that check. */
function requireOpenAccount(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const { db, userId } = caller(c);
    await refuseDeactivated(db, userId);
    return next();
  };
}

export function registerGamingRoutes(app: OpenAPIHono<RestEnv>) {
  const protectedRead = memberGates(RATE_LIMITS.read);
  const protectedLink = [...memberGates(RATE_LIMITS.gamingLink), requireOpenAccount()];
  const protectedRefresh = [...memberGates(RATE_LIMITS.gamingRefresh), requireOpenAccount()];

  app.openapi({ ...listGamingAccountsRoute, middleware: protectedRead }, async (c) => {
    const { db, userId } = caller(c);
    const accounts = await listGamingAccounts(db, userId);
    return c.json({ items: accounts.map(wireGamingAccount), nextCursor: null }, 200);
  });

  app.openapi({ ...startGamingLinkRoute, middleware: protectedLink }, async (c) => {
    const { db, gaming, userId, sessionId, webOrigin } = caller(c);
    const { provider } = c.req.valid("json");
    const attempt = await startGamingLink(db, gaming, { userId, sessionId, webOrigin, provider });
    return c.json(
      {
        attemptId: attempt.attemptId,
        authorizeUrl: attempt.authorizeUrl,
        expiresAt: attempt.expiresAt.toISOString(),
      },
      201,
    );
  });

  app.openapi({ ...completeGamingLinkRoute, middleware: protectedLink }, async (c) => {
    const { db, gaming, userId, sessionId, webOrigin } = caller(c);
    const { state, entries } = c.req.valid("json");
    const account = await completeGamingLink(db, gaming, {
      userId,
      sessionId,
      webOrigin,
      state,
      entries,
    });
    return c.json(wireGamingAccount(account), 200);
  });

  // Before the routes of one `{linkId}`, as the contract lists them.
  app.openapi({ ...ownCs2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const page = await readOwnCs2Matches(db, gaming, { userId, ...c.req.valid("query") });
    return c.json(wireRecentCs2Matches(page), 200);
  });

  app.openapi({ ...ownDota2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const page = await readOwnDota2Matches(db, gaming, { userId, ...c.req.valid("query") });
    return c.json(wireRecentDota2Matches(page), 200);
  });

  app.openapi({ ...updateGamingAccountRoute, middleware: protectedLink }, async (c) => {
    const { db, userId } = caller(c);
    const { linkId } = c.req.valid("param");
    const settings = c.req.valid("json");
    return c.json(
      wireGamingAccount(await updateGamingAccount(db, { userId, linkId, settings })),
      200,
    );
  });

  app.openapi({ ...removeGamingAccountRoute, middleware: protectedLink }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { linkId } = c.req.valid("param");
    const { removed } = await removeGamingAccount(db, gaming, { userId, linkId });
    return c.json({ removed }, 200);
  });

  app.openapi({ ...refreshGamingAccountRoute, middleware: protectedRefresh }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { linkId } = c.req.valid("param");
    const { status, nextRefreshAt } = await refreshGamingAccount(db, gaming, { userId, linkId });
    return c.json({ status, nextRefreshAt }, 202);
  });

  app.openapi({ ...userGamingRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId, writesBlocked } = caller(c);
    const { username } = c.req.valid("param");
    return c.json(
      wireUserGaming(
        await readUserGaming(db, gaming, { username, viewerId: userId, writesBlocked }),
      ),
      200,
    );
  });

  app.openapi({ ...userSteamLibraryRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const library = await readSteamLibrary(db, gaming, {
      username,
      viewerId: userId,
      ...c.req.valid("query"),
    });
    return c.json(wireSteamLibrary(library), 200);
  });

  app.openapi({ ...ownMatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const page = await readOwnMatches(db, gaming, { userId, ...c.req.valid("query") });
    return c.json(wireRecentMatches(page), 200);
  });

  app.openapi({ ...ownGameDataRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { slug } = c.req.valid("param");
    return c.json(wireOwnGameData(await readOwnGameData(db, gaming, { userId, slug })), 200);
  });

  app.openapi({ ...followedGamePlayersRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { slug } = c.req.valid("param");
    return c.json(
      wireFollowedGamePlayers(
        await readFollowedGamePlayers(db, gaming, { viewerId: userId, slug }),
      ),
      200,
    );
  });

  // The `read` budget: like a profile's matches it asks Gaming one thing and stores nothing.
  app.openapi({ ...createMatchCardRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { matchCard, token, expiresAt } = await createMatchCardToken(
      db,
      gaming,
      c.get("services").matchCardToken,
      { userId, linkId: c.req.valid("param").linkId, matchId: c.req.valid("json").matchId },
    );
    return c.json(
      { token, expiresAt: expiresAt.toISOString(), matchCard: wirePostMatchCard(matchCard) },
      201,
    );
  });

  app.openapi({ ...createCs2MatchCardRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { cs2MatchCard, token, expiresAt } = await createCs2MatchCardToken(
      db,
      gaming,
      c.get("services").matchCardToken,
      { userId, linkId: c.req.valid("param").linkId, matchId: c.req.valid("json").matchId },
    );
    return c.json(
      {
        token,
        expiresAt: expiresAt.toISOString(),
        cs2MatchCard: wirePostCs2MatchCard(cs2MatchCard),
      },
      201,
    );
  });

  app.openapi({ ...createDota2MatchCardRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { dota2MatchCard, token, expiresAt } = await createDota2MatchCardToken(
      db,
      gaming,
      c.get("services").matchCardToken,
      { userId, linkId: c.req.valid("param").linkId, matchId: c.req.valid("json").matchId },
    );
    return c.json(
      {
        token,
        expiresAt: expiresAt.toISOString(),
        dota2MatchCard: wirePostDota2MatchCard(dota2MatchCard),
      },
      201,
    );
  });

  app.openapi({ ...createSteamGameCardRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { steamGameCard, token, expiresAt } = await createSteamGameCardToken(
      db,
      gaming,
      c.get("services").steamGameCardToken,
      { userId, linkId: c.req.valid("param").linkId, appId: c.req.valid("json").appId },
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(
      {
        token,
        expiresAt: expiresAt.toISOString(),
        steamGameCard: wirePostSteamGameCard(steamGameCard),
      },
      201,
    );
  });

  app.openapi({ ...userMatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireRecentMatches(await readUserMatches(db, gaming, page)), 200);
  });

  app.openapi({ ...sharedMatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireSharedMatches(await readSharedMatches(db, gaming, page)), 200);
  });

  app.openapi({ ...userCs2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireRecentCs2Matches(await readUserCs2Matches(db, gaming, page)), 200);
  });

  app.openapi({ ...sharedCs2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireSharedCs2Matches(await readSharedCs2Matches(db, gaming, page)), 200);
  });

  app.openapi({ ...userDota2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireRecentDota2Matches(await readUserDota2Matches(db, gaming, page)), 200);
  });

  app.openapi({ ...sharedDota2MatchesRoute, middleware: protectedRead }, async (c) => {
    const { db, gaming, userId } = caller(c);
    const { username } = c.req.valid("param");
    const page = { username, viewerId: userId, ...c.req.valid("query") };
    return c.json(wireSharedDota2Matches(await readSharedDota2Matches(db, gaming, page)), 200);
  });
}
