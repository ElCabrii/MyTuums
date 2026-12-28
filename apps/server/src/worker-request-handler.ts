import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import {
  isSignedOutPath,
  LARGE_BODY_MAX_BYTES,
  SMALL_BODY_MAX_BYTES,
} from "@my-tuums/api/constants";
import { isPublicMediaKey } from "@my-tuums/api/image";
import { AppError, restErrorBody } from "@my-tuums/api/errors";
import { getClientIp } from "@my-tuums/auth/client-ip";
import { CROSS_SITE_WRITE_MESSAGE, isCrossSiteWrite } from "@my-tuums/api/rest/csrf";
import { MAINTENANCE_MESSAGE, MAINTENANCE_RETRY_AFTER_SECONDS } from "@my-tuums/api/maintenance";
import type { RateLimiter, RateLimitPolicy } from "@my-tuums/api/rate-limit";
import {
  CLIENT_ERROR_MAX_BYTES,
  emitStructuredEvent,
  parseClientErrorPayload,
  sanitizeRoutePath,
  type BackendFailure,
} from "@my-tuums/observability";
import { clientVersionResponse, type ClientMinimums } from "@my-tuums/api/rest/client-version";

type SessionLookup =
  { kind: "authenticated"; userId: string } | { kind: "anonymous" } | { kind: "unavailable" };

export interface WorkerRequestDependencies {
  origin: string;
  /** Must validate Access before trusting edge identity or dispatching any route. */
  authorizeAccess(request: Request): Promise<boolean>;
  pingDb(): Promise<void>;
  resolveSession(request: Request): Promise<SessionLookup>;
  /** Better Auth must retain its request-phase limiter, before parsing the bounded stream. */
  handleAuth(request: Request): Promise<Response>;
  /** The REST surface at /api/v1. */
  handleRest(request: Request, requestId: string): Promise<Response | null>;
  resolveMedia(
    key: string,
    viewerId: string | null,
    request: Request,
    waitUntil?: (promise: Promise<unknown>) => void,
  ): Promise<Response | null>;
  /** The authenticated user's live message-event stream (GET /events/messages). */
  streamMessageEvents(userId: string, request: Request): Promise<Response>;
  /** Explicit asset lookup; configure the binding without an automatic SPA fallback. */
  fetchAsset(request: Request): Promise<Response>;
  /** Public post/game metadata is injected only when serving the app document. */
  transformDocument(response: Response, request: Request): Promise<Response>;
  responseHeaders: Readonly<Record<string, string>>;
  /** Set from MAINTENANCE_MODE once per isolate; reads keep working. */
  writesBlocked?: boolean;
  /** The deployed build, which `/health` names. */
  release?: string;
  clientMinimums?: ClientMinimums;
  /** Counts the browser error reports of one address. */
  rateLimiter: RateLimiter;
  /** `cause` is the raw error and may hold personal data: log only its class and codes. */
  observe(failure: BackendFailure, cause: unknown): void;
}

export const WORKER_AUTH_MAX_BODY_BYTES = 1024 * 1024;
// Reading a body must finish in 120 s: 17 MiB in that time is ~1.2 Mbit/s, which
// a slow phone can still do, while a stalled upload cannot hold the only slot.
export const WORKER_BODY_READ_TIMEOUT_MS = 120_000;
// A 17 MiB request can have multiple live copies while parsing multipart.
// This is isolate-local memory protection; distributed abuse budgets live in DOs.
export const WORKER_LARGE_BODY_CAPACITY = 1;
// Two people often post a photo at the same moment. The second waits for the
// slot, its body still unread, instead of failing at once.
export const WORKER_UPLOAD_SLOT_WAIT_MS = 20_000;
const UPLOAD_SLOT_POLL_MS = 250;
// A waiter holds an open request, and one with a forged cookie waits too.
export const WORKER_UPLOAD_WAITERS = 8;
// Waiting and running together, so one address cannot fill the queue. Three
// leaves room for people who share one, at home or behind a mobile carrier.
export const WORKER_UPLOADS_PER_ADDRESS = 3;
const CLIENT_ERROR_BUDGET: RateLimitPolicy = {
  name: "clientError",
  limit: 60,
  windowMs: 60_000,
};
const clientAddress = z.union([z.ipv4(), z.ipv6()]);
const restAppealPath = "/api/v1/appeals";

