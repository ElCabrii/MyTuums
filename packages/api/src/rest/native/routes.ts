import type { OpenAPIHono } from "@hono/zod-openapi";
import { getClientIp } from "@my-tuums/auth/client-ip";
import { nativeRedirectUrl, parseNativeAuthorization } from "@my-tuums/auth/native";
import { AppError } from "../../errors.js";
import {
  issueAuthorizationCode,
  notifyNativeSignIn,
  pruneNativeSessions,
  redeemAuthorizationCode,
  requireFreshLogin,
  revokeIfAccountClosed,
} from "../../native-auth.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  noNulInput,
  publicRateLimit,
  rateLimit,
  refuseBanned,
  refuseNativeLogin,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import { createNativeAuthorizationRoute, createNativeSessionRoute } from "./contract.js";

export function registerNativeRoutes(app: OpenAPIHono<RestEnv>) {
  app.openapi(
    {
      ...createNativeAuthorizationRoute,
      middleware: [
        requireSignedIn(),
        refuseNativeLogin(),
        refuseBanned(),
        rateLimit(RATE_LIMITS.nativeAuthorize),
        noNulInput(),
      ],
    },
    async (c) => {
      const user = c.get("user");
      const current = c.get("session");
      if (!user || !current) throw new AppError("UNAUTHORIZED");
      requireFreshLogin(current.session.createdAt);
      const parsed = parseNativeAuthorization(c.req.valid("json"));
      if (!parsed.ok) throw new AppError("BAD_REQUEST", { message: `Invalid ${parsed.reason}.` });
      const code = await issueAuthorizationCode(c.get("services").db, user.id, parsed.value);
      return c.json(
        {
          redirectUrl: nativeRedirectUrl(parsed.value.redirectUri, {
            code,
            state: parsed.value.state,
          }),
        },
        200,
      );
    },
  );

  app.openapi(
    {
      ...createNativeSessionRoute,
      middleware: [publicRateLimit(RATE_LIMITS.nativeExchange), noNulInput()],
    },
    async (c) => {
      const body = c.req.valid("json");
      const redeemed = await redeemAuthorizationCode(c.get("services").db, {
        code: body.code,
        codeVerifier: body.code_verifier,
        redirectUri: body.redirect_uri,
      });
      const headers = c.req.raw.headers;
      const session = await c.env.createNativeSession({
        ...redeemed,
        ipAddress: getClientIp(headers),
        userAgent: headers.get("user-agent"),
      });
      // A deletion request that landed since the check has already run its
      // "delete every login"; this is the one login it could not see.
      await revokeIfAccountClosed(c.get("services").db, redeemed.userId);
      // After the insert, so two parallel exchanges still converge on ten.
      await pruneNativeSessions(c.get("services").db, redeemed.userId);
      await notifyNativeSignIn(c.get("services"), redeemed, c.get("requestId"));
      return c.json({ token: session.token, expiresAt: session.expiresAt.toISOString() }, 200);
    },
  );
}
