import { createNativeSession, slideNativeSession, type Auth } from "@my-tuums/auth";
import { pingDb, type PgDatabase } from "@my-tuums/db";
import { createRequestScope, type WaitUntil } from "@my-tuums/db/request-database";
import {
  type ApiServices,
  canViewMessageMedia,
  canViewPostMedia,
  canViewProfileMedia,
  createJobDispatcher,
  createVideoUploads,
  resolveVideoMedia,
  type JobWorkflow,
  type StreamService,
} from "@my-tuums/api/cloudflare-app";
import { AppError, restErrorBody } from "@my-tuums/api/errors";
import { isPublicMediaKey } from "@my-tuums/api/image";
import { isWritesBlocked } from "@my-tuums/api/maintenance";
import {
  createDatabaseQueryTracer,
  emitStructuredEvent,
  reportBackendFailure,
  safeErrorDetails,
} from "@my-tuums/observability";
import { hasSessionCookie } from "@my-tuums/api/rest/csrf";
import { createWorkerRest } from "@my-tuums/api/rest/server";
import { createAccessVerifier } from "../src/access.js";
import { createPublicHeadTransform } from "../src/public-heads.js";
import { createWorkerDocumentTransform } from "../src/worker-document.js";
import { workerResponseHeaders } from "../src/worker-response-headers.js";
import { createWorkerRequestHandler, hasBearer } from "../src/worker-request-handler.js";
import { createWorkerMediaResolver } from "./media.js";

const traceQuery = createDatabaseQueryTracer({
  service: "server",
  slowQueryMs: 500,
  emit(event) {
    // SQLSTATE 22 and 23 are refused values and constraints: ordinary answers, not outages.
    const code = event.dbCode ?? "";
    if (/^2[23]/.test(code)) return;
    // `withTransactionRetry` replays these two; a last refusal still fails its caller.
    const retried = code === "40001" || code === "40P01";
    emitStructuredEvent(retried ? { ...event, level: "warn" } : event);
  },
});

type Session = Awaited<ReturnType<Auth["api"]["getSession"]>>;

/** A native app's login sent as the session cookie, which would pass every bearer rule. */
const NATIVE_COOKIE = "native-cookie";

/**
 * The Worker application: services and auth are built
 * once per isolate, and each request gets its own connection from the scope.
 */
