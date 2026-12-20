import { createRoute, z } from "@hono/zod-openapi";
import { errorResponse, isoDateTime, jsonResponse } from "../schema.js";

/**
 * Self-service account deletion with a 30-day grace period (docs/product.md,
 * "Account deletion"). Both routes work with the browser cookie or a native
 * app's bearer token, and neither needs consent or onboarding: an account that
 * never finished signing up can still be deleted.
 */
export const requestAccountDeletionBodySchema = z.object({
  /**
   * Must be `true`: the request is explicit, never implied. A boolean with a
   * refinement rather than `z.literal(true)`, whose `const: true` makes the Swift
   * generator emit an unbuildable `Bool` enum.
   */
  confirm: z.boolean().refine((value) => value, "Confirm the deletion by sending true."),
});

export const accountDeletionResultSchema = z.object({
  /** When the account was deactivated. */
  requestedAt: isoDateTime,
  /** When it will be permanently deleted unless the owner signs in first. */
  scheduledFor: isoDateTime,
});

export const accountDeletionCancelResultSchema = z.object({
  /** False when no deletion was pending. */
  cancelled: z.boolean(),
});

/** `POST /api/v1/me/deletion` — deactivate the account now and schedule its deletion. */
export const requestAccountDeletionRoute = createRoute({
  method: "post",
  path: "/api/v1/me/deletion",
  summary: "Request deletion of the signed-in account",
  description:
    "Needs a sign-in from the last ten minutes. Signs the account out everywhere and hides it at once; " +
    "its data is deleted after the grace period, and signing in again before then cancels the deletion. " +
    "Repeating the request while one is pending changes nothing.",
  tags: ["me"],
  request: {
    body: { content: { "application/json": { schema: requestAccountDeletionBodySchema } } },
  },
  responses: {
    200: jsonResponse(accountDeletionResultSchema, "The account is deactivated and scheduled"),
    400: errorResponse("The confirmation is missing or malformed"),
    401: errorResponse("Not signed in"),
    403: errorResponse(
      "The sign-in is older than ten minutes (sign in again), or a cross-origin write was refused",
    ),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `DELETE /api/v1/me/deletion` — cancel a pending deletion. */
export const cancelAccountDeletionRoute = createRoute({
  method: "delete",
  path: "/api/v1/me/deletion",
  summary: "Cancel a pending account deletion",
  description:
    "Signing in cancels a pending deletion by itself; this is the explicit form. Safe to repeat.",
  tags: ["me"],
  responses: {
    200: jsonResponse(accountDeletionCancelResultSchema, "Whether a deletion was cancelled"),
    401: errorResponse("Not signed in"),
    403: errorResponse("Cross-origin write refused"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const accountDeletionRoutes = [
  requestAccountDeletionRoute,
  cancelAccountDeletionRoute,
] as const;
