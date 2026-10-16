import type { Auth } from "@my-tuums/auth";
import { pingDb } from "@my-tuums/db";
import {
  type ApiServices,
  type StreamService,
  canViewPostMedia,
  canViewMessageMedia,
  canViewProfileMedia,
  canViewLinkCardMedia,
  canViewGameCoverMedia,
  resolveVideoMedia,
  respondToAuthorization,
} from "@my-tuums/api/cloudflare-app";
import { sessionCookieName } from "@my-tuums/auth/app-sessions";
import type { AppAssociationDocuments } from "../src/app-associations.js";
import { createAccessVerifier } from "../src/access.js";
import { createWorkerRequestHandler } from "../src/worker-request-handler.js";
import { createWorkerDocumentTransform } from "../src/worker-document.js";
import { createPublicHeadTransform } from "../src/public-heads.js";
import { workerResponseHeaders } from "../src/worker-response-headers.js";
import { createWorkerApi, createWorkerClientApi } from "./api.js";
import { createWorkerMediaResolver } from "./media.js";

/** Compose one environment's services behind the mandatory HTTP security boundary. */
export async function createWorkerApplication(options: {
  auth: Auth;
  services: ApiServices;
  /** The per-user SSE hub behind `GET /events/messages`. */
  messageHub: DurableObjectNamespace;
  assets: { fetch(request: Request): Promise<Response> };
  bucket: R2Bucket;
  images: ImagesBinding;
  stream: StreamService | null;
  /** Null is reserved for validated public production and the separate loopback-only development entrypoint. */
  access: { teamDomain: string; audience: string } | null;
  streamOrigins: readonly string[];
  /** `/.well-known` association files for the native apps. */
  appAssociations?: AppAssociationDocuments;
}) {
  const { auth, services } = options;
  const { db, webOrigin } = services;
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
  return createWorkerRequestHandler({
    origin: webOrigin,
    authorizeAccess: options.access
      ? createAccessVerifier(options.access)
      : () => Promise.resolve(true),
    pingDb: () => pingDb(db),
    async resolveSession(request) {
      try {
        const session = await auth.api.getSession({ headers: request.headers });
        return session
          ? { kind: "authenticated", userId: session.user.id, sessionId: session.session.id }
          : { kind: "anonymous" };
      } catch {
        return { kind: "unavailable" };
      }
    },
    handleAuth: (request) => auth.handler(request),
    sessionCookieName: await sessionCookieName(auth),
    async authorizeAppClient(request) {
      const session = await auth.api.getSession({ headers: request.headers }).catch(() => null);
      const form = new URLSearchParams(await request.text());
      const result = await respondToAuthorization(services, session?.user ?? null, {
        client_id: form.get("client_id"),
        redirect_uri: form.get("redirect_uri"),
        code_challenge: form.get("code_challenge"),
        code_challenge_method: form.get("code_challenge_method"),
        state: form.get("state"),
        decision: form.get("decision"),
      });
      if (result.kind === "redirect")
        return new Response(null, {
          status: 303,
          headers: { location: result.location, "referrer-policy": "no-referrer" },
        });
      return new Response(result.message, {
        status: result.status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    },
    handleRpc: createWorkerApi(auth, services),
    handleClientApi: createWorkerClientApi(auth, services),
    minimumClientVersions: services.clientPolicy?.minimumVersions,
    appAssociations: options.appAssociations,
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
    // signal rides the proxied request so a client disconnect reaches the
    // stream's cleanup, and stream lifetime bounds reauthorize on reconnect.
    streamMessageEvents(userId, sessionId, request) {
      // The hub tags the stream with its session so a revocation can close it.
      // This internal URL is built here; nothing from the client selects it.
      const hub = new URL("https://message-hub/connect");
      hub.searchParams.set("session", sessionId);
      return options.messageHub.getByName(userId).fetch(new Request(hub, request));
    },
    transformDocument: createWorkerDocumentTransform(createPublicHeadTransform(db, webOrigin)),
    responseHeaders: await workerResponseHeaders(options),
    observe: (event) => console.error(event),
  });
}
