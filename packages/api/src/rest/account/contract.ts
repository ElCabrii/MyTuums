import { createRoute, z } from "@hono/zod-openapi";
import { EMAIL_MAX_LENGTH, isPlaceholderEmail, normalizeEmail } from "@my-tuums/auth/rules";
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

/**
 * Changing the email address (docs/security.md, "Email address change"). Browser
 * only: the Worker refuses a bearer token on these paths, and the routes a native
 * login sent as a cookie. No answer says
 * whether another account has the new address.
 */
export const requestEmailChangeBodySchema = z.object({
  email: z
    .string()
    .overwrite(normalizeEmail)
    .max(EMAIL_MAX_LENGTH)
    .check(z.email())
    .refine((email) => !isPlaceholderEmail(email), "Enter an address that can receive mail."),
});

export const emailChangeRequestedSchema = z.object({
  /** Who got the link: the current address, which approves first, or the new one. */
  step: z.enum(["approve_current", "confirm_new"]),
  /** When that link stops working. */
  expiresAt: isoDateTime,
});

export const emailChangeTokenBodySchema = z.object({
  /** The `token` of the link in the mail. */
  token: z.string().min(1).max(128),
});

export const emailChangeApprovalCheckedSchema = z.object({
  /** The address the account would get. */
  email: z.string(),
});

export const emailChangeApprovedSchema = z.object({
  /** When the link sent to the new address stops working. */
  expiresAt: isoDateTime,
});

export const emailChangedSchema = z.object({
  /** The account's address from now on. */
  email: z.string(),
});

const EMAIL_CHANGE_REFUSED =
  "The account is banned or has not finished signing up, or a native app's login or a cross-origin write was refused";

/** `POST /api/v1/me/email-change` — mail the first link of an address change. */
export const requestEmailChangeRoute = createRoute({
  method: "post",
  path: "/api/v1/me/email-change",
  summary: "Ask to change the signed-in account's email address",
  description:
    "Browser session only, from a sign-in of the last ten minutes. A confirmed current address gets a link to " +
    "approve the change first; without one, the new address gets the link to confirm at once. Links work once, " +
    "for one hour, and a new request replaces the pending one. The answer never says whether the address is in use.",
  tags: ["me"],
  request: { body: { content: { "application/json": { schema: requestEmailChangeBodySchema } } } },
  responses: {
    200: jsonResponse(emailChangeRequestedSchema, "The link is on its way"),
    400: errorResponse("The address is malformed, or already the account's confirmed address"),
    401: errorResponse("Not signed in"),
    403: errorResponse(
      `The sign-in is older than ten minutes (sign in again). ${EMAIL_CHANGE_REFUSED}`,
    ),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `POST /api/v1/me/email-change/approval/check` — what the approval link would do. */
export const checkEmailChangeApprovalRoute = createRoute({
  method: "post",
  path: "/api/v1/me/email-change/approval/check",
  summary: "Read the new address an approval link stands for",
  description:
    "Browser session of the same account only. Shows the owner which address they are about to approve, which the " +
    "mail with the link leaves out. Changes nothing and does not use the link up.",
  tags: ["me"],
  request: { body: { content: { "application/json": { schema: emailChangeTokenBodySchema } } } },
  responses: {
    200: jsonResponse(emailChangeApprovalCheckedSchema, "The link works, for this address"),
    400: errorResponse("The link is unknown, expired, used, replaced or another account's"),
    401: errorResponse("Not signed in"),
    403: errorResponse(EMAIL_CHANGE_REFUSED),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `POST /api/v1/me/email-change/approval` — the current address agrees to the change. */
export const approveEmailChangeRoute = createRoute({
  method: "post",
  path: "/api/v1/me/email-change/approval",
  summary: "Approve an email address change from the current address",
  description:
    "Browser session of the same account only. Uses up the link sent to the current address and mails the link " +
    "to confirm to the new one.",
  tags: ["me"],
  request: { body: { content: { "application/json": { schema: emailChangeTokenBodySchema } } } },
  responses: {
    200: jsonResponse(emailChangeApprovedSchema, "Approved; the new address has to confirm"),
    400: errorResponse("The link is unknown, expired, used, replaced or another account's"),
    401: errorResponse("Not signed in"),
    403: errorResponse(EMAIL_CHANGE_REFUSED),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

/** `POST /api/v1/me/email-change/confirmation` — the new address confirms: it is the account's. */
export const confirmEmailChangeRoute = createRoute({
  method: "post",
  path: "/api/v1/me/email-change/confirmation",
  summary: "Confirm the new email address",
  description:
    "Browser session of the same account only. Uses up the link sent to the new address and changes the " +
    "account's address, which is confirmed from then on. A confirmed old address is told by mail.",
  tags: ["me"],
  request: { body: { content: { "application/json": { schema: emailChangeTokenBodySchema } } } },
  responses: {
    200: jsonResponse(emailChangedSchema, "The address is changed and confirmed"),
    400: errorResponse("The link is unknown, expired, used, replaced or another account's"),
    401: errorResponse("Not signed in"),
    403: errorResponse(EMAIL_CHANGE_REFUSED),
    409: errorResponse("Another account took the address in the meantime"),
    429: errorResponse("Rate limited"),
    503: errorResponse("Maintenance mode: writes are paused"),
  },
});

export const accountRoutes = [
  requestAccountDeletionRoute,
  requestEmailChangeRoute,
  checkEmailChangeApprovalRoute,
  approveEmailChangeRoute,
  confirmEmailChangeRoute,
] as const;
