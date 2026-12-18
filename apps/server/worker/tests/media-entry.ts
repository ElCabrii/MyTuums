import { createWorkerMediaResolver } from "../media.js";

interface Env {
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
}

// Synthetic admission decisions isolate delivery from the database authorization
// suites. This entrypoint is never a deployment target.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    let admissions = 0;
    const events: string[] = [];
    const base = request.headers.get("x-authorized-key");
    const resolve = createWorkerMediaResolver({
      bucket: env.MEDIA,
      images: request.headers.has("x-fail-images")
        ? {
            input() {
              throw new Error("synthetic provider failure");
            },
          }
        : env.IMAGES,
      authorize(key, viewerId) {
        admissions += 1;
        return Promise.resolve(
          key === base &&
            viewerId === request.headers.get("x-authorized-viewer") &&
            !(request.headers.has("x-revoke") && admissions > 1),
        );
      },
      observe(event) {
        events.push(event.event);
      },
    });
    // A runtime without a working Cache API (such as Workers behind Access) is
    // simulated by swapping the global for the one request; the resolver only
    // touches it before it returns.
    const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
    if (request.headers.has("x-cache-unavailable")) {
      const refuse = () => Promise.reject(new Error("synthetic cache failure"));
      Object.defineProperty(globalThis, "caches", {
        configurable: true,
        value: { default: { match: refuse, put: refuse } },
      });
    }
    try {
      const response =
        (await resolve(
          new URL(request.url).pathname.slice(1),
          request.headers.get("x-viewer"),
          request,
          (promise) => ctx.waitUntil(promise),
        )) ?? new Response(null, { status: 404 });
      // Event names only, as production logs them: never a key or a viewer.
      response.headers.set("x-media-events", events.join(","));
      return response;
    } finally {
      if (original) Object.defineProperty(globalThis, "caches", original);
    }
  },
} satisfies ExportedHandler<Env>;
