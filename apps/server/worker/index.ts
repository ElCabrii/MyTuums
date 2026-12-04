import { z } from "zod";
import { createWorkerLinkTransport } from "./link-transport.js";
import { createAuth, createEmailSender } from "@my-tuums/auth";
import { isWritesBlocked } from "@my-tuums/api/maintenance";
import { configuration } from "./configuration.js";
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
import { createAuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import { createWorkerApplication } from "./application.js";
export { RateLimitCounter } from "./rate-limit-counter.js";
export { AuthRateLimitCounter } from "./auth-rate-limit-counter.js";
export { MessageHub } from "./message-hub.js";

async function application(env: AppEnv) {
  const config = configuration.parse(env);
  const db = createDatabase(env.DB);
  const sendEmail = createEmailSender(env.EMAIL, config.EMAIL_FROM);
  const stream = createStreamService({
    binding: env.STREAM,
    accountId: config.CLOUDFLARE_ACCOUNT_ID,
    apiToken: config.STREAM_API_TOKEN,
    namespace: config.STREAM_NAMESPACE,
  });
  const jobs = createJobDispatcher(db, { video: env.VIDEO_WORKFLOW });
  const auth = createAuth({
    db,
    origin: config.WEB_ORIGIN,
    secret: config.BETTER_AUTH_SECRET,
    sendEmail,
    rateLimitStorage: createAuthRateLimitStorage(env.AUTH_COUNTERS),
    providers: {
      google: { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET },
      discord: { clientId: config.DISCORD_CLIENT_ID, clientSecret: config.DISCORD_CLIENT_SECRET },
      twitch: { clientId: config.TWITCH_CLIENT_ID, clientSecret: config.TWITCH_CLIENT_SECRET },
    },
    disableSessionRefresh: isWritesBlocked(config.MAINTENANCE_MODE),
  });
  const handle = await createWorkerApplication({
    auth,
    services: {
      db,
      webOrigin: config.WEB_ORIGIN,
      webPushPublicKey: config.WEB_PUSH_PUBLIC_KEY,
      storage: createR2Storage(env.MEDIA),
      videoUploads: createVideoUploads(db, stream, jobs),
      videoJobs: jobs,
      rateLimiter: createDistributedRateLimiter(env.API_COUNTERS),
      appealToken: createAppealTokenSigner(config.APPEAL_TOKEN_SECRET),
      emailSender: { send: sendEmail },
      messageNotifier: createMessageNotifier(env.MESSAGE_HUB),
      linkTransport: createWorkerLinkTransport(env.LINK_FETCHER),
      writesBlocked: isWritesBlocked(config.MAINTENANCE_MODE),
    },
    messageHub: env.MESSAGE_HUB,
    bucket: env.MEDIA,
    images: env.IMAGES,
    stream,
    assets: env.ASSETS,
    access:
      config.ACCESS_MODE === "public"
        ? null
        : {
            teamDomain: config.ACCESS_TEAM_DOMAIN,
            audience: z.string().parse(config.ACCESS_AUDIENCE),
          },
    streamOrigins: [
      "https://videodelivery.net",
      "https://*.videodelivery.net",
      "https://cloudflarestream.com",
      "https://*.cloudflarestream.com",
    ],
    maintenanceMode: config.MAINTENANCE_MODE,
  });
  return async (request: Request, waitUntil?: (promise: Promise<unknown>) => void) => {
    const response = await handle(request, waitUntil);
    if (config.ACCESS_MODE === "public") return response;
    const headers = new Headers(response.headers);
    headers.set("cache-control", "private, no-store");
    headers.set("x-robots-tag", "noindex, nofollow");
    return new Response(response.body, { status: response.status, headers });
  };
}

let handler: ReturnType<typeof application> | undefined;
export default {
  async fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      handler ??= application(env);
      const handle = await handler;
      return await handle(request, (promise) => ctx.waitUntil(promise));
    } catch {
      // Configuration errors can include secrets. Never expose their raw message,
      // cause or validation details; a failed initialization must remain retryable.
      handler = undefined;
      const requestId = crypto.randomUUID();
      console.error({ event: "application_initialization_failed", requestId });
      if (request.body && !request.body.locked) await request.body.cancel().catch(() => {});
      return new Response(request.method === "HEAD" ? null : "Service unavailable", {
        status: 503,
        headers: {
          "cache-control": "private, no-store",
          "x-robots-tag": "noindex, nofollow",
          "x-content-type-options": "nosniff",
          "x-request-id": requestId,
        },
      });
    }
  },
};
