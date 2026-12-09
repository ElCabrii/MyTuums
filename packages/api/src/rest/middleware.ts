import { getClientIp } from "@my-tuums/auth/client-ip";
import {
  hasCompletedOnboarding,
  hasCurrentLegalConsent,
  LEGAL_CONSENT_REQUIRED_MESSAGE,
  NULL_CHARACTER_MESSAGE,
  ONBOARDING_REQUIRED_MESSAGE,
} from "@my-tuums/auth/rules";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import type { ApiServices, Context, SessionUser } from "../context.js";
import { AppError } from "../errors.js";
import { MAINTENANCE_MESSAGE, MAINTENANCE_RETRY_AFTER_SECONDS } from "../maintenance.js";
import { containsNul } from "../procedures.js";
import type { RateLimitPolicy } from "../rate-limit.js";
import { roleAtLeast, type UserRole } from "../roles.js";

/**
 * The shared REST rules as Hono middleware (plan 004 step 2). Each one calls
 * the same predicate the oRPC procedures use — nothing here reimplements a
 * rule — and refuses with `AppError`, which the REST app answers in the one
 * error format. Applied per route in ./server.ts with the same policies and
 * order the retired oRPC game procedures carried.
 */

/** What the app factory passes per request; see ./server.ts. */
export interface RestBindings {
  services: ApiServices;
  /** The one session lookup the Worker already shares per request. */
  getSession: (headers: Headers) => Promise<Context["session"]>;
  observe: (event: import("../errors.js").ApiFailureEvent) => void;
  requestId: string;
}

export interface RestVariables {
  requestId: string;
  services: ApiServices;
  session: Context["session"];
  user?: SessionUser;
}

export type RestEnv = { Bindings: RestBindings; Variables: RestVariables };

const SESSION_COOKIE = /^(?:__Secure-)?better-auth\.session_token=/;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Resolves the request's one session (shared lookup) into the Hono context. */
export function requestContext(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    c.set("requestId", c.env.requestId);
    c.set("services", c.env.services);
    let session: Context["session"];
    try {
      session = await c.env.getSession(c.req.raw.headers);
    } catch {
      // A session store that cannot answer fails closed, like /media does.
      throw new AppError("SERVICE_UNAVAILABLE", { message: "Service unavailable." });
    }
    c.set("session", session);
    await next();
  };
}

/**
 * Maintenance mode: writes answer 503 with the same message the oRPC
 * maintenance reply carries; reads fall through.
 */
export function maintenanceWrites(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && c.get("services").writesBlocked) {
      throw new AppError("SERVICE_UNAVAILABLE", {
        message: MAINTENANCE_MESSAGE,
        data: { reason: "writes-blocked", retryAfterSeconds: MAINTENANCE_RETRY_AFTER_SECONDS },
      });
    }
    await next();
  };
}

/**
 * CSRF: a cookie-authenticated write must come from our own origin — the same
 * rule the oRPC handler enforces (its CORS allowlist plus the custom-header
 * token a cross-origin form cannot send). Browsers attach `Origin` to every
 * cross-site unsafe request, JSON and multipart alike; a non-browser client
 * sends none and is not a CSRF risk.
 */
export function csrfProtection(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (SAFE_METHODS.has(c.req.method)) return next();
    const cookieAuthenticated =
      c.req
        .header("cookie")
        ?.split(";")
        .some((part) => SESSION_COOKIE.test(part.trim())) ?? false;
    if (!cookieAuthenticated) return next();
    const origin = c.req.header("origin");
    if (origin !== undefined && origin !== c.get("services").webOrigin) {
      throw new AppError("FORBIDDEN", { message: "Cross-origin writes are not allowed." });
    }
    // Browsers send this even when `Origin` is withheld; a non-browser client
    // sends neither, so it keeps working.
    const fetchSite = c.req.header("sec-fetch-site")?.toLowerCase();
    if (fetchSite === "cross-site" || fetchSite === "same-site") {
      throw new AppError("FORBIDDEN", { message: "Cross-origin writes are not allowed." });
    }
    return next();
  };
}

/** The session requirement: `protectedProcedure`'s first gate. */
export function requireSignedIn(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("session")?.user;
    if (!user) throw new AppError("UNAUTHORIZED");
    c.set("user", user);
    return next();
  };
}

