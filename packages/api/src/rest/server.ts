import { OpenAPIHono } from "@hono/zod-openapi";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { z } from "zod";
import type { ApiServices, Context } from "../context.js";
import {
  AppError,
  failureDetails,
  restErrorBody,
  type ApiFailureEvent,
  type ApiFailureObserver,
  type AppErrorCode,
} from "../errors.js";
import { registerAccountDeletionRoutes } from "./account/routes.js";
import { registerGameRoutes } from "./games/routes.js";
import { registerGamingRoutes } from "./gaming/routes.js";
import { registerMessageRoutes } from "./messages/routes.js";
import { registerModerationRoutes } from "./moderation/routes.js";
import { registerNativeRoutes } from "./native/routes.js";
import { registerNotificationRoutes } from "./notifications/routes.js";
import { registerPostRoutes } from "./posts/routes.js";
import { registerPushRoutes } from "./push/routes.js";
import { registerSearchRoutes } from "./search/routes.js";
import { registerUserRoutes } from "./users/routes.js";
import { registerVideoRoutes } from "./videos/routes.js";
import {
  clientVersionGate,
  csrfProtection,
  maintenanceWrites,
  requestContext,
  type RestBindings,
  type RestEnv,
} from "./middleware.js";
import type { ClientMinimums } from "./client-version.js";

/**
 * The server half of the REST surface (plan 004 step 5): the contract's
 * routes mounted with the shared middleware, each handler reusing the
 * existing games service functions and building its response from named
 * fields — the library checks what comes in, never what goes out, so the
 * tests validate every response against the route's schema.
 *
 * The Worker mounts this at `/api/v1` behind its Access check, request
 * scope and headers (apps/server/src/worker-request-handler.ts).
 */

/** The maintenance-mode details the 503 carries, parsed not asserted. */
const maintenanceDetails = z.object({
  reason: z.literal("writes-blocked"),
  retryAfterSeconds: z.number().int().positive(),
});

/** Hono's own refusal (usually from the framework) mapped onto our error codes. */
function clientErrorCode(status: number): AppErrorCode {
  switch (status) {
    case 401:
      return "UNAUTHORIZED";
    case 403:
      return "FORBIDDEN";
    case 404:
      return "NOT_FOUND";
    case 409:
      return "CONFLICT";
    case 413:
      return "PAYLOAD_TOO_LARGE";
    case 429:
      return "TOO_MANY_REQUESTS";
    default:
      // 400, 415 and anything else below 500 the framework calls a client error.
      return "BAD_REQUEST";
  }
}

/** Deliberate refusals that still mean something broke. 501 is a feature that is off. */
const REPORTED_STATUSES = new Set([500, 502, 503, 504]);

/** Tells the observer about one 5xx, content-free. */
function observeFailure(c: HonoContext<RestEnv>, error: Error, status: number): void {
  try {
    // A refusal that wraps a failure is reported as that failure.
    const cause = error instanceof AppError ? (error.cause ?? error) : error;
    const details = failureDetails(cause);
    const event: ApiFailureEvent = {
      event: "api_failed",
      requestId: c.get("requestId") || "unknown",
      // The matched route template, never the caller's path or params.
      procedure: `${c.req.method} ${routePath(c)}`,
      error: details.error,
      status,
    };
    if (details.code) event.code = details.code;
    c.env.observe(event, cause);
  } catch {
    /* Logging cannot replace the response. */
  }
}

/** The REST app's one error handler; exported so tests can prove its branches. */
export function restOnError(error: Error, c: HonoContext<RestEnv>) {
  if (error instanceof AppError) {
    const headers: Record<string, string> = {};
    const maintenance = maintenanceDetails.safeParse(error.data);
    if (error.code === "SERVICE_UNAVAILABLE" && maintenance.success) {
      headers["retry-after"] = String(maintenance.data.retryAfterSeconds);
    } else if (REPORTED_STATUSES.has(error.status)) {
      observeFailure(c, error, error.status);
    }
    // SAFETY: AppError's status uses the fixed code-to-status mapping, so it
    // is always a status Hono's c.json accepts.
    return c.json(restErrorBody(error), error.status as never, headers);
  }
  // The framework refuses some requests with a client-status HTTPException;
  // answer in our error format and do not log it as an API failure.
  if (error instanceof HTTPException && error.status < 500) {
    return c.json(
      restErrorBody(
        new AppError(clientErrorCode(error.status), {
          message: error.message || "Invalid request.",
        }),
      ),
      error.status,
    );
  }
  // Unexpected: 500 with no details.
  observeFailure(c, error, 500);
  return c.json(
    { error: { code: "INTERNAL_SERVER_ERROR" as const, message: "Internal server error." } },
    500,
  );
}

/**
 * Hono 5 wraps a thrown non-Error in an Error for `onError`, so this boundary
 * answers only when `onError` itself throws, and answers it the same way.
 */
const failureBoundary: MiddlewareHandler<RestEnv> = async (c, next) => {
  try {
    await next();
  } catch (error) {
    // SAFETY: restOnError reads only the class name, so a non-Error is safe here.
    return restOnError(error as Error, c);
  }
};

export function createRestApp() {
  const app = new OpenAPIHono<RestEnv>({
    defaultHook: (result) => {
      if (!result.success) {
        throw new AppError("BAD_REQUEST", {
          message: "Invalid request input.",
          data: { issues: result.error.issues },
        });
      }
    },
  });

  app.onError(restOnError);
  app.use("*", failureBoundary);

  app.use("*", clientVersionGate(), requestContext(), maintenanceWrites(), csrfProtection());

  registerGameRoutes(app);
  registerSearchRoutes(app);
  registerNotificationRoutes(app);
  registerPushRoutes(app);
  registerUserRoutes(app);
  registerPostRoutes(app);
  registerVideoRoutes(app);
  registerMessageRoutes(app);
  registerModerationRoutes(app);
  registerNativeRoutes(app);
  registerAccountDeletionRoutes(app);
  registerGamingRoutes(app);

  // Unknown /api/v1 paths answer in the same error format, not the SPA's 404.
  app.all("*", (c) =>
    c.json(restErrorBody(new AppError("NOT_FOUND", { message: "Not found." })), 404),
  );

  return app;
}

/**
 * Binds the REST app: one shared session lookup
 * per request, the isolate's services, and the content-free failure observer.
 */
export function createWorkerRest(
  getSession: (headers: Headers) => Promise<Context["session"]>,
  createNativeSession: RestBindings["createNativeSession"],
  services: ApiServices,
  observe: ApiFailureObserver,
  clientMinimums?: ClientMinimums,
) {
  const app = createRestApp();
  return (request: Request, requestId: string): Promise<Response> =>
    Promise.resolve(
      app.fetch(request, {
        services,
        getSession,
        createNativeSession,
        observe,
        requestId,
        clientMinimums,
      }),
    );
}