/** Better Auth trims a cookie's name, so whitespace before the `=` must count here too. */
export function hasSessionCookie(headers: Headers): boolean {
  return (
    headers
      .get("cookie")
      ?.split(";")
      .some((part) => /^(?:__Secure-)?better-auth\.session_token\s*=/.test(part.trim())) ?? false
  );
}

export function hasBearer(headers: Headers): boolean {
  return /^bearer\s/i.test(headers.get("authorization") ?? "");
}

/** The login a request presents: a session cookie, or a native app's bearer token. */
function hasCredential(request: Request): boolean {
  return hasSessionCookie(request.headers) || hasBearer(request.headers);
}

/**
 * Where a native app's `Authorization: Bearer` token works: the REST API,
 * media, and the two Better Auth endpoints an app needs to read and end its own
 * login (it cannot list or end the account's other sessions). Better Auth's bearer plugin accepts the header on every endpoint
 * it reaches, so this list is the whole policy: nothing else (pages, sign-up,
 * password, email and 2FA changes, passkey registration, account deletion,
 * the message stream) may be driven with a token. Minting more logins is
 * cookie-only too, so a stolen token cannot outlive its own revocation, and
 * so is changing the email address, which decides who can reset the password.
 * The same token sent as the session cookie is refused in worker/application.ts.
 */
const BEARER_AUTH_ENDPOINTS: ReadonlyMap<string, string> = new Map([
  ["/api/auth/get-session", "GET"],
  ["/api/auth/sign-out", "POST"],
]);
const COOKIE_ONLY_REST_PATHS = new Set([
  "/api/v1/native/authorizations",
  "/api/v1/me/email-change",
  "/api/v1/me/email-change/approval",
  "/api/v1/me/email-change/approval/check",
  "/api/v1/me/email-change/confirmation",
]);

function bearerAllowed(method: string, path: string): boolean {
  if (COOKIE_ONLY_REST_PATHS.has(path)) return false;
  if (prefix(path, "/api/v1") || prefix(path, "/media")) return true;
  return BEARER_AUTH_ENDPOINTS.get(path) === method;
}

/**
 * Better Auth's bearer plugin answers every response that sets the session
 * cookie with `set-auth-token: <signed session token>` and exposes it to
 * cross-origin JS. Page script must never read a portable token while the
 * cookie is HttpOnly, so no `/api/auth` response carries it; a native app gets
 * its token only from `POST /api/v1/native/sessions`.
 */
function withoutAuthToken(response: Response): Response {
  const exposed = response.headers.get("access-control-expose-headers");
  if (!response.headers.has("set-auth-token") && exposed === null) return response;
  const headers = new Headers(response.headers);
  headers.delete("set-auth-token");
  if (exposed !== null) {
    const kept = exposed
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== "" && name.toLowerCase() !== "set-auth-token");
    if (kept.length > 0) headers.set("access-control-expose-headers", kept.join(", "));
    else headers.delete("access-control-expose-headers");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function canonicalPath(path: string): string | null {
  try {
    const segments: string[] = [];
    for (const segment of decodeURIComponent(path).split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") segments.pop();
      else segments.push(segment);
    }
    return `/${segments.join("/")}`;
  } catch {
    return null;
  }
}

function prefix(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function assetPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".") && !name.startsWith(".");
}

function reply(status: number, text: string, headers?: Record<string, string>): Response {
  return new Response(text, { status, headers });
}

/** Cloudflare copies this CSP nonce onto the inline scripts it injects at the edge. */
function addScriptNonce(policy: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = btoa(String.fromCharCode(...bytes));
  return policy
    .split("; ")
    .map((directive) =>
      directive.startsWith("script-src ")
        ? `script-src 'nonce-${nonce}' ${directive.slice("script-src ".length)}`
        : directive,
    )
    .join("; ");
}

interface HttpEnv {
  Bindings: { waitUntil: ((promise: Promise<unknown>) => void) | undefined };
  Variables: { requestId: string; declared: number | null };
}

/** A cross-site cookie write must not reach the session lookup or hold the large-upload slot. */
function crossSiteUpload(request: Request, origin: string): Response | null {
  if (!hasSessionCookie(request.headers) || !isCrossSiteWrite(request.headers, origin)) return null;
  return Response.json(
    restErrorBody(new AppError("FORBIDDEN", { message: CROSS_SITE_WRITE_MESSAGE })),
    { status: 403 },
  );
}

