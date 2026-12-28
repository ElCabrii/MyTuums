import { z } from "zod";
import { createEmailSender } from "@my-tuums/auth";
import { createAuth } from "@my-tuums/auth";
import { isWritesBlocked } from "@my-tuums/api/maintenance";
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
import { createAuthRateLimitStorage } from "@my-tuums/auth/rate-limit-storage";
import {
  checkEnvironmentIdentity,
  createEnvironmentCheck,
  EnvironmentIdentityError,
  environmentFromOrigin,
  readBucketEnvironment,
  readDatabaseEnvironment,
  type EnvironmentIdentityResult,
} from "@my-tuums/db/environment-identity";
import { readDatabaseUrl } from "@my-tuums/db/database-url";
import { reportBackendFailure } from "@my-tuums/observability";
import { configuration } from "./configuration.js";
import { createWorkerApplicationPg } from "./application.js";
import { createWorkerLinkTransport } from "./link-transport.js";
export { RateLimitCounter } from "./rate-limit-counter.js";
export { AuthRateLimitCounter } from "./auth-rate-limit-counter.js";
export { MessageHub } from "./message-hub.js";

type PgApplicationEnv = AppEnv & {
  DATABASE_URL: string;
  /** Optional in local builds; bound to `mytuums-gaming-<env>-api` in hosted configs. */
  GAMING_API?: ApiServices["gaming"];
};

let identityCheck: (() => Promise<EnvironmentIdentityResult>) | undefined;

/** One environment check for the isolate; only a marker that could not be read is checked again. */
function environmentCheck(env: PgApplicationEnv, webOrigin: string, connectionString: string) {
  identityCheck ??= createEnvironmentCheck(() =>
    checkEnvironmentIdentity({
      environment: environmentFromOrigin(webOrigin),
      database: () => readDatabaseEnvironment(connectionString),
      bucket: () => readBucketEnvironment(env.MEDIA),
    }),
  );
  return identityCheck();
}

const streamOrigins = [
  "https://videodelivery.net",
  "https://*.videodelivery.net",
  "https://cloudflarestream.com",
  "https://*.cloudflarestream.com",
] as const;

async function application(env: PgApplicationEnv) {
  const config = configuration.parse(env);
  const connectionString = readDatabaseUrl(env);
  const identity = await environmentCheck(env, config.WEB_ORIGIN, connectionString);
  if (!identity.ok) throw new EnvironmentIdentityError(identity.source, identity.reason);
  const sendEmail = createEmailSender(env.EMAIL, config.EMAIL_FROM);
  const stream = createStreamService({
    binding: env.STREAM,
    accountId: config.CLOUDFLARE_ACCOUNT_ID,
    apiToken: config.STREAM_API_TOKEN,
    namespace: config.STREAM_NAMESPACE,
  });
  const providers = {
    google: { clientId: config.GOOGLE_CLIENT_ID, clientSecret: config.GOOGLE_CLIENT_SECRET },
    discord: { clientId: config.DISCORD_CLIENT_ID, clientSecret: config.DISCORD_CLIENT_SECRET },
    twitch: { clientId: config.TWITCH_CLIENT_ID, clientSecret: config.TWITCH_CLIENT_SECRET },
  };
  const handle = await createWorkerApplicationPg({
    connectionString,
    webOrigin: config.WEB_ORIGIN,
    createAuth: (db, runInBackground) =>
      createAuth({
        db,
        runInBackground,
        origin: config.WEB_ORIGIN,
        secret: config.BETTER_AUTH_SECRET,
        sendEmail,
        rateLimitStorage: createAuthRateLimitStorage(env.AUTH_COUNTERS),
        providers,
        disableSessionRefresh: isWritesBlocked(config.MAINTENANCE_MODE),
        onRequestError: (cause) =>
          reportBackendFailure(
            { event: "auth_request_failed", service: "server", component: "auth" },
            cause,
          ),
      }),
    stream,
    videoWorkflow: env.VIDEO_WORKFLOW,
    storage: createR2Storage(env.MEDIA),
    rateLimiter: createDistributedRateLimiter(env.API_COUNTERS),
    emailSender: { send: sendEmail },
    messageNotifier: createMessageNotifier(env.MESSAGE_HUB),
    linkTransport: createWorkerLinkTransport(env.LINK_FETCHER),
    appealToken: createAppealTokenSigner(config.APPEAL_TOKEN_SECRET),
    // The same secret: each token names its purpose, so neither passes for the other.
    matchCardToken: createMatchCardTokenSigner(config.APPEAL_TOKEN_SECRET),
    steamGameCardToken: createSteamGameCardTokenSigner(config.APPEAL_TOKEN_SECRET),
    gaming: env.GAMING_API,
    webPushPublicKey: config.WEB_PUSH_PUBLIC_KEY,
    messageHub: env.MESSAGE_HUB,
    bucket: env.MEDIA,
    images: env.IMAGES,
    assets: env.ASSETS,
    access:
      config.ACCESS_MODE === "public"
        ? null
        : {
            teamDomain: config.ACCESS_TEAM_DOMAIN,
            audience: z.string().parse(config.ACCESS_AUDIENCE),
          },
    streamOrigins,
    maintenanceMode: config.MAINTENANCE_MODE,
    release: config.RELEASE,
    clientMinimums: {
      ios: config.MIN_CLIENT_IOS,
      android: config.MIN_CLIENT_ANDROID,
      desktop: config.MIN_CLIENT_DESKTOP,
    },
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
  async fetch(request: Request, env: PgApplicationEnv, ctx: ExecutionContext): Promise<Response> {
    try {
      handler ??= application(env);
      const handle = await handler;
      return await handle(request, (promise) => ctx.waitUntil(promise));
    } catch (error) {
      handler = undefined;
      const requestId = crypto.randomUUID();
      if (error instanceof EnvironmentIdentityError) {
        reportBackendFailure({
          event: "environment_identity_refused",
          service: "server",
          component: "worker",
          requestId,
          source: error.source,
          reason: error.reason,
        });
      } else {
        reportBackendFailure(
          {
            event: "application_initialization_failed",
            service: "server",
            component: "worker",
            requestId,
          },
          error,
        );
      }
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
} satisfies ExportedHandler<PgApplicationEnv>;
