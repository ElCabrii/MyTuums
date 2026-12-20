import { createRoute, z } from "@hono/zod-openapi";
import { errorResponse, isoDateTime, jsonResponse } from "../schema.js";

/**
 * Self-service account deletion with a 30-day grace period (docs/product.md,
 * "Account deletion"). The route works with the browser cookie or a native
 * app's bearer token and needs neither consent nor onboarding: an account that
 * never finished signing up can still be deleted. There is no cancel route:
 * signing in is the cancellation.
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
      "The sign-in is older than ten minutes (sign in again), the account holds a moderator, staff or admin role (hand it back first), or a cross-origin write was refused",
    ),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const accountDeletionRoutes = [requestAccountDeletionRoute] as const;
