import { z } from "zod";
import { APP_ERROR_CODES, type AppErrorCode } from "./rest/codes.js";

/**
 * The one application error (plan 004 step 3). Every deliberate refusal in
 * `packages/api/src` throws `AppError`, and the code is constrained to the
 * fixed list in `./rest/codes.js` — a new code is a reviewed change to that
 * list, not a string someone typed.
 *
 * The REST layer catches it and answers `{ error: { code, message, details } }`.
 */
type AppErrorOptions<TData> = ErrorOptions & {
  status?: number;
  message?: string;
} & (undefined extends TData ? { data?: TData } : { data: TData });

const defaults = {
  BAD_REQUEST: { status: 400, message: "Bad Request" },
  UNAUTHORIZED: { status: 401, message: "Unauthorized" },
  FORBIDDEN: { status: 403, message: "Forbidden" },
  NOT_FOUND: { status: 404, message: "Not Found" },
  CONFLICT: { status: 409, message: "Conflict" },
  PRECONDITION_FAILED: { status: 412, message: "Precondition Failed" },
  TOO_MANY_REQUESTS: { status: 429, message: "Too Many Requests" },
  PAYLOAD_TOO_LARGE: { status: 413, message: "Payload Too Large" },
  NOT_IMPLEMENTED: { status: 501, message: "Not Implemented" },
  SERVICE_UNAVAILABLE: { status: 503, message: "Service Unavailable" },
  INTERNAL_SERVER_ERROR: { status: 500, message: "Internal Server Error" },
} satisfies Record<AppErrorCode, { status: number; message: string }>;

export class AppError<TCode extends AppErrorCode = AppErrorCode, TData = unknown> extends Error {
  readonly code: TCode;
  readonly status: number;
  readonly data: TData;

  constructor(code: TCode, options?: AppErrorOptions<TData>) {
    super(options?.message || defaults[code].message, options);
    this.code = code;
    this.status = options?.status ?? defaults[code].status;
    // SAFETY: absent data matches the original error's optional-data behavior.
    this.data = options?.data as TData;
  }

  /** The REST error body's `details` field. */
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

/** The content-free record of one REST failure answered with a 5xx. */
export interface ApiFailureEvent {
  event: "api_failed";
  requestId: string;
  /** The matched route, such as "POST /api/v1/posts" — never the caller's URL. */
  procedure: string;
  /** The error's class name, or "Error" when it is not a usable identifier. */
  error: string;
  /** A database code, only when it looks like one. */
  code?: string;
  /** The HTTP status answered. */
  status?: number;
}

/**
 * Receives each failure. `cause` is the raw error: it may hold SQL and personal
 * data, so an observer may log only its class and codes.
 */
export type ApiFailureObserver = (event: ApiFailureEvent, cause?: unknown) => void;

const errorName = z.string().regex(/^[A-Za-z0-9_]{1,60}$/);
const databaseCode = z.object({ code: z.string().regex(/^[A-Z0-9_]{1,40}$/) });
const causedByDatabaseCode = z.object({ cause: databaseCode });

/** Everything else the error might carry — message, SQL, parameters — stays out. */
export function failureDetails(cause: unknown) {
  const name = cause instanceof Error ? cause.constructor.name : "Error";
  return {
    error: errorName.safeParse(name).success ? name : "Error",
    // Application errors have a code too, but it is not a database code.
    code:
      (cause instanceof AppError ? undefined : databaseCode.safeParse(cause).data?.code) ??
      causedByDatabaseCode.safeParse(cause).data?.cause.code,
  };
}

export { APP_ERROR_CODES, type AppErrorCode };
