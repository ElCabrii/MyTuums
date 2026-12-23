import { looksOpaque } from "./opaque.js";

export interface SafeErrorDetails {
  errorClass: string;
  /** A SQLSTATE, or the driver's errno when the connection failed. */
  dbCode?: string;
  appCode?: string;
  status?: number;
}

const CLASS_NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
/** SQLSTATEs such as 23505 and 57014, or errnos such as ECONNREFUSED; not Node's ERR_*. */
const DATABASE_CODE = /^(?:(?=.*\d)[0-9A-Z]{5}|E(?!RR_)[A-Z_]{3,20})$/;
const APP_CODE = /^[A-Z][A-Z_]{1,39}$/;
/** Wrappers nest: AppError, then DatabaseQueryError, then the driver's error. */
const MAX_CAUSES = 4;

function errorClass(error: Error): string {
  // node-postgres names every error "error", and AppError keeps "Error"; the class says more.
  const names = [error.name, error.constructor.name];
  return (
    names.find(
      (name) => CLASS_NAME.test(name) && name.toLowerCase() !== "error" && !looksOpaque(name),
    ) ?? "Error"
  );
}

function httpStatus(error: Error): number | undefined {
  // Better Auth keeps the number on `statusCode` and a word on `status`.
  const values = [
    "status" in error ? error.status : 0,
    "statusCode" in error ? error.statusCode : 0,
  ];
  return values
    .map(Number)
    .find((value) => Number.isInteger(value) && value >= 100 && value <= 599);
}

/** The class, codes and status of an error. Its message, stack, SQL and values never leave here. */
export function safeErrorDetails(cause: unknown): SafeErrorDetails {
  const details: SafeErrorDetails = { errorClass: "Error" };
  try {
    if (!(cause instanceof Error)) return details;
    details.errorClass = errorClass(cause);
    const status = httpStatus(cause);
    if (status !== undefined) details.status = status;

    let current: Error = cause;
    for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
      const code = "code" in current ? String(current.code) : "";
      if (depth === 0 && status !== undefined && APP_CODE.test(code)) {
        details.appCode = code;
      } else if (DATABASE_CODE.test(code)) {
        details.dbCode = code;
        break;
      }
      if (!(current.cause instanceof Error)) break;
      current = current.cause;
    }
  } catch {
    // A hostile getter or toString cannot break the caller's error handling.
  }
  return details;
}

/** A Workflow step's error text. `label` must be a constant, never a caller's value. */
export function formatSafeStepFailure(label: string, cause: unknown): string {
  const { errorClass: name, dbCode, appCode, status } = safeErrorDetails(cause);
  const code = dbCode ?? appCode ?? status;
  return `${label} (${name}${code === undefined ? "" : ` ${code}`})`;
}
