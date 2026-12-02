import { createAuth, type OutgoingEmail } from "@my-tuums/auth";
import { createDatabase } from "@my-tuums/db";
import {
  createAppealTokenSigner,
  createR2Storage,
  createStreamService,
  createVideoUploads,
  createJobDispatcher,
} from "@my-tuums/api/cloudflare-app";
import { createDistributedRateLimiter } from "@my-tuums/api/distributed-rate-limit";
import { createMessageNotifier } from "@my-tuums/api/message-events";
import { createWorkerApplication } from "../application.js";
import { RateLimitCounter } from "../rate-limit-counter.js";
import { MessageHub } from "../message-hub.js";
import {
  E2E_ACCESS_AUDIENCE,
  E2E_ACCESS_ISSUER,
  E2E_AUTH_SECRET,
  E2E_WEB_ORIGIN,
} from "../../../../e2e/constants.js";
import {
  E2E_STREAM_ACCOUNT,
  E2E_STREAM_NAMESPACE,
  E2E_STREAM_TOKEN,
  E2E_STREAM_ORIGIN,
} from "../../../../e2e/stream-fixture.js";
export { RateLimitCounter, MessageHub };

interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
  API_COUNTERS: DurableObjectNamespace<RateLimitCounter>;
  MESSAGE_HUB: DurableObjectNamespace<MessageHub>;
  ASSETS: Fetcher;
  ACCESS_TOKEN: string;
  STREAM: StreamBinding;
  VIDEO_WORKFLOW: Workflow<{ entityId: string }>;
}

// Each browser test starts with fresh API budgets; the real limiter still runs inside it.
let budgetGeneration = 0;

async function application(env: Env) {
  const limiter = createDistributedRateLimiter(env.API_COUNTERS);
  const db = createDatabase(env.DB);
  const sendEmail = async (email: OutgoingEmail) => {
    await env.MEDIA.put(`__e2e_emails/${crypto.randomUUID()}.json`, JSON.stringify(email));
  };
  const stream = createStreamService({
    binding: env.STREAM,
    accountId: E2E_STREAM_ACCOUNT,
    apiToken: E2E_STREAM_TOKEN,
    namespace: E2E_STREAM_NAMESPACE,
  });
  const auth = createAuth({
    db,
    origin: E2E_WEB_ORIGIN,
    secret: E2E_AUTH_SECRET,
    sendEmail,
    // One browser client drives every account. Native counter enforcement is
    // covered separately; this preserves the existing E2E harness policy.
    rateLimitEnabled: false,
    providers: {
      google: { clientId: "synthetic-google", clientSecret: "synthetic-google" },
      discord: { clientId: "synthetic-discord", clientSecret: "synthetic-discord" },
      twitch: { clientId: "synthetic-twitch", clientSecret: "synthetic-twitch" },
    },
  });
  const videoJobs = createJobDispatcher(db, { video: env.VIDEO_WORKFLOW });
  return createWorkerApplication({
    auth,
    services: {
      db,
      webOrigin: E2E_WEB_ORIGIN,
      storage: createR2Storage(env.MEDIA),
      rateLimiter: {
        consume: (key, policy) => limiter.consume(`${budgetGeneration}:${key}`, policy),
      },
      appealToken: createAppealTokenSigner(E2E_AUTH_SECRET),
      emailSender: { send: sendEmail },
      messageNotifier: createMessageNotifier(env.MESSAGE_HUB),
      videoJobs: videoJobs,
      videoUploads: createVideoUploads(db, stream, videoJobs),
      linkTransport: {
        lookup: () =>
          Promise.reject(new Error("External previews are unavailable in this fixture.")),
        fetch: () =>
          Promise.reject(new Error("External previews are unavailable in this fixture.")),
      },
    },
    bucket: env.MEDIA,
    images: env.IMAGES,
    stream,
    assets: env.ASSETS,
    access: { teamDomain: E2E_ACCESS_ISSUER, audience: E2E_ACCESS_AUDIENCE },
    streamOrigins: [E2E_STREAM_ORIGIN],
    messageHub: env.MESSAGE_HUB,
  });
}

let handler: ReturnType<typeof application> | undefined;
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "3101") {
      return new Response(null, { status: 404 });
    }
    if (request.method === "POST" && url.pathname === "/__e2e/fresh-budgets") {
      budgetGeneration += 1;
      return new Response(null, { status: 204 });
    }
    // This loopback-only fixture stands in for an authenticated Access edge.
    // The real application's signature verification still runs. Production
    // entrypoint tests separately prove missing/invalid assertions are denied.
    const headers = new Headers(request.headers);
    headers.set("cf-access-jwt-assertion", env.ACCESS_TOKEN);
    headers.set("cf-connecting-ip", "127.0.0.1");
    headers.delete("x-mytuums-client-ip");
    handler ??= application(env);
    const handle = await handler;
    return handle(
      new Request(`${E2E_WEB_ORIGIN}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual",
      }),
    );
  },
};
