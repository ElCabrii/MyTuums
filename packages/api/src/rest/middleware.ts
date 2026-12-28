import type { createNativeSession } from "@my-tuums/auth";
import { getClientIp } from "@my-tuums/auth/client-ip";
import {
  hasCompletedOnboarding,
  hasCurrentLegalConsent,
  LEGAL_CONSENT_REQUIRED_MESSAGE,
  NULL_CHARACTER_MESSAGE,
  ONBOARDING_REQUIRED_MESSAGE,
} from "@my-tuums/auth/rules";
import type { Context as HonoContext, MiddlewareHandler } from "hono";
import { z } from "zod";
import type { ApiServices, Context, SessionUser } from "../context.js";
import { AppError, type ApiFailureObserver } from "../errors.js";
import { MAINTENANCE_MESSAGE, MAINTENANCE_RETRY_AFTER_SECONDS } from "../maintenance.js";
import { containsNul } from "../input-guards.js";
import { rateLimitCapability, type RateLimitPolicy } from "../rate-limit.js";
import { roleAtLeast, type UserRole } from "../roles.js";
import { CROSS_SITE_WRITE_MESSAGE, isCrossSiteWrite } from "./csrf.js";
import { clientVersionResponse, type ClientMinimums } from "./client-version.js";

/**
 * The shared REST rules as Hono middleware. Each uses the shared predicates
 * and refuses with `AppError`, which the REST app answers in one error format.
 * They are applied per route in each area's `routes.ts`.
 */

/** What the app factory passes per request; see ./server.ts. */
export interface RestBindings {
  services: ApiServices;
  /** The one session lookup the Worker already shares per request. */
  getSession: (headers: Headers) => Promise<Context["session"]>;
  /** Mints a native app's login; the Worker binds it to its one auth instance. */
  createNativeSession: (
    input: Parameters<typeof createNativeSession>[1],
  ) => ReturnType<typeof createNativeSession>;
  observe: ApiFailureObserver;
  requestId: string;
  clientMinimums?: ClientMinimums;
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

export function clientVersionGate(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const response = clientVersionResponse(
      c.req.raw.headers.get("x-mytuums-client"),
      c.env.clientMinimums ?? {},
    );
    if (response) return response;
    return next();
  };
}

/** Resolves the request's one session (shared lookup) into the Hono context. */
export function requestContext(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    c.set("requestId", c.env.requestId);
    c.set("services", c.env.services);
    let session: Context["session"];
    try {
      session = await c.env.getSession(c.req.raw.headers);
    } catch (cause) {
      // A session store that cannot answer fails closed, like /media does.
      throw new AppError("SERVICE_UNAVAILABLE", { message: "Service unavailable.", cause });
    }
    c.set("session", session);
    await next();
  };
}

/**
 * Maintenance mode: writes answer 503; reads fall through.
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
 * CSRF: a cookie-authenticated write must come from our own origin.
 * Browsers attach `Origin` to every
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
    if (isCrossSiteWrite(c.req.raw.headers, c.get("services").webOrigin)) {
      throw new AppError("FORBIDDEN", { message: CROSS_SITE_WRITE_MESSAGE });
    }
    return next();
  };
}

/** The session requirement: the first gate of every signed-in route. */
export function requireSignedIn(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = c.get("session")?.user;
    if (!user) throw new AppError("UNAUTHORIZED");
    c.set("user", user);
    return next();
  };
}

/**
 * For the browser-only routes (`COOKIE_ONLY_REST_PATHS` in the Worker). The Worker
 * already refuses an app's login there, as a bearer token and as the cookie; this
 * holds without it.
 */
export function refuseNativeLogin(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (c.get("session")?.session.clientPlatform) throw new AppError("FORBIDDEN");
    return next();
  };
}

/** The signed-in caller. Only behind `requireSignedIn`, or a gate that sets the user. */
export function member(c: HonoContext<RestEnv>): SessionUser {
  const user = c.get("user");
  if (!user) throw new AppError("UNAUTHORIZED");
  return user;
}

/** A ban currently in force (the same rule `bannedOf` applies in SQL). */
export function refuseBanned(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const user = member(c);
    if (
      user.banned &&
      (user.banExpires == null || new Date(user.banExpires).getTime() > Date.now())
    ) {
      throw new AppError("FORBIDDEN", { message: "Your account is banned." });
    }
    return next();
  };
}

/** The legal-consent gate. */
export function requireLegalConsent(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (!hasCurrentLegalConsent(member(c))) {
      throw new AppError("FORBIDDEN", { message: LEGAL_CONSENT_REQUIRED_MESSAGE });
    }
    return next();
  };
}

/** The onboarding gate. */
export function requireOnboarding(): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (!hasCompletedOnboarding(member(c))) {
      throw new AppError("FORBIDDEN", { message: ONBOARDING_REQUIRED_MESSAGE });
    }
    return next();
  };
}

/** The role gate. */
export function requireRole(minRole: UserRole): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    if (!roleAtLeast(c.get("user")?.role ?? "user", minRole)) {
      throw new AppError("FORBIDDEN");
    }
    return next();
  };
}

/**
 * A public read's gates: a signed-in caller gets the full protected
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

/** Per signed-in caller, keyed `user:<id>`. */
export function rateLimit(policy: RateLimitPolicy): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    await rateLimitCapability(c.get("services"), policy, `user:${member(c).id}`);
    return next();
  };
}

/** The user's key when signed in, the validated client IP otherwise. */
export function publicRateLimit(policy: RateLimitPolicy): MiddlewareHandler<RestEnv> {
  return async (c, next) => {
    const session = c.get("session");
    const address = getClientIp(c.req.raw.headers);
    const key = session?.user ? `user:${session.user.id}` : `ip:${address ?? "unknown"}`;
    await rateLimitCapability(c.get("services"), policy, key);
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

/** What an ordinary signed-in route passes, in this order. The budget is per account. */
export function memberGates(policy: RateLimitPolicy) {
  return [
    requireSignedIn(),
    refuseBanned(),
    requireLegalConsent(),
    requireOnboarding(),
    rateLimit(policy),
    noNulInput(),
  ];
}
