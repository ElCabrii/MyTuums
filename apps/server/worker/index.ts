import { createWorkerLinkTransport } from "./link-transport.js";
import { z } from "zod";
import { createAuth, createEmailSender } from "@my-tuums/auth";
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
import { appleClientSecret } from "@my-tuums/auth/apple";
import { createWorkerApplication } from "./application.js";
import { appAssociationDocuments, appAssociationsConfig } from "../src/app-associations.js";
import { APP_PLATFORMS } from "@my-tuums/api/constants";
export { RateLimitCounter } from "./rate-limit-counter.js";
export { AuthRateLimitCounter } from "./auth-rate-limit-counter.js";
export { MessageHub } from "./message-hub.js";

const appPushChannels = z.array(z.enum(["fcm", "apns"])).max(2);

/** `{"android":"1.2.0"}`: per-platform app floors on the client surface. */
const minimumClientVersions = z.partialRecord(
  z.enum(APP_PLATFORMS),
  z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/),
);

const configuration = z
  .object({
    WEB_ORIGIN: z.enum(["https://preview.mytuums.com", "https://mytuums.com"]),
    ACCESS_TEAM_DOMAIN: z.literal("https://mytuums.cloudflareaccess.com"),
    ACCESS_AUDIENCE: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    ACCESS_MODE: z.enum(["required", "public"]).default("required"),
    CLOUDFLARE_ACCOUNT_ID: z.literal("734f3b84571b1967e6940140a0b7d75f"),
    STREAM_NAMESPACE: z.enum(["mytuums-preview", "mytuums-production"]),
    EMAIL_FROM: z.literal("noreply@mytuums.com"),
    GOOGLE_ANALYTICS: z.enum(["enabled", "disabled"]).default("disabled"),
    BETTER_AUTH_SECRET: z.string().min(32),
    APPEAL_TOKEN_SECRET: z.string().min(32),
    WEB_PUSH_PUBLIC_KEY: z
      .string()
      .regex(/^B[A-Za-z0-9_-]{86}$/)
      .optional(),
    STREAM_API_TOKEN: z.string().min(1),
    GOOGLE_CLIENT_ID: z.string().min(1),
    GOOGLE_CLIENT_SECRET: z.string().min(1),
    DISCORD_CLIENT_ID: z.string().min(1),
    DISCORD_CLIENT_SECRET: z.string().min(1),
    TWITCH_CLIENT_ID: z.string().min(1),
    TWITCH_CLIENT_SECRET: z.string().min(1),
    APP_CLIENT_MINIMUM_VERSIONS: z.string().optional(),
    // App push channels whose credentials the jobs Worker holds, e.g. ["fcm","apns"].
    APP_PUSH_CHANNELS: z.string().optional(),
    // Public app identities for the `/.well-known` association files (JSON).
    APP_ASSOCIATIONS: z.string().optional(),
    // Sign in with Apple: optional, but all four secrets or none.
    APPLE_CLIENT_ID: z.string().min(1).optional(),
    APPLE_TEAM_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    APPLE_KEY_ID: z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional(),
    APPLE_PRIVATE_KEY: z.string().includes("BEGIN PRIVATE KEY").optional(),
    APPLE_APP_BUNDLE_ID: z.string().min(1).optional(),
  })
  .refine(
    (config) =>
      [
        config.APPLE_CLIENT_ID,
        config.APPLE_TEAM_ID,
        config.APPLE_KEY_ID,
        config.APPLE_PRIVATE_KEY,
      ].every((value) => value === undefined) ||
      [
        config.APPLE_CLIENT_ID,
        config.APPLE_TEAM_ID,
        config.APPLE_KEY_ID,
        config.APPLE_PRIVATE_KEY,
      ].every((value) => value !== undefined),
    "Sign in with Apple needs all four credentials or none.",
  )
  .refine((config) => {
    if (config.WEB_ORIGIN === "https://mytuums.com")
      return config.STREAM_NAMESPACE === "mytuums-production" && config.ACCESS_MODE === "public";
    if (config.ACCESS_MODE !== "required" || !config.ACCESS_AUDIENCE) return false;
    return (
      config.WEB_ORIGIN === "https://preview.mytuums.com" &&
      config.STREAM_NAMESPACE === "mytuums-preview"
    );
  }, "Origin and Stream namespace must belong to the same environment.");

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
  const appleCredentials =
    config.APPLE_CLIENT_ID &&
    config.APPLE_TEAM_ID &&
    config.APPLE_KEY_ID &&
    config.APPLE_PRIVATE_KEY
      ? {
          clientId: config.APPLE_CLIENT_ID,
          teamId: config.APPLE_TEAM_ID,
          keyId: config.APPLE_KEY_ID,
          privateKey: config.APPLE_PRIVATE_KEY,
          appBundleIdentifier: config.APPLE_APP_BUNDLE_ID,
        }
      : null;
  // Push channels app clients may register for: browser push needs the public
  // VAPID key here; FCM and APNs credentials live on the jobs Worker, which
  // this configuration names.
  const pushChannels: ("webpush" | "fcm" | "apns")[] = [];
  if (config.WEB_PUSH_PUBLIC_KEY) pushChannels.push("webpush");
  if (config.APP_PUSH_CHANNELS !== undefined)
    pushChannels.push(...appPushChannels.parse(JSON.parse(config.APP_PUSH_CHANNELS)));
  // Minted per isolate from the .p8 secret; valid far longer than any isolate lives.
  const apple = appleCredentials
    ? { ...appleCredentials, clientSecret: await appleClientSecret(appleCredentials) }
    : undefined;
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
      apple,
    },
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
      clientPolicy: {
        minimumVersions:
          config.APP_CLIENT_MINIMUM_VERSIONS === undefined
            ? {}
            : minimumClientVersions.parse(JSON.parse(config.APP_CLIENT_MINIMUM_VERSIONS)),
        appleSignIn: apple !== undefined,
        pushChannels,
      },
      pushDispatch: {
        async deliver() {
          const response = await env.PUSH_DISPATCH.fetch("https://push-dispatch/deliver", {
            method: "POST",
          });
          await response.body?.cancel();
        },
      },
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
    appAssociations: appAssociationDocuments(
      appAssociationsConfig.parse(JSON.parse(config.APP_ASSOCIATIONS ?? "{}")),
    ),
    streamOrigins: [
      "https://videodelivery.net",
      "https://*.videodelivery.net",
      "https://cloudflarestream.com",
      "https://*.cloudflarestream.com",
    ],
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