function payloadTooLarge(c: Context<HttpEnv>): Response {
  if (prefix(c.req.path, "/api/v1")) {
    // The REST client reads our one error format.
    return Response.json(
      restErrorBody(new AppError("PAYLOAD_TOO_LARGE", { message: "Payload too large." })),
      { status: 413 },
    );
  }
  return reply(413, "Payload too large");
}

/**
 * What a request could write while maintenance mode is on. Auth POSTs write
 * (sign-in creates a session), and the GET endpoints below write a session or
 * a passkey challenge, verify an email, or delete an account. Every unsafe
 * `/api/v1` method writes. Everything else — pages, `/live`, `/health`, media
 * reads, the message stream — is a read.
 */
function isWriteRequest(method: string, path: string): boolean {
  // The REST surface: every non-read method writes, including the large
  // multipart profile uploads, so maintenance refuses them before a body byte
  // is buffered.
  if (prefix(path, "/api/v1")) {
    return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  }
  if (prefix(path, "/api/auth")) {
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return true;
    return (
      path.startsWith("/api/auth/callback/") ||
      prefix(path, "/api/auth/delete-user/callback") ||
      prefix(path, "/api/auth/verify-email") ||
      prefix(path, "/api/auth/passkey/generate-authenticate-options") ||
      prefix(path, "/api/auth/passkey/generate-register-options")
    );
  }
  return false;
}

/** The 503 every write gets: a short JSON reason, a retry hint, no body copy of the request. */
function maintenanceReply(c: Context<HttpEnv>): Response {
  const headers = {
    "retry-after": String(MAINTENANCE_RETRY_AFTER_SECONDS),
    "cache-control": "private, no-store",
  };
  if (prefix(c.req.path, "/api/v1")) {
    return Response.json(
      restErrorBody(
        new AppError("SERVICE_UNAVAILABLE", {
          message: MAINTENANCE_MESSAGE,
          data: {
            reason: "writes-blocked",
            retryAfterSeconds: MAINTENANCE_RETRY_AFTER_SECONDS,
          },
        }),
      ),
      { status: 503, headers },
    );
  }
  // Better Auth's client reads `message`; an empty or generic body would show
  // the generic failure instead.
  return Response.json(
    { error: "maintenance", reason: "writes-blocked", message: MAINTENANCE_MESSAGE },
    { status: 503, headers },
  );
}

class BodyTooLarge extends Error {}

class BodyTimeout extends Error {}

