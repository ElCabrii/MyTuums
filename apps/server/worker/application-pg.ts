import type { PgAuth } from "@my-tuums/auth/pg";
import { pingDb } from "@my-tuums/db/pg";
import type { PgDatabase } from "@my-tuums/db/pg";
import { createRequestDatabase, type RequestDatabase } from "@my-tuums/db/pg/request-database";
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
} from "@my-tuums/api/cloudflare-app-pg";
import { createAccessVerifier } from "../src/access.js";
import { createPublicHeadTransform } from "../src/public-heads-pg.js";
import { createWorkerDocumentTransform } from "../src/worker-document.js";
import { workerResponseHeaders } from "../src/worker-response-headers.js";
import {
  createWorkerRequestHandler,
  type WorkerRequestDependencies,
} from "../src/worker-request-handler.js";
import { createWorkerRpc } from "./api-pg.js";
import { createWorkerMediaResolver } from "./media.js";

type Session = Awaited<ReturnType<PgAuth["api"]["getSession"]>>;

interface RequestResources {
  request: RequestDatabase;
  auth: PgAuth;
  services: ApiServices;
  /** The page gate, RPC and media share this one lookup. */
  session: () => Promise<Session>;
  closed: boolean;
}

/**
 * The Postgres application composition. Everything without a database (config,
 * RPC handler, rate limiter, storage, mail, Stream, assets) is built once per
 * isolate; one request database, auth and session lookup are built per request
 * and closed after the response, its body and every waitUntil promise.
 */
