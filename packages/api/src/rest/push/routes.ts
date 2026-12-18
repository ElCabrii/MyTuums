import type { OpenAPIHono } from "@hono/zod-openapi";
import { AppError } from "../../errors.js";
import { pushStatus, subscribePush, unsubscribePush } from "../../push.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  noNulInput,
  rateLimit,
  refuseBanned,
  requireLegalConsent,
  requireOnboarding,
  requireSignedIn,
  type RestEnv,
} from "../middleware.js";
import { pushStatusRoute, subscribePushRoute, unsubscribePushRoute } from "./contract.js";
import { wirePushStatus } from "./wire.js";

export function registerPushRoutes(app: OpenAPIHono<RestEnv>) {
  const protectedRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.read),
    noNulInput(),
  ];

  const protectedMarkRead = [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(RATE_LIMITS.markRead),
    noNulInput(),
  ];

  app.openapi({ ...pushStatusRoute, middleware: protectedRead }, async (c) => {
    const user = c.get("user");
    const session = c.get("session");
    if (!user || !session) throw new AppError("UNAUTHORIZED");
    const status = await pushStatus(c.get("services").db, {
      viewerId: user.id,
      sessionId: session.session.id,
      publicKey: c.get("services").webPushPublicKey ?? null,
    });
    return c.json(wirePushStatus(status), 200);
  });

  app.openapi({ ...subscribePushRoute, middleware: protectedMarkRead }, async (c) => {
    const user = c.get("user");
    const session = c.get("session");
    if (!user || !session) throw new AppError("UNAUTHORIZED");
    const { endpoint, applicationServerKey } = c.req.valid("json");
    const result = await subscribePush(c.get("services").db, {
      userId: user.id,
      sessionId: session.session.id,
      publicKey: c.get("services").webPushPublicKey ?? null,
      endpoint,
      applicationServerKey,
    });
    return c.json({ enabled: result.enabled }, 200);
  });

  app.openapi({ ...unsubscribePushRoute, middleware: protectedMarkRead }, async (c) => {
    const session = c.get("session");
    if (!session) throw new AppError("UNAUTHORIZED");
    const result = await unsubscribePush(c.get("services").db, session.session.id);
    return c.json({ enabled: result.enabled }, 200);
  });
}
