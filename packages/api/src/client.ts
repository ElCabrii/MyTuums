import { z } from "zod";
import { CLIENT_LEGAL, CLIENT_LIMITS } from "./client-constants.js";
import type { AppPlatform } from "./constants.js";
import { baseProcedure, publicRateLimit } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";

export const PUSH_CHANNELS = ["webpush", "fcm", "apns"] as const;
export type PushChannel = (typeof PUSH_CHANNELS)[number];

/** What this deployment tells app clients before they sign in. */
export interface ClientPolicy {
  /** Per-platform floors; the HTTP boundary answers older apps with 426. */
  minimumVersions: Partial<Record<AppPlatform, string>>;
  /** Whether Sign in with Apple is configured on the authorize page. */
  appleSignIn: boolean;
  /** The push channels this deployment can deliver to. */
  pushChannels: readonly PushChannel[];
}

export const DEFAULT_CLIENT_POLICY: ClientPolicy = {
  minimumVersions: {},
  appleSignIn: false,
  pushChannels: [],
};

const int = z.number().int();
const types = z.array(z.string()).readonly();
const imageSlot = z.strictObject({
  maxOriginalBytes: int,
  maxDisplayBytes: int,
  maxWidth: int,
  maxHeight: int,
});

/** The schema of `CLIENT_LIMITS`; strict so a constant added there must be described here. */
export const ClientLimits = z.strictObject({
  textLength: z.literal("utf16-code-units-after-trim"),
  post: z.strictObject({
    maxLength: int,
    pageSizeMax: int,
    threadAncestorMax: int,
    images: z.strictObject({
      maxCount: int,
      maxBytes: int,
      maxTotalBytes: int,
      maxWidth: int,
      maxHeight: int,
      maxMegapixels: int,
      acceptedTypes: types,
    }),
  }),
  gif: z.strictObject({ maxFrames: int, maxTotalDurationMs: int, maxCumulativePixels: int }),
  video: z.strictObject({
    maxBytes: int,
    maxDurationSeconds: int,
    maxLongEdge: int,
    maxShortEdge: int,
    maxFps: int,
    acceptedTypes: types,
  }),
  message: z.strictObject({
    maxLength: int,
    pageSizeMax: int,
    images: z.strictObject({ maxCount: int, maxBytes: int, maxTotalBytes: int }),
    voice: z.strictObject({ maxBytes: int, maxDurationMs: int, acceptedTypes: types }),
  }),
  profile: z.strictObject({
    usernameMinLength: int,
    usernameMaxLength: int,
    usernamePattern: z.string(),
    bioMaxLength: int,
    minimumAgeYears: int,
    imageMaxMegapixels: int,
    avatar: imageSlot,
    banner: imageSlot,
  }),
  search: z.strictObject({ queryMaxLength: int, pageSizeMax: int }),
  lists: z.strictObject({ followPageSizeMax: int, notificationPageSizeMax: int }),
  appeal: z.strictObject({ reasonMinLength: int, reasonMaxLength: int }),
  cursor: z.strictObject({ maxEncodedLength: int }),
  rankedFeed: z.strictObject({ snapshotTtlMs: int }),
  mediaVariantWidths: z.record(z.string(), z.array(int).readonly()),
});

export const ClientConfig = z.object({
  /** Per-platform floors; null where this deployment refuses no version. */
  minimumVersions: z.object({
    android: z.string().nullable(),
    ios: z.string().nullable(),
    desktop: z.string().nullable(),
  }),
  features: z.object({
    appleSignIn: z.boolean(),
    pushChannels: z.array(z.enum(PUSH_CHANNELS)),
  }),
  legal: z.object({ version: z.string(), termsPath: z.string(), privacyPath: z.string() }),
  limits: ClientLimits,
});

function clientConfig(policy: ClientPolicy) {
  return {
    minimumVersions: {
      android: policy.minimumVersions.android ?? null,
      ios: policy.minimumVersions.ios ?? null,
      desktop: policy.minimumVersions.desktop ?? null,
    },
    features: { appleSignIn: policy.appleSignIn, pushChannels: [...policy.pushChannels] },
    legal: CLIENT_LEGAL,
    limits: CLIENT_LIMITS,
  };
}

export const clientRouter = {
  /**
   * Public, cacheable deployment configuration for app clients: version
   * floors, feature flags, the current legal version and the shared limits.
   *
   * Built from `baseProcedure` on purpose: it returns only static public
   * values and must load before sign-in and for a session that still owes
   * legal consent or onboarding, which `publicReadProcedure` would refuse.
   * It reads nothing about the caller.
   */
  config: baseProcedure
    .route({ method: "GET" })
    .use(publicRateLimit(RATE_LIMITS.read))
    .input(z.object({}).optional())
    .output(ClientConfig)
    .handler(({ context }) => clientConfig(context.clientPolicy ?? DEFAULT_CLIENT_POLICY)),
};
