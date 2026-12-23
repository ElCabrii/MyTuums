import { createNativeSession, slideNativeSession, type Auth } from "@my-tuums/auth";
import { pingDb, type PgDatabase } from "@my-tuums/db";
import { createRequestScope, type WaitUntil } from "@my-tuums/db/request-database";
import {
  type ApiServices,
  canViewGameCoverMedia,
  canViewLinkCardMedia,
  canViewMessageMedia,
  canViewPostMedia,
  canViewProfileMedia,
  createJobDispatcher,
  createVideoUploads,
  resolveVideoMedia,
  type JobWorkflow,
  type StreamService,
} from "@my-tuums/api/cloudflare-app";
import { isWritesBlocked } from "@my-tuums/api/maintenance";
import { createWorkerRest } from "@my-tuums/api/rest/server";
import { createAccessVerifier } from "../src/access.js";
import { createPublicHeadTransform } from "../src/public-heads.js";
import { createWorkerDocumentTransform } from "../src/worker-document.js";
import { workerResponseHeaders } from "../src/worker-response-headers.js";
import { createWorkerRequestHandler } from "../src/worker-request-handler.js";
import { createWorkerMediaResolver } from "./media.js";

type Session = Awaited<ReturnType<Auth["api"]["getSession"]>>;

/**
 * The Worker application: services and auth are built
 * once per isolate, and each request gets its own connection from the scope.
 */
export async function createWorkerApplicationPg(
  options: Omit<ApiServices, "db" | "videoUploads" | "videoJobs"> & {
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
    clientMinimums?: { ios?: string; android?: string; desktop?: string };
  },
) {
  const scope = createRequestScope(options.connectionString, { applicationName: "mytuums-app" });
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
    emailSender: options.emailSender,
    messageNotifier: options.messageNotifier,
    linkTransport: options.linkTransport,
    writesBlocked: isWritesBlocked(options.maintenanceMode),
  };

  // The page gate, REST and media share one lookup per request.
  const sessions = new WeakMap<object, Promise<Session>>();
  const session = (headers: Headers): Promise<Session> => {
    const key = scope.current();
    const known = sessions.get(key);
    if (known) return known;
    const reading = auth.api
      // Read only: this answer carries no Set-Cookie, so extending a browser's
      // row here would use up the renewal that `/get-session` owes its cookie.
      .getSession({ headers, query: { disableRefresh: true } })
      // Not while writes are blocked: the maintenance copy needs a still database.
      .then((found) => (services.writesBlocked ? found : slideNativeSession(auth, found)));
    sessions.set(key, reading);
    return reading;
  };

  const images = createWorkerMediaResolver({
    bucket: options.bucket,
    images: options.images,
    async authorize(key, viewerId) {
      if (key.startsWith("posts/")) return canViewPostMedia(db, key, viewerId);
      if (key.startsWith("messages/")) return canViewMessageMedia(db, key, viewerId);
      if (key.startsWith("link-cards/")) return canViewLinkCardMedia();
      if (key.startsWith("games/")) return canViewGameCoverMedia();
      return canViewProfileMedia(db, key, viewerId);
    },
    observe: (event) => console.error(event),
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
      } catch {
        return { kind: "unavailable" };
      }
    },
    handleAuth: (request) => auth.handler(request),
    handleRest: createWorkerRest(
      session,
      (input) => createNativeSession(auth, input),
      services,
      (event) => console.error(event),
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
    clientMinimums: options.clientMinimums,
    observe: (event) => console.error(event),
  });
  // No answer reads the database while its body streams, so the connection
  // closes when the handler and its background tasks are done.
  return (request: Request, waitUntil?: (promise: Promise<unknown>) => void) =>
    scope.run((track) => handle(request, track), waitUntil);
}