/** Let Better Auth admit the request before its parser pulls any body bytes. */
async function handleBoundedAuth(
  request: Request,
  handle: WorkerRequestDependencies["handleAuth"],
): Promise<Response> {
  if (!request.body) return handle(request);
  const reader = request.body.getReader();
  let size = 0;
  let exceeded = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            controller.close();
            return;
          }
          const bytes: unknown = chunk.value;
          if (!(bytes instanceof Uint8Array)) throw new Error("Invalid request body.");
          size += bytes.byteLength;
          if (size > WORKER_AUTH_MAX_BODY_BYTES) {
            exceeded = true;
            throw new BodyTooLarge();
          }
          controller.enqueue(bytes);
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        return reader.cancel().catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  try {
    // Node's Web Request requires duplex for streams; workerd ignores that field.
    const init = { method: request.method, body, duplex: "half" as const };
    const response = await handle(new Request(request, init));
    // Frameworks may translate a stream error into their own response. Preserve
    // the boundary's 413 contract even when the parser catches that error.
    if (exceeded) {
      await response.body?.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    return response;
  } catch (error) {
    if (exceeded) throw new BodyTooLarge();
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Read once with a strict byte bound and a total time limit before a framework can allocate a multipart body. */
export async function boundedRequest(request: Request, limit: number): Promise<Request> {
  if (!request.body) return request;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BodyTimeout()), WORKER_BODY_READ_TIMEOUT_MS);
  });
  try {
    while (true) {
      const chunk = await Promise.race([reader.read(), timeout]);
      if (chunk.done) break;
      const bytes: unknown = chunk.value;
      if (!(bytes instanceof Uint8Array)) throw new Error("Invalid request body.");
      length += bytes.byteLength;
      if (length > limit) throw new BodyTooLarge();
      chunks.push(bytes);
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
    // A cancel that never settles must not delay the answer, and a pending
    // read keeps the lock, so this reader is not released.
    void reader.cancel().catch(() => {});
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const headers = new Headers(request.headers);
  headers.delete("transfer-encoding");
  headers.set("content-length", String(length));
  return new Request(request, { method: request.method, headers, body });
}

/**
 * Reuse one handler per isolate/environment so its upload admission counter is shared.
 *
 * Routes and middleware run in registration order, which is the HTTP route order
 * documented in docs/architecture.md: edit that order only together with the doc.
 */
export function createWorkerRequestHandler(deps: WorkerRequestDependencies) {
  const origin = new URL(deps.origin).origin;
  let largeBodiesInFlight = 0;
  let uploadsWaiting = 0;
  const uploadsByAddress = new Map<string, number>();
  /** Counts the upload until the returned function runs; null when its address holds enough already. */
  function countUpload(headers: Headers): (() => void) | null {
    const address = getClientIp(headers) ?? "";
    const held = uploadsByAddress.get(address) ?? 0;
    if (held >= WORKER_UPLOADS_PER_ADDRESS) return null;
    uploadsByAddress.set(address, held + 1);
    return () => {
      const left = (uploadsByAddress.get(address) ?? 1) - 1;
      if (left > 0) uploadsByAddress.set(address, left);
      else uploadsByAddress.delete(address);
    };
  }
  /**
   * False when too many uploads already wait, the slot stayed taken or the
   * client left. It checks on its own timer: a Worker request must not wait on
   * another request's promise.
   */
  async function takeUploadSlot(signal: AbortSignal): Promise<boolean> {
    if (largeBodiesInFlight >= WORKER_LARGE_BODY_CAPACITY) {
      if (uploadsWaiting >= WORKER_UPLOAD_WAITERS) return false;
      const deadline = Date.now() + WORKER_UPLOAD_SLOT_WAIT_MS;
      uploadsWaiting += 1;
      try {
        do {
          if (Date.now() >= deadline) return false;
          await new Promise((resolve) => setTimeout(resolve, UPLOAD_SLOT_POLL_MS));
          if (signal.aborted) return false;
        } while (largeBodiesInFlight >= WORKER_LARGE_BODY_CAPACITY);
      } finally {
        uploadsWaiting -= 1;
      }
    }
    largeBodiesInFlight += 1;
    return true;
  }

  const app = new Hono<HttpEnv>({
    // Route on the canonical path every gate below reads. Hono's own would keep
    // %2F and dot segments, so an admin spelling could miss its 404 route.
    getPath: (request) => canonicalPath(new URL(request.url).pathname) ?? "/",
  });

  function failure(c: Context<HttpEnv>, cause: unknown): Response {
    if (cause instanceof BodyTooLarge) return payloadTooLarge(c);
    if (cause instanceof BodyTimeout) return reply(408, "Request timeout");
    report(c, "request_failed", 500, cause);
    return reply(500, "Internal server error");
  }
  /** Do not expose/log a database error's bound values, tokens or request URL. */
  function report(
    c: Context<HttpEnv>,
    event: string,
    status: number,
    cause: unknown,
    component?: string,
  ): void {
    try {
      deps.observe(
        {
          event,
          service: "server",
          component,
          requestId: c.get("requestId"),
          method: c.req.method,
          route: sanitizeRoutePath(c.req.path),
          status,
        },
        cause,
      );
    } catch {
      /* Logging cannot replace the response. */
    }
  }
  // Replaces Hono's default, which logs the raw error.
  app.onError((error, c) => failure(c, error));

  // Outermost: every response, error and 404 included, leaves through here.
  app.use(async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    try {
      await next();
    } catch (error) {
      // Hono routes Errors to onError; anything else thrown would escape unheadered.
      c.res = failure(c, error);
    }
    // Rejections must not keep an unread upload flowing into a framework.
    const body = c.req.raw.body;
    if (body && !body.locked) await body.cancel().catch(() => {});
    const response = c.res;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(deps.responseHeaders))
      if (!headers.has(name)) headers.set(name, value);
    if (headers.get("content-type")?.toLowerCase().startsWith("text/html")) {
      const policy = headers.get("content-security-policy");
      if (policy) headers.set("content-security-policy", addScriptNonce(policy));
      headers.set("cache-control", "private, no-store");
    }
    headers.set("x-request-id", requestId);
    const vary = (headers.get("vary") ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!vary.some((value) => value === "*" || value.toLowerCase() === "accept-encoding")) {
      vary.push("Accept-Encoding");
      headers.set("vary", vary.join(", "));
    }
    if (!headers.has("cache-control")) headers.set("cache-control", "private, no-store");
    // Hono copies the replaced response's headers over its replacement, which
    // would undo the overrides above. Drop it first. HEAD bodies are stripped by Hono.
    c.res = undefined;
    c.res = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  });

  // Reject alternate hosts even if someone presents a valid Access token there.
  app.use(async (c, next) => {
    if (new URL(c.req.url).origin !== origin || !(await deps.authorizeAccess(c.req.raw)))
      return reply(404, "Not found");
    return next();
  });

  // Path and trusted edge identity. Only a valid cf-connecting-ip is believed.
  app.use(async (c, next) => {
    if (canonicalPath(new URL(c.req.url).pathname) === null) return reply(400, "Invalid path");
    const headers = new Headers(c.req.raw.headers);
    headers.delete("x-mytuums-client-ip");
    const ip = clientAddress.safeParse(headers.get("cf-connecting-ip"));
    if (ip.success) headers.set("x-mytuums-client-ip", ip.data);
    else if (c.req.path !== "/health" && c.req.path !== "/live")
      return reply(400, "Invalid client address");
    c.req.raw = new Request(c.req.raw, { headers });
    return next();
  });

  const probe =
    (check?: () => Promise<void>): MiddlewareHandler<HttpEnv> =>
    async (c, next) => {
      // Exact match only: with a query string this is an ordinary gated page.
      if (new URL(c.req.url).search) return next();
      if (c.req.method !== "GET" && c.req.method !== "HEAD")
        return reply(405, "Method not allowed", { Allow: "GET, HEAD" });
      try {
        await check?.();
        // The version a deploy replaces reports ok too: only the release tells them apart.
        return Response.json({ status: "ok", release: check && deps.release });
      } catch (error) {
        report(c, "health_check_failed", 503, error, "health");
        return Response.json({ status: "error", reason: "database unreachable" }, { status: 503 });
      }
    };
  app.all("/live", probe());
  app.all(
    "/health",
    probe(() => deps.pingDb()),
  );

  app.all("/api/auth/admin/*", () => reply(404, "Not found"));

  // A bearer token is for native apps on the routes above only. One request
  // never carries two logins: with a cookie as well it is refused rather than
  // resolved in favour of either.
  app.use(async (c, next) => {
    if (!hasBearer(c.req.raw.headers)) return next();
    const refusal = !bearerAllowed(c.req.method, c.req.path)
      ? new AppError("FORBIDDEN", { message: "A bearer token is not accepted here." })
      : hasSessionCookie(c.req.raw.headers)
        ? new AppError("BAD_REQUEST", {
            message: "Send a session cookie or a bearer token, not both.",
          })
        : null;
    return refusal ? Response.json(restErrorBody(refusal), { status: refusal.status }) : next();
  });

  // Refuse outdated uploads before session lookup, admission, or body buffering.
  app.use(async (c, next) => {
    if (!prefix(c.req.path, "/api/v1")) return next();
    return (
      clientVersionResponse(c.req.raw.headers.get("x-mytuums-client"), deps.clientMinimums ?? {}) ??
      next()
    );
  });

  // Maintenance mode: the one gate every write passes, registered once for
  // the application. Reads fall through untouched.
  if (deps.writesBlocked) {
    app.use((c, next) =>
      isWriteRequest(c.req.method, c.req.path) ? Promise.resolve(maintenanceReply(c)) : next(),
    );
  }

  // Hono's bodyLimit trusts a declared length, so the byte counting stays in
  // handleBoundedAuth and boundedRequest below.
  app.use(async (c, next) => {
    const lengthHeader = c.req.raw.headers.get("content-length");
    if (
      lengthHeader !== null &&
      (!/^\d+$/.test(lengthHeader) || !Number.isSafeInteger(Number(lengthHeader)))
    )
      return reply(400, "Invalid content length");
    c.set("declared", lengthHeader === null ? null : Number(lengthHeader));
    return next();
  });

  // The browser's own error reports. Signed-out pages and maintenance send them too.
  app.all("/monitoring", async (c) => {
    if (c.req.method !== "POST") return reply(405, "Method not allowed", { Allow: "POST" });
    // Another site must not make its visitors flood the logs, each from their own address.
    if (isCrossSiteWrite(c.req.raw.headers, origin)) return reply(403, CROSS_SITE_WRITE_MESSAGE);
    if (!/^application\/json\s*(?:;|$)/i.test(c.req.raw.headers.get("content-type") ?? ""))
      return reply(415, "Unsupported media type");
    if ((c.get("declared") ?? 0) > CLIENT_ERROR_MAX_BYTES) return payloadTooLarge(c);
    const key = `${CLIENT_ERROR_BUDGET.name}:ip:${getClientIp(c.req.raw.headers) ?? "unknown"}`;
    // Unlike every other budget this one fails open: a report protects nothing, and
    // an outage is when reports matter.
    const budget = await deps.rateLimiter.consume(key, CLIENT_ERROR_BUDGET).catch(() => null);
    if (budget && !budget.allowed)
      return reply(429, "Too many requests", { "retry-after": String(budget.retryAfterSeconds) });
    const bounded = await boundedRequest(c.req.raw, CLIENT_ERROR_MAX_BYTES);
    const result = parseClientErrorPayload(new Uint8Array(await bounded.arrayBuffer()));
    if (!result.ok) return reply(400, "Invalid report");
    emitStructuredEvent({ event: "client_error_reported", service: "web", ...result.payload });
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  });

  app.all("/api/auth/*", async (c) => {
    const declared = c.get("declared");
    if (declared !== null && declared > WORKER_AUTH_MAX_BODY_BYTES) return payloadTooLarge(c);
    return withoutAuthToken(
      await handleBoundedAuth(c.req.raw, (bounded) => deps.handleAuth(bounded)),
    );
  });

  // The reserved-/api 404 below catches every other /api path.
  const serveRest = async (c: Context<HttpEnv>) => {
    const request = c.req.raw;
    const declared = c.get("declared");
    const profileImageUpload =
      c.req.method === "PUT" && c.req.path.startsWith("/api/v1/me/images/");
    const multipart = /^multipart\/form-data(?:;|$)/i.test(
      request.headers.get("content-type") ?? "",
    );
    const postUpload = c.req.method === "POST" && c.req.path === "/api/v1/posts" && multipart;
    const messageUpload = c.req.method === "POST" && c.req.path === "/api/v1/messages" && multipart;
    if (!profileImageUpload && !postUpload && !messageUpload) {
      if (declared !== null && declared > SMALL_BODY_MAX_BYTES) return payloadTooLarge(c);
      // The signed-out appeal needs a declared length.
      if (c.req.path === restAppealPath && request.body !== null && declared === null)
        return Response.json(
          restErrorBody(new AppError("BAD_REQUEST", { message: "Length required." })),
          { status: 411 },
        );
      const bounded = await boundedRequest(request, SMALL_BODY_MAX_BYTES);
      return (await deps.handleRest(bounded, c.get("requestId"))) ?? reply(404, "Not found");
    }

    if (declared !== null && declared > LARGE_BODY_MAX_BYTES) return payloadTooLarge(c);
    const unknownLength = request.body !== null && declared === null;
    const large = unknownLength || (declared !== null && declared > SMALL_BODY_MAX_BYTES);
    if (!large) {
      const bounded = await boundedRequest(request, SMALL_BODY_MAX_BYTES);
      return (await deps.handleRest(bounded, c.get("requestId"))) ?? reply(404, "Not found");
    }
    const crossSite = crossSiteUpload(request, origin);
    if (crossSite) return crossSite;
    if (!hasCredential(request)) return reply(401, "Unauthorized");
    const uncount = countUpload(request.headers);
    if (!uncount) return reply(503, "Server busy");
    try {
      if (!(await takeUploadSlot(request.signal))) return reply(503, "Server busy");
      try {
        // Only now: the lookup opens this request's database connection, and a
        // crowd of waiting uploads must not hold one each.
        const { kind } = await deps.resolveSession(request);
        if (kind === "unavailable") return reply(503, "Service unavailable");
        if (kind !== "authenticated") return reply(401, "Unauthorized");
        const bounded = await boundedRequest(request, LARGE_BODY_MAX_BYTES);
        return (await deps.handleRest(bounded, c.get("requestId"))) ?? reply(404, "Not found");
      } finally {
        largeBodiesInFlight -= 1;
      }
    } finally {
      uncount();
    }
  };
  app.all("/api/v1", serveRest);
  app.all("/api/v1/*", serveRest);

  app.all("/media/*", async (c) => {
    const request = c.req.raw;
    if (request.method !== "GET" && request.method !== "HEAD")
      return reply(405, "Method not allowed", { Allow: "GET, HEAD" });
    // Pass the decoded, unnormalized key to its authorizer: normalization must
    // never turn a traversal-shaped object key into a valid stored object.
    const decoded = decodeURIComponent(new URL(request.url).pathname);
    const key = decoded.startsWith("/media/") ? decoded.slice("/media/".length) : "";
    const session =
      hasCredential(request) && !isPublicMediaKey(key) ? await deps.resolveSession(request) : null;
    if (session?.kind === "unavailable") return reply(503, "Service unavailable");
    return key
      ? ((await deps.resolveMedia(
          key,
          session?.kind === "authenticated" ? session.userId : null,
          request,
          c.env.waitUntil,
        )) ?? reply(404, "Not found"))
      : reply(404, "Not found");
  });

  // Reserved prefixes never fall through to a successful app document.
  app.use((c, next) =>
    prefix(c.req.path, "/api") ||
    c.req.path.startsWith("/rpc") ||
    new URL(c.req.url).pathname.startsWith("/rpc")
      ? Promise.resolve(reply(404, "Not found"))
      : next(),
  );

  // The message-event stream (issue #408): session-authorized here like
  // /media, then served by the user's MessageHub. The
  // stream's own lifetime bound is what reauthorizes on reconnect.
  app.all("/events/messages/*", async (c) => {
    const request = c.req.raw;
    if (request.method !== "GET") return reply(405, "Method not allowed", { Allow: "GET" });
    const session = hasSessionCookie(request.headers) ? await deps.resolveSession(request) : null;
    if (session?.kind === "unavailable") return reply(503, "Service unavailable");
    if (!session || session.kind !== "authenticated") return reply(401, "Unauthorized");
    return deps.streamMessageEvents(session.userId, request);
  });

  app.all("*", async (c) => {
    const request = c.req.raw;
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD")
      return reply(405, "Method not allowed", { Allow: "GET, HEAD" });

    const isAsset = assetPath(url.pathname);
    if (!isAsset && !isSignedOutPath(url.pathname)) {
      const session = hasSessionCookie(request.headers) ? await deps.resolveSession(request) : null;
      // Only page presentation fails open on a database outage. API and media
      // authorization still fail closed, so a shell cannot grant data access.
      if (!session || session.kind === "anonymous")
        return reply(302, "", {
          Location: `/login?redirect=${encodeURIComponent(url.pathname + url.search)}`,
        });
    }
    const asset = await deps.fetchAsset(request);
    // Vite puts a content hash in every name under /assets/, so a file there
    // never changes. Workers Assets would have browsers ask again each time.
    if (url.pathname.startsWith("/assets/") && (asset.status === 200 || asset.status === 304)) {
      const headers = new Headers(asset.headers);
      headers.set("cache-control", "public, max-age=31536000, immutable");
      return new Response(asset.body, { status: asset.status, headers });
    }
    if (asset.status !== 404) return asset;
    if (isAsset || url.pathname.startsWith("/assets/")) return asset;
    const documentUrl = new URL("/index.html", origin);
    const documentHeaders = new Headers(request.headers);
    documentHeaders.set("accept-encoding", "identity");
    const document = await deps.fetchAsset(new Request(documentUrl, { headers: documentHeaders }));
    return document.ok ? deps.transformDocument(document, request) : document;
  });

  return (request: Request, waitUntil?: (promise: Promise<unknown>) => void): Promise<Response> =>
    Promise.resolve(app.fetch(request, { waitUntil }));
}