/** A ban currently in force (the same rule `bannedOf` applies in SQL). */
export function refuseBanned(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    if (
      user.banned &&
      (user.banExpires == null || new Date(user.banExpires).getTime() > Date.now())
    ) {
      throw new AppError("FORBIDDEN", { message: "Your account is banned." });
    }
    return next();
  };
}

/** The legal-consent gate, same reader as `protectedProcedure`. */
export function requireLegalConsent(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    if (!hasCurrentLegalConsent(user)) {
      throw new AppError("FORBIDDEN", { message: LEGAL_CONSENT_REQUIRED_MESSAGE });
    }
    return next();
  };
}

/** The onboarding gate, same reader as `protectedProcedure`. */
export function requireOnboarding(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    if (!hasCompletedOnboarding(user)) {
      throw new AppError("FORBIDDEN", { message: ONBOARDING_REQUIRED_MESSAGE });
    }
    return next();
  };
}

/** The role gate, same ordering as `requireRole` in procedures.ts. */
export function requireRole(minRole: UserRole): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (!roleAtLeast(c.get("user")?.role ?? "user", minRole)) {
      throw new AppError("FORBIDDEN");
    }
    return next();
  };
}

/**
 * `publicReadProcedure`'s gates: a signed-in caller gets the full protected
 * treatment, a signed-out caller passes through with no user.
 */
export function publicReadGates(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("session")?.user;
    c.set("user", user);
    if (user) {
      if (!hasCurrentLegalConsent(user)) {
        throw new AppError("FORBIDDEN", { message: LEGAL_CONSENT_REQUIRED_MESSAGE });
      }
      if (!hasCompletedOnboarding(user)) {
        throw new AppError("FORBIDDEN", { message: ONBOARDING_REQUIRED_MESSAGE });
      }
    }
    return next();
  };
}

const TOO_FAST = "You're doing that too fast. Try again in a moment.";

/** `rateLimit`: per signed-in caller, keyed `user:<id>` exactly as oRPC. */
export function rateLimit(policy: RateLimitPolicy): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) throw new AppError("UNAUTHORIZED");
    const result = await c
      .get("services")
      .rateLimiter.consume(`${policy.name}:user:${user.id}`, policy);
    if (!result.allowed) {
      throw new AppError("TOO_MANY_REQUESTS", {
        message: TOO_FAST,
        data: { retryAfterSeconds: result.retryAfterSeconds },
      });
    }
    return next();
  };
}

/** `publicRateLimit`: the user's key when signed in, the validated client IP otherwise. */
export function publicRateLimit(policy: RateLimitPolicy): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const session = c.get("session");
    const address = getClientIp(c.req.raw.headers);
    const key = session?.user ? `user:${session.user.id}` : `ip:${address ?? "unknown"}`;
    const result = await c.get("services").rateLimiter.consume(`${policy.name}:${key}`, policy);
    if (!result.allowed) {
      throw new AppError("TOO_MANY_REQUESTS", {
        message: TOO_FAST,
        data: { retryAfterSeconds: result.retryAfterSeconds },
      });
    }
    return next();
  };
}

/** The central NUL refusal: every string the request carries, decoded. */
export function noNulInput(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    // Route middleware runs before the validator stores its results, so this
    // reads the raw decoded query, path params and JSON body — a NUL survives
    // trimming, so this sees every string the validated input would hold.
    // `queries()` keeps every value per key; `query()` would see only the first.
    const input = { ...c.req.queries(), ...c.req.param() };
    if (
      !SAFE_METHODS.has(c.req.method) &&
      /^application\/(?:[a-z0-9.+-]+\+)?json(?:;|$)/i.test(c.req.header("content-type") ?? "")
    ) {
      try {
        const body = z.record(z.string(), z.unknown()).safeParse(await c.req.json());
        if (body.success) Object.assign(input, body.data);
      } catch {
        // Not JSON — the route's validator refuses it with 400 anyway.
      }
    }
    if (containsNul(input)) {
      throw new AppError("BAD_REQUEST", { message: NULL_CHARACTER_MESSAGE });
    }
    return next();
  };
}
