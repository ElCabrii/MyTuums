import { createRoute, z } from "@hono/zod-openapi";
import { CODE_VERIFIER, NATIVE_PLATFORMS } from "@my-tuums/auth/native";
import { errorResponse, isoDateTime, jsonResponse } from "../schema.js";

/**
 * Native-app sign-in (docs/native-auth.md). The parameter names are OAuth's
 * (RFC 6749, 7636), because they travel unchanged from the app's browser URL.
 * `parseNativeAuthorization` is the authority on what they may hold; this
 * schema only bounds their shape.
 */
export const nativeAuthorizationBodySchema = z.object({
  platform: z.enum(NATIVE_PLATFORMS),
  redirect_uri: z.string().max(256),
  code_challenge: z.string().max(128),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(512),
  device_name: z.string().max(512).optional(),
});

export const nativeAuthorizationResultSchema = z.object({
  /** The app's redirect URI with `code` and `state` appended. */
  redirectUrl: z.string(),
});

export const nativeSessionBodySchema = z.object({
  code: z.string().min(1).max(128),
  code_verifier: z.string().regex(CODE_VERIFIER),
  redirect_uri: z.string().max(256),
});

export const nativeSessionResultSchema = z.object({
  /** Sent as `Authorization: Bearer <token>`; keep it in the OS credential store. */
  token: z.string(),
  expiresAt: isoDateTime,
});

/** `POST /api/v1/native/authorizations` — a signed-in browser approves an app's sign-in. */
export const createNativeAuthorizationRoute = createRoute({
  method: "post",
  path: "/api/v1/native/authorizations",
  summary: "Approve a native app's sign-in and issue its one-time code",
  description:
    "Cookie-authenticated and same-origin only: a bearer token is refused here, so a native login cannot mint further logins.",
  tags: ["native"],
  request: {
    body: { content: { "application/json": { schema: nativeAuthorizationBodySchema } } },
  },
  responses: {
    200: jsonResponse(nativeAuthorizationResultSchema, "Where to send the browser next"),
    400: errorResponse("A parameter is malformed or the redirect is not allowed"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused, or the account is banned"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `POST /api/v1/native/sessions` — the app redeems its code for a login. */
export const createNativeSessionRoute = createRoute({
  method: "post",
  path: "/api/v1/native/sessions",
  summary: "Exchange a one-time code and PKCE verifier for a bearer token",
  description:
    "No session is needed. The code works once and expires after a minute; every failure answers alike.",
  tags: ["native"],
  request: {
    body: { content: { "application/json": { schema: nativeSessionBodySchema } } },
  },
  responses: {
    200: jsonResponse(nativeSessionResultSchema, "A new login for this device"),
    400: errorResponse("The code is unknown, used, expired or does not match"),
    403: errorResponse("The account is banned"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const nativeRoutes = [createNativeAuthorizationRoute, createNativeSessionRoute] as const;
