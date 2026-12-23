import {
  safeErrorDetails,
  sanitizeRoutePath,
  type ClientErrorArea,
  type ClientErrorLevel,
  type ClientErrorPayload,
} from "@my-tuums/observability";
import { CancelledError } from "@tanstack/react-query";
import { isNotFound } from "@tanstack/react-router";
import type { RootOptions } from "react-dom/client";
import { RestApiError, RestUnreachableError } from "@/api/rest-errors";

/**
 * The browser's error beacon: a same-origin `POST /monitoring`, no SDK.
 *
 * Only fixed names, numbers and an error's class leave the page. `action`,
 * `stage` and `detailCode` must be constants: never pass a message, an ID, a
 * URL, a file name or anything a person typed.
 */
interface ClientErrorReport {
  /** "error" unless given; "warn" for a chunk that would not load. */
  level?: ClientErrorLevel | undefined;
  area: ClientErrorArea;
  action: string;
  /** Read for its class, status and REST origin; its message and stack stay here. */
  error?: unknown;
  route?: string | undefined;
  status?: number | undefined;
  code?: string | undefined;
  requestId?: string | undefined;
  stage?: string | undefined;
  attempt?: number | undefined;
  detailCode?: string | undefined;
}

const MAX_REPORTS_PER_PAGE = 20;
const DUPLICATE_WINDOW_MS = 30_000;

let sentReports = 0;
let lastSentAt = new Map<string, number>();
/** One failure can reach several observers: a catch, the query cache, React and `window`. */
let seenErrors = new WeakSet<Error>();
let testAdapter: ((payload: ClientErrorPayload) => void) | null = null;

/** How browsers word a `fetch` that got no answer; a failed `import()` reads differently. */
const NETWORK_FAILURE =
  /^(?:Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.)(?: \(.*\))?$/;

/** Chrome, Firefox and Safari's wording for a failed `import()`, then Vite's for its stylesheet. */
const CHUNK_FAILURE =
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

/** A lazy chunk did not arrive: usually an old tab after a deploy, and a reload fixes it. */
export function isChunkLoadFailure(cause: unknown): boolean {
  return cause instanceof Error && CHUNK_FAILURE.test(cause.message);
}

/** Answers and interruptions the app handles: nothing for anyone to fix. */
function isExpectedFailure(cause: unknown): boolean {
  if (cause instanceof DOMException && cause.name === "AbortError") return true;
  if (!(cause instanceof Error)) return isNotFound(cause);
  if (cause instanceof CancelledError || cause instanceof RestUnreachableError) return true;
  // ImageError is the client refusing a file someone picked.
  if (cause.name === "ImageError") return true;
  if (cause instanceof TypeError && NETWORK_FAILURE.test(cause.message)) return true;
  const { status } = safeErrorDetails(cause);
  if (status !== undefined && status >= 400 && status < 500) return true;
  // Planned maintenance: `RestApiError` carries these details, and so does `signOutAtom`'s error.
  return (
    status === 503 &&
    "details" in cause &&
    cause.details instanceof Object &&
    "reason" in cause.details &&
    cause.details.reason === "writes-blocked"
  );
}

function buildPayload({ error, ...input }: ClientErrorReport): ClientErrorPayload {
  const details = error === undefined ? undefined : safeErrorDetails(error);
  const rest = error instanceof RestApiError ? error : undefined;
  const route = input.route ?? rest?.route;
  return {
    level: input.level ?? (isChunkLoadFailure(error) ? "warn" : "error"),
    area: input.area,
    action: input.action,
    route: route === undefined ? undefined : sanitizeRoutePath(route),
    errorClass: details?.errorClass,
    status: input.status ?? details?.status,
    code: input.code ?? rest?.code,
    requestId: input.requestId ?? rest?.requestId,
    release: import.meta.env.VITE_APP_RELEASE || undefined,
    stage: input.stage,
    attempt: input.attempt,
    detailCode: input.detailCode,
  };
}

