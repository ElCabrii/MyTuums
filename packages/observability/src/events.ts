import { safeErrorDetails } from "./errors.js";
import { isSafeRelease, isSafeRequestId, looksOpaque } from "./opaque.js";
import { sanitizeRoutePath } from "./route.js";

export type ObservabilityService = "server" | "jobs" | "link-fetcher" | "branding" | "web";

type SafePrimitive = string | number | boolean | undefined;

interface EventFields {
  event: string;
  level: "info" | "warn" | "error";
  service: ObservabilityService;
  component?: string;
  requestId?: string;
  route?: string;
  method?: string;
  status?: number;
  durationMs?: number;
  errorClass?: string;
  dbCode?: string;
  appCode?: string;
  operation?: string;
}

interface ExtraFields {
  [key: string]: SafePrimitive;
}

/** One queryable log line. */
export type ObservabilityEvent = EventFields & ExtraFields;

/** An event before its level and its error's details are filled in. */
export type BackendFailure = Omit<EventFields, "level" | "errorClass" | "dbCode" | "appCode"> &
  ExtraFields;

/** `console`, or a stand-in. A plain Node process needs one that writes `JSON.stringify(event)`. */
export interface EventSink {
  log(event: ExtraFields): void;
  warn(event: ExtraFields): void;
  error(event: ExtraFields): void;
}

const REDACTED = "[redacted]";

function safeText(key: string, value: string): string {
  if (key === "route") return sanitizeRoutePath(value);
  if (key === "requestId") return isSafeRequestId(value) ? value : REDACTED;
  if (key === "release") return isSafeRelease(value) ? value : REDACTED;
  // No space, "/", "@" or quote: free text, SQL, URLs, storage keys and emails all fail.
  return /^[A-Za-z0-9_.:+-]{1,100}$/.test(value) && !looksOpaque(value) ? value : REDACTED;
}

function safeValue(key: string, value: SafePrimitive): SafePrimitive {
  const text = String(value);
  if (value === text) return safeText(key, text);
  // An object can only get here past the types; its content is never logged.
  return value === Number(value) || value === Boolean(value) ? value : REDACTED;
}

/**
 * Writes one event as an object, which Workers Logs indexes field by field.
 * "error" goes to `console.error`, which Workers Issues groups. A failing sink
 * never reaches the caller.
 */
export function emitStructuredEvent(event: ObservabilityEvent, sink: EventSink = console): void {
  try {
    const safe: ExtraFields = {};
    for (const [key, value] of Object.entries(event)) {
      if (value !== undefined) safe[key] = safeValue(key, value);
    }
    if (event.level === "error") sink.error(safe);
    else if (event.level === "warn") sink.warn(safe);
    else sink.log(safe);
  } catch {
    // Logging cannot replace the outcome it describes.
  }
}

/** Emits an error event carrying only the safe details of `cause`. */
export function reportBackendFailure(
  base: BackendFailure,
  cause?: unknown,
  sink?: EventSink,
): void {
  const event: ObservabilityEvent = { ...base, level: "error" };
  if (cause !== undefined) {
    const { status, ...details } = safeErrorDetails(cause);
    Object.assign(event, details);
    event.status ??= status;
  }
  emitStructuredEvent(event, sink);
}
