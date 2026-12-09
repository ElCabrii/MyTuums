/**
 * The one fixed list of API error codes (plan 004 step 3). `AppError`
 * (./errors.ts) refuses any code outside it, and the REST contract's error
 * schema is generated from it, so a client can switch on `code` without ever
 * parsing `message`.
 *
 * Dependency-free on purpose: the REST contract (./contract.ts) imports it
 * and the web app imports the contract, so this file must stay importable
 * from the browser bundle.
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