/** False for a repeat within the window, or once this page has sent its share. */
function admit(payload: ClientErrorPayload): boolean {
  const { area, action, errorClass, route, status, code } = payload;
  const key = JSON.stringify([area, action, errorClass, route, status, code]);
  const now = Date.now();
  const last = lastSentAt.get(key);
  if (last !== undefined && now - last < DUPLICATE_WINDOW_MS) return false;
  if (sentReports >= MAX_REPORTS_PER_PAGE) return false;
  sentReports += 1;
  lastSentAt.set(key, now);
  return true;
}

function post(payload: ClientErrorPayload): void {
  const body = JSON.stringify(payload);
  try {
    if (navigator.sendBeacon("/monitoring", new Blob([body], { type: "application/json" }))) return;
  } catch {
    // Blocked or missing; `fetch` below is the fallback.
  }
  void fetch("/monitoring", {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body,
  }).catch(() => undefined);
}

/** Reports one unexpected failure. Never throws, and drops what `isExpectedFailure` lists. */
export function reportClientError(report: ClientErrorReport): void {
  if (import.meta.env.MODE === "test" && !testAdapter) return;
  if (import.meta.env.VITE_MONITORING_ENABLED === "false") return;
  try {
    const { error } = report;
    // Offline, nothing can be delivered and failures are expected.
    if (navigator.onLine === false || isExpectedFailure(error)) return;
    if (error instanceof Error) {
      if (seenErrors.has(error)) return;
      seenErrors.add(error);
    }
    const payload = buildPayload(report);
    if (!admit(payload)) return;
    if (testAdapter) testAdapter(payload);
    else if (import.meta.env.DEV && import.meta.env.VITE_MONITORING_ENABLED !== "true") {
      console[payload.level]("[monitoring]", payload, error);
    } else post(payload);
  } catch {
    // Telemetry must not break the error handling it is called from.
  }
}

/** `createRoot`'s error callbacks: a report, then what React does by default. */
export function createReactErrorHooks(): Required<
  Pick<RootOptions, "onCaughtError" | "onUncaughtError" | "onRecoverableError">
> {
  const report = (action: string, cause: unknown, level?: ClientErrorLevel) =>
    reportClientError({
      level,
      area: "react",
      action,
      error: cause,
      route: window.location.pathname,
    });
  return {
    // The router's own boundaries land here too, so route errors need no second hook.
    onCaughtError(error, { errorBoundary }) {
      if (!errorBoundary || !("reportsOwnErrors" in errorBoundary)) report("caught_error", error);
      console.error(error);
    },
    onUncaughtError(error) {
      report("uncaught_error", error);
      window.reportError(error);
    },
    onRecoverableError(error) {
      report("recoverable_error", error, "warn");
      window.reportError(error);
    },
  };
}

/** The safety net for whatever no catch, query or boundary saw. Returns its own removal. */
export function installGlobalErrorListeners(): () => void {
  const report = (action: string, cause: unknown) =>
    reportClientError({ area: "ui", action, error: cause, route: window.location.pathname });
  const onError = (event: ErrorEvent) => {
    // A cross-origin "Script error." carries no error object, so nothing usable.
    if (!event.error || event.message.startsWith("ResizeObserver loop")) return;
    report("window_error", event.error);
  };
  const onRejection = (event: PromiseRejectionEvent) =>
    report("unhandled_rejection", event.reason ?? null);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}

/** Test-only seam: under Vitest nothing is reported until a test installs an adapter. */
export function setMonitoringAdapterForTesting(
  adapter: ((payload: ClientErrorPayload) => void) | null,
): void {
  testAdapter = adapter;
}

/** Test-only: forgets the page's report count, recent reports and seen errors. */
export function resetMonitoringStateForTesting(): void {
  sentReports = 0;
  lastSentAt = new Map();
  seenErrors = new WeakSet();
}
