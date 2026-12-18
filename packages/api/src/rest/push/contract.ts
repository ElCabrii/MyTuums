import { createRoute, z } from "@hono/zod-openapi";
import { pushEndpoint, webPushPublicKey } from "../../web-push.js";
import { errorResponse, jsonResponse } from "../schema.js";

export const pushStatusSchema = z.object({
  publicKey: z.string().nullable(),
  endpoint: z.string().nullable(),
});

/** The browser's subscription input, the same two fields `push.subscribe` took. */
export const pushSubscriptionBodySchema = z.object({
  endpoint: pushEndpoint,
  applicationServerKey: webPushPublicKey,
});

export const pushSubscribeResultSchema = z.object({ enabled: z.literal(true) });
export const pushUnsubscribeResultSchema = z.object({ enabled: z.literal(false) });

/** `GET /api/v1/push/subscription` — this login session's opt-in state. */
export const pushStatusRoute = createRoute({
  method: "get",
  path: "/api/v1/push/subscription",
  summary: "The signed-in session's browser-push state",
  tags: ["push"],
  responses: {
    200: jsonResponse(pushStatusSchema, "The public key and this session's endpoint"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Legal consent, onboarding or a ban is outstanding"),
    429: errorResponse("Rate limited"),
  },
});

/** `PUT /api/v1/push/subscription` — opt this login session in. */
export const subscribePushRoute = createRoute({
  method: "put",
  path: "/api/v1/push/subscription",
  summary: "Subscribe this login session to browser push",
  tags: ["push"],
  request: {
    body: { content: { "application/json": { schema: pushSubscriptionBodySchema } } },
  },
  responses: {
    200: jsonResponse(pushSubscribeResultSchema, "Push is enabled for this session"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    409: errorResponse("The endpoint is owned by another login session"),
    412: errorResponse("Push is disabled, or the VAPID key does not match"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/push/subscription` — opt this login session out. */
export const unsubscribePushRoute = createRoute({
  method: "delete",
  path: "/api/v1/push/subscription",
  summary: "Unsubscribe this login session from browser push",
  tags: ["push"],
  responses: {
    200: jsonResponse(pushUnsubscribeResultSchema, "Push is disabled for this session"),
    400: errorResponse("Malformed input (including a NUL character)"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or consent/onboarding/ban outstanding"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const pushRoutes = [pushStatusRoute, subscribePushRoute, unsubscribePushRoute] as const;