export async function createWorkerApplicationPg(
  options: Omit<ApiServices, "db" | "videoUploads" | "videoJobs" | "runInBackground"> & {
    connectionString: string;
    /** `runInBackground` keeps a request's work alive after its answer. */
    createAuth: (db: PgDatabase, runInBackground: WaitUntil) => Auth;
    videoWorkflow: JobWorkflow | null;
    /** The per-user SSE hub behind `GET /events/messages`. */
    messageHub: DurableObjectNamespace;
    assets: { fetch(request: Request): Promise<Response> };
    bucket: R2Bucket;
    images: ImagesBinding;
    stream: StreamService | null;
    /** Null is reserved for validated public production and the separate loopback-only development entrypoint. */
    access: { teamDomain: string; audience: string } | null;
    streamOrigins: readonly string[];
    /** From MAINTENANCE_MODE; defaults to normal operation for dev and test entrypoints. */
    maintenanceMode?: string;
    /** The deployed build; absent in dev and test entrypoints. */
    release?: string;
    clientMinimums?: { ios?: string; android?: string; desktop?: string };
  },
) {
  const scope = createRequestScope(options.connectionString, {
    applicationName: "mytuums-app",
    onQueryTrace: traceQuery,
    onBackgroundError: (cause) =>
      reportBackendFailure(
        { event: "background_task_failed", service: "server", component: "db" },
        cause,
      ),
  });
  const { db } = scope;
  const auth = options.createAuth(db, scope.waitUntil);
  const jobs = options.videoWorkflow
    ? createJobDispatcher(db, { video: options.videoWorkflow })
    : null;
  const services: ApiServices = {
    db,
    webOrigin: options.webOrigin,
    webPushPublicKey: options.webPushPublicKey,
    storage: options.storage,
    videoUploads: options.stream && jobs ? createVideoUploads(db, options.stream, jobs) : null,
    videoJobs: jobs,
    rateLimiter: options.rateLimiter,
    appealToken: options.appealToken,
    matchCardToken: options.matchCardToken,
    steamGameCardToken: options.steamGameCardToken,
    emailSender: options.emailSender,
    messageNotifier: options.messageNotifier,
    linkTransport: options.linkTransport,
    gaming: options.gaming,
    writesBlocked: isWritesBlocked(options.maintenanceMode),
    runInBackground: scope.waitUntil,
  };

  // The page gate, REST and media share one lookup per request.
  const sessions = new WeakMap<object, Promise<Session | typeof NATIVE_COOKIE>>();
  const read = (headers: Headers): Promise<Session | typeof NATIVE_COOKIE> => {
    const key = scope.current();
    const known = sessions.get(key);
    if (known) return known;
    const reading = auth.api
      // Read only: this answer carries no Set-Cookie, so extending a browser's
      // row here would use up the renewal that `/get-session` owes its cookie.
      .getSession({ headers, query: { disableRefresh: true } })
      .then((found) => {
        // Before the extension: a refused login must not live longer for it.
        if (found?.session.clientPlatform && !hasBearer(headers)) return NATIVE_COOKIE;
        // Not while writes are blocked: the maintenance copy needs a still database.
        return services.writesBlocked ? found : slideNativeSession(auth, found);
      });
    sessions.set(key, reading);
    return reading;
  };
  const session = async (headers: Headers): Promise<Session> => {
    const found = await read(headers);
    return found === NATIVE_COOKIE ? null : found;
  };

  const images = createWorkerMediaResolver({
    bucket: options.bucket,
    images: options.images,
    async authorize(key, viewerId) {
      if (key.startsWith("posts/")) return canViewPostMedia(db, key, viewerId);
      if (key.startsWith("messages/")) return canViewMessageMedia(db, key, viewerId);
      if (isPublicMediaKey(key)) return true;
      return canViewProfileMedia(db, key, viewerId);
    },
    observe({ event }) {
      // Workers Issues groups every console.error, and hits and misses are normal.
      if (event === "media_cache_hit" || event === "media_cache_miss") console.log({ event });
      else reportBackendFailure({ event, service: "server", component: "media" });
    },
  });
  const handle = createWorkerRequestHandler({
    origin: options.webOrigin,
    authorizeAccess: options.access
      ? createAccessVerifier(options.access)
      : () => Promise.resolve(true),
    pingDb: () => pingDb(db),
    async resolveSession(request) {
      try {
        const found = await session(request.headers);
        return found ? { kind: "authenticated", userId: found.user.id } : { kind: "anonymous" };
      } catch (error) {
        reportBackendFailure(
          { event: "session_resolution_failed", service: "server", component: "auth" },
          error,
        );
        return { kind: "unavailable" };
      }
    },
    async handleAuth(request) {
      const { pathname } = new URL(request.url);
      // Better Auth reads the cookie itself. The two exempt endpoints are open to a
      // native login anyway, and skipping them saves every page load a second lookup.
      if (
        pathname !== "/api/auth/get-session" &&
        pathname !== "/api/auth/sign-out" &&
        hasSessionCookie(request.headers) &&
        (await read(request.headers)) === NATIVE_COOKIE
      )
        return Response.json(restErrorBody(new AppError("FORBIDDEN")), { status: 403 });
      return auth.handler(request);
    },
    handleRest: createWorkerRest(
      session,
      (input) => createNativeSession(auth, input),
      services,
      // Not through the emitter: it would redact `procedure`, a route template already safe.
      (event, cause) =>
        console.error({
          level: "error",
          service: "server",
          component: "api",
          ...safeErrorDetails(cause),
          ...event,
        }),
      options.clientMinimums,
    ),
    async resolveMedia(key, viewerId, request, waitUntil) {
      if (!key.startsWith("videos/")) return images(key, viewerId, request, waitUntil);
      const media = await resolveVideoMedia(db, options.stream, key, viewerId, (event) =>
        console.log(event),
      );
      if (!media) return null;
      const headers = { "cache-control": "private, no-store" };
      if ("url" in media)
        return new Response(null, { status: 302, headers: { ...headers, location: media.url } });
      return new Response(media.body, {
        headers: { ...headers, "content-type": media.contentType },
      });
    },
    fetchAsset: (request) => options.assets.fetch(request),
    rateLimiter: options.rateLimiter,
    // The authenticated user's hub instance streams the response; the abort
    // signal rides the proxied request so a client disconnect reaches the hub.
    streamMessageEvents: (userId, request) =>
      options.messageHub
        .getByName(userId)
        .fetch(new Request("https://message-hub/connect", request)),
    transformDocument: createWorkerDocumentTransform(
      createPublicHeadTransform(db, options.webOrigin),
    ),
    responseHeaders: await workerResponseHeaders(options),
    writesBlocked: isWritesBlocked(options.maintenanceMode),
    release: options.release,
    clientMinimums: options.clientMinimums,
    observe: (failure, cause) => reportBackendFailure(failure, cause),
  });
  // No answer reads the database while its body streams, so the connection
  // closes when the handler and its background tasks are done.
  return (request: Request, waitUntil?: (promise: Promise<unknown>) => void) =>
    scope.run((track) => handle(request, track), waitUntil);
}