export async function createWorkerApplicationPg(options: {
  connectionString: string;
  webOrigin: string;
  createAuth: (db: PgDatabase) => PgAuth;
  stream: StreamService | null;
  videoWorkflow: JobWorkflow | null;
  storage: ApiServices["storage"];
  rateLimiter: ApiServices["rateLimiter"];
  emailSender: ApiServices["emailSender"];
  messageNotifier: ApiServices["messageNotifier"];
  linkTransport: ApiServices["linkTransport"];
  appealToken: ApiServices["appealToken"];
  webPushPublicKey?: string;
  messageHub: DurableObjectNamespace;
  assets: { fetch(request: Request): Promise<Response> };
  bucket: R2Bucket;
  images: ImagesBinding;
  access: { teamDomain: string; audience: string } | null;
  streamOrigins: readonly string[];
}) {
  const { webOrigin } = options;
  const observe = (event: { event: string }) => console.error(event);
  const responseHeaders = await workerResponseHeaders(options);
  const rpc = createWorkerRpc({ webOrigin, observe: (event) => console.error(event) });
  const resources = new WeakMap<Request, RequestResources>();

  const base: WorkerRequestDependencies = {
    origin: webOrigin,
    authorizeAccess: options.access
      ? createAccessVerifier(options.access)
      : () => Promise.resolve(true),
    pingDb: () => Promise.resolve(),
    resolveSession: () => Promise.resolve({ kind: "anonymous" }),
    handleAuth: () => Promise.resolve(new Response(null, { status: 500 })),
    handleRpc: () => Promise.resolve(null),
    resolveMedia: () => Promise.resolve(null),
    streamMessageEvents: () => Promise.resolve(new Response(null, { status: 500 })),
    fetchAsset: (request) => options.assets.fetch(request),
    transformDocument: (response) => Promise.resolve(response),
    responseHeaders,
    observe: (event) => console.error(event),
  };

  const handler = createWorkerRequestHandler(base, (request) => {
    const resource = resources.get(request);
    if (!resource) throw new Error("No Postgres request resources.");
    return dependenciesFor(resource, options, webOrigin, rpc, observe, responseHeaders);
  });

  return async (request: Request, waitUntil?: (promise: Promise<unknown>) => void) => {
    const requestDatabase = createRequestDatabase(options.connectionString, {
      applicationName: "mytuums-app",
    });
    const auth = options.createAuth(requestDatabase.db);
    let session: Promise<Session> | undefined;
    const sessionOnce = () => (session ??= auth.api.getSession({ headers: request.headers }));
    const jobs = options.videoWorkflow
      ? createJobDispatcher(requestDatabase.db, { video: options.videoWorkflow })
      : null;
    const services: ApiServices = {
      db: requestDatabase.db,
      webOrigin,
      webPushPublicKey: options.webPushPublicKey,
      storage: options.storage,
      videoUploads:
        options.stream && jobs
          ? createVideoUploads(requestDatabase.db, options.stream, jobs)
          : null,
      videoJobs: jobs,
      rateLimiter: options.rateLimiter,
      appealToken: options.appealToken,
      emailSender: options.emailSender,
      messageNotifier: options.messageNotifier,
      linkTransport: options.linkTransport,
    };
    const resource: RequestResources = {
      request: requestDatabase,
      auth,
      services,
      session: sessionOnce,
      closed: false,
    };
    resources.set(request, resource);

    let pending = 0;
    let handlerDone = false;
    let bodyDone = false;
    let streaming = false;
    const closeWhenDone = async () => {
      if (resource.closed || !handlerDone || pending > 0) return;
      if (!streaming && !bodyDone) return;
      resource.closed = true;
      resources.delete(request);
      await requestDatabase.close();
    };
    const track = (promise: Promise<unknown>) => {
      pending += 1;
      const settled = promise.then(
        () => undefined,
        () => undefined,
      );
      void settled.finally(() => {
        pending -= 1;
        void closeWhenDone();
      });
      waitUntil?.(settled);
      return settled;
    };

    try {
      const response = await handler(
        request,
        waitUntil ? (promise) => void track(promise) : undefined,
      );
      handlerDone = true;
      const url = new URL(request.url);
      streaming =
        url.pathname.startsWith("/events/messages") ||
        (url.pathname.startsWith("/media/") &&
          decodeURIComponent(url.pathname).includes("/videos/"));
      if (streaming) {
        await closeWhenDone();
        return response;
      }
      if (!response.body) {
        bodyDone = true;
        await closeWhenDone();
        return response;
      }
      const tracked = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            controller.enqueue(chunk);
          },
          flush() {
            bodyDone = true;
            void closeWhenDone();
          },
          cancel() {
            bodyDone = true;
            void closeWhenDone();
          },
        }),
      );
      return new Response(tracked, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      handlerDone = true;
      streaming = true;
      await closeWhenDone();
      throw error;
    }
  };
}

function dependenciesFor(
  resource: RequestResources,
  options: Parameters<typeof createWorkerApplicationPg>[0],
  webOrigin: string,
  rpc: ReturnType<typeof createWorkerRpc>,
  observe: (event: { event: string }) => void,
  responseHeaders: Readonly<Record<string, string>>,
): WorkerRequestDependencies {
  const db = resource.services.db;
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
  return {
    origin: webOrigin,
    authorizeAccess: options.access
      ? createAccessVerifier(options.access)
      : () => Promise.resolve(true),
    pingDb: () => pingDb(db),
    async resolveSession() {
      try {
        const session = await resource.session();
        return session ? { kind: "authenticated", userId: session.user.id } : { kind: "anonymous" };
      } catch {
        return { kind: "unavailable" };
      }
    },
    handleAuth: (request) => resource.auth.handler(request),
    handleRpc: (request, requestId) =>
      rpc(request, {
        auth: resource.auth,
        services: resource.services,
        sessionSource: resource.session(),
        requestId,
      }),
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
    streamMessageEvents: (userId, request) =>
      options.messageHub
        .getByName(userId)
        .fetch(new Request("https://message-hub/connect", request)),
    fetchAsset: (request) => options.assets.fetch(request),
    transformDocument: (response, request) =>
      createWorkerDocumentTransform(createPublicHeadTransform(db, webOrigin))(response, request),
    responseHeaders,
    observe,
  };
}
