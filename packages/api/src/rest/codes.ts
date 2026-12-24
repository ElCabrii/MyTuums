/**
 * The one fixed list of API error codes (plan 004 step 3). `AppError`
 * (./errors.ts) refuses any code outside it, and the REST contract's error
 * schema is generated from it, so a client can switch on `code` without ever
 * parsing `message`.
 *
 * Dependency-free on purpose: the web app bundles this file. ./schema.ts
 * imports it too, and reaches the web app as types only.
 */
export const APP_ERROR_CODES = [
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "TOO_MANY_REQUESTS",
  "PAYLOAD_TOO_LARGE",
  "NOT_IMPLEMENTED",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_SERVER_ERROR",
] as const;

export type AppErrorCode = (typeof APP_ERROR_CODES)[number];
