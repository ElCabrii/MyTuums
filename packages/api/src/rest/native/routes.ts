import type { OpenAPIHono } from "@hono/zod-openapi";
import { getClientIp } from "@my-tuums/auth/client-ip";
import { nativeRedirectUrl, parseNativeAuthorization } from "@my-tuums/auth/native";
import { AppError } from "../../errors.js";
import { issueAuthorizationCode, redeemAuthorizationCode } from "../../native-auth.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  noNulInput,
  publicRateLimit,
  rateLimit,
  refuseBanned,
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
        refuseBanned(),
        rateLimit(RATE_LIMITS.nativeAuthorize),
        noNulInput(),
      ],
    },
    async (c) => {
      const user = c.get("user");
      if (!user) throw new AppError("UNAUTHORIZED");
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
      return c.json({ token: session.token, expiresAt: session.expiresAt.toISOString() }, 200);
    },
  );
}
