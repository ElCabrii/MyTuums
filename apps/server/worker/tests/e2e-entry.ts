import type { OutgoingEmail } from "@my-tuums/auth";
import { createAuth } from "@my-tuums/auth";
import { createAuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import {
  createAppealTokenSigner,
  createMatchCardTokenSigner,
  createSteamGameCardTokenSigner,
  createR2Storage,
  createStreamService,
  type ApiServices,
} from "@my-tuums/api/cloudflare-app";
import { createDistributedRateLimiter } from "@my-tuums/api/distributed-rate-limit";
import { createMessageNotifier } from "@my-tuums/api/message-events";
import { createWorkerApplicationPg } from "../application.js";
import { RateLimitCounter } from "../rate-limit-counter.js";
import { AuthRateLimitCounter } from "../auth-rate-limit-counter.js";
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
export { RateLimitCounter, AuthRateLimitCounter, MessageHub };

interface Env {
  DATABASE_URL: string;
  MEDIA: R2Bucket;
  IMAGES: ImagesBinding;
  API_COUNTERS: DurableObjectNamespace<RateLimitCounter>;
  AUTH_COUNTERS: DurableObjectNamespace<AuthRateLimitCounter>;
  MESSAGE_HUB: DurableObjectNamespace<MessageHub>;
  ASSETS: Fetcher;
  ACCESS_TOKEN: string;
  STREAM: StreamBinding;
  VIDEO_WORKFLOW: Workflow<{ entityId: string }>;
  GAMING_API: ApiServices["gaming"];
}

// Each browser test starts with fresh API budgets; the real limiter still runs inside it.
let budgetGeneration = 0;

async function application(env: Env) {
  const limiter = createDistributedRateLimiter(env.API_COUNTERS);
  const sendEmail = async (email: OutgoingEmail) => {
    await env.MEDIA.put(`__e2e_emails/${crypto.randomUUID()}.json`, JSON.stringify(email));
  };
  const stream = createStreamService({
    binding: env.STREAM,
    accountId: E2E_STREAM_ACCOUNT,
    apiToken: E2E_STREAM_TOKEN,
    namespace: E2E_STREAM_NAMESPACE,
  });
  return createWorkerApplicationPg({
    connectionString: env.DATABASE_URL,
    createAuth: (db, runInBackground) =>
      createAuth({
        db,
        runInBackground,
        origin: E2E_WEB_ORIGIN,
        secret: E2E_AUTH_SECRET,
        sendEmail,
        // One browser client drives every account; the native counter tests cover enforcement.
        rateLimitEnabled: false,
        rateLimitStorage: createAuthRateLimitStorage(env.AUTH_COUNTERS),
        providers: {
          google: { clientId: "synthetic-google", clientSecret: "synthetic-google" },
          discord: { clientId: "synthetic-discord", clientSecret: "synthetic-discord" },
          twitch: { clientId: "synthetic-twitch", clientSecret: "synthetic-twitch" },
        },
      }),
    webOrigin: E2E_WEB_ORIGIN,
    storage: createR2Storage(env.MEDIA),
    rateLimiter: {
      consume: (key, policy) => limiter.consume(`${budgetGeneration}:${key}`, policy),
    },
    appealToken: createAppealTokenSigner(E2E_AUTH_SECRET),
    matchCardToken: createMatchCardTokenSigner(E2E_AUTH_SECRET),
    steamGameCardToken: createSteamGameCardTokenSigner(E2E_AUTH_SECRET),
    emailSender: { send: sendEmail },
    messageNotifier: createMessageNotifier(env.MESSAGE_HUB),
    videoWorkflow: env.VIDEO_WORKFLOW,
    stream,
    gaming: env.GAMING_API,
    linkTransport: {
      lookup: () => Promise.reject(new Error("External previews are unavailable in this fixture.")),
      fetch: () => Promise.reject(new Error("External previews are unavailable in this fixture.")),
    },
    bucket: env.MEDIA,
    images: env.IMAGES,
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
