import { ORPCError } from "@orpc/server";
import { z } from "zod";
import { APP_ERROR_CODES, type AppErrorCode } from "./rest/codes.js";

/**
 * The one application error (plan 004 step 3). Every deliberate refusal in
 * `packages/api/src` throws `AppError`, and the code is constrained to the
 * fixed list in `./rest/codes.js` — a new code is a reviewed change to that
 * list, not a string someone typed.
 *
 * `AppError` extends `ORPCError` on purpose: the oRPC layer therefore needs
 * no mapping step, because an `AppError` built from the same code and options
 * IS the wire error oRPC served before the class existed — same `toJSON()`,
 * same status, same `data`. The integration suite runs unchanged to prove it.
 * The REST layer catches it and answers the one error format:
 * `{ "error": { "code", "message", "details" } }`, with `details` carrying
 * what oRPC calls `data`.
 */
/** Mirrors oRPC's own options type (its `data` is required unless TData allows undefined). */
type ORPCErrorOptions<TData> = ErrorOptions & {
  defined?: boolean;
  status?: number;
  message?: string;
} & (undefined extends TData ? { data?: TData } : { data: TData });

export class AppError<TCode extends AppErrorCode = AppErrorCode, TData = unknown> extends ORPCError<
  TCode,
  TData
> {
  constructor(code: TCode, options?: ORPCErrorOptions<TData>) {
    // SAFETY: oRPC's rest parameter is a conditional tuple that TS resolves
    // differently per toolchain; the options object is structurally exactly it.
    super(code, options as never);
  }

  /** The REST error body's `details` field — oRPC's `data`. */
  get details(): TData {
    return this.data;
  }
}

/** The REST wire body of one `AppError`. `details` is omitted when absent. */
export function restErrorBody(error: { code: string; message: string; data?: unknown }) {
  const details = error.data;
  return {
    error:
      details === undefined
        ? { code: error.code, message: error.message }
        : { code: error.code, message: error.message, details },
  };
}

/** The content-free record of one unexpected failure, logged like api.ts logs them. */
export interface ApiFailureEvent {
  event: "api_failed";
  requestId: string;
  /** The matched procedure, such as "post.create" — never the caller's URL. */
  procedure: string;
  /** The error's class name, or "Error" when it is not a usable identifier. */
  error: string;
  /** A database code, only when it looks like one. */
  code?: string;
}

const errorName = z.string().regex(/^[A-Za-z0-9_]{1,60}$/);
const databaseCode = z.object({ code: z.string().regex(/^[A-Z0-9_]{1,40}$/) });
const causedByDatabaseCode = z.object({ cause: databaseCode });

/** Everything else the error might carry — message, SQL, parameters — stays out. */
export function failureDetails(cause: unknown) {
  const name = cause instanceof Error ? cause.constructor.name : "Error";
  return {
    error: errorName.safeParse(name).success ? name : "Error",
    // oRPC's own errors (AppError included) have the same shape, so only a
    // non-oRPC cause can hold a database code.
    code:
      (cause instanceof ORPCError ? undefined : databaseCode.safeParse(cause).data?.code) ??
      causedByDatabaseCode.safeParse(cause).data?.cause.code,
  };
}

export { APP_ERROR_CODES, type AppErrorCode };
