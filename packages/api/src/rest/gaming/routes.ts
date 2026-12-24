import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { AppError } from "../../errors.js";
import {
  completeGamingLink,
  listGamingAccounts,
  readSteamLibrary,
  readUserGaming,
  refreshGamingAccount,
  refuseDeactivated,
  removeGamingAccount,
  startGamingLink,
  updateGamingAccount,
} from "../../gaming-accounts.js";
import { createGamingClient } from "../../gaming-client.js";
import { RATE_LIMITS, type RateLimitPolicy } from "../../rate-limit.js";
import {
  noNulInput,
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import {
  completeGamingLinkRoute,
  listGamingAccountsRoute,
  refreshGamingAccountRoute,
  removeGamingAccountRoute,
  startGamingLinkRoute,
  updateGamingAccountRoute,
  userGamingRoute,
  userSteamLibraryRoute,
} from "./contract.js";
import { wireGamingAccount, wireSteamLibrary, wireUserGaming } from "./wire.js";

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
  const gates = (policy: RateLimitPolicy) => [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(policy),
    noNulInput(),
  ];
  const protectedRead = gates(RATE_LIMITS.read);
  const protectedLink = [...gates(RATE_LIMITS.gamingLink), requireOpenAccount()];
  const protectedRefresh = [...gates(RATE_LIMITS.gamingRefresh), requireOpenAccount()];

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
}
