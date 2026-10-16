/**
 * The client-relevant limits, as one value apps can embed at build time.
 *
 * Every number here is read from the module that enforces it, never restated:
 * `scripts/generate-contract.ts` writes this object to
 * `packages/api/client-constants.json`, and `client.config` returns the same
 * object at runtime. The web imports the underlying constants directly.
 *
 * Text lengths count UTF-16 code units after JavaScript's `String.prototype.trim()`,
 * because that is what the server's Zod `.trim().max(n)` checks measure.
 */
import {
  BIO_MAX_LENGTH,
  LEGAL_VERSION,
  MINIMUM_AGE_YEARS,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_PATTERN,
} from "@my-tuums/auth/rules";
import {
  ALLOWED_IMAGE_TYPES,
  APPEAL_REASON_MAX_LENGTH,
  APPEAL_REASON_MIN_LENGTH,
  CURSOR_MAX_ENCODED_LENGTH,
  FEED_RANK_SNAPSHOT_TTL_MS,
  FOLLOW_PAGE_SIZE_MAX,
  GIF_MAX_CUMULATIVE_PIXELS,
  GIF_MAX_FRAMES,
  GIF_MAX_TOTAL_DURATION_MS,
  IMAGE_LIMITS,
  MAX_IMAGE_MEGAPIXELS,
  MEDIA_VARIANT_WIDTHS,
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_IMAGE_MAX_BYTES,
  MESSAGE_IMAGE_MAX_COUNT,
  MESSAGE_IMAGE_MAX_TOTAL_BYTES,
  MESSAGE_PAGE_SIZE_MAX,
  MESSAGE_VOICE_INPUT_TYPES,
  MESSAGE_VOICE_MAX_BYTES,
  MESSAGE_VOICE_MAX_DURATION_MS,
  NOTIFICATION_PAGE_SIZE_MAX,
  POST_ATTACHMENT_MAX_BYTES,
  POST_ATTACHMENT_MAX_COUNT,
  POST_ATTACHMENT_MAX_HEIGHT,
  POST_ATTACHMENT_MAX_MEGAPIXELS,
  POST_ATTACHMENT_MAX_TOTAL_BYTES,
  POST_ATTACHMENT_MAX_WIDTH,
  POST_MAX_LENGTH,
  POST_PAGE_SIZE_MAX,
  SEARCH_PAGE_SIZE_MAX,
  SEARCH_QUERY_MAX_LENGTH,
  THREAD_ANCESTOR_MAX,
  VIDEO_INPUT_TYPES,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_DURATION_SECONDS,
  VIDEO_MAX_FPS,
  VIDEO_MAX_LONG_EDGE,
  VIDEO_MAX_SHORT_EDGE,
} from "./constants.js";

export const CLIENT_LIMITS = {
  textLength: "utf16-code-units-after-trim",
  post: {
    maxLength: POST_MAX_LENGTH,
    pageSizeMax: POST_PAGE_SIZE_MAX,
    threadAncestorMax: THREAD_ANCESTOR_MAX,
    images: {
      maxCount: POST_ATTACHMENT_MAX_COUNT,
      maxBytes: POST_ATTACHMENT_MAX_BYTES,
      maxTotalBytes: POST_ATTACHMENT_MAX_TOTAL_BYTES,
      maxWidth: POST_ATTACHMENT_MAX_WIDTH,
      maxHeight: POST_ATTACHMENT_MAX_HEIGHT,
      maxMegapixels: POST_ATTACHMENT_MAX_MEGAPIXELS,
      acceptedTypes: ALLOWED_IMAGE_TYPES,
    },
  },
  gif: {
    maxFrames: GIF_MAX_FRAMES,
    maxTotalDurationMs: GIF_MAX_TOTAL_DURATION_MS,
    maxCumulativePixels: GIF_MAX_CUMULATIVE_PIXELS,
  },
  video: {
    maxBytes: VIDEO_MAX_BYTES,
    maxDurationSeconds: VIDEO_MAX_DURATION_SECONDS,
    maxLongEdge: VIDEO_MAX_LONG_EDGE,
    maxShortEdge: VIDEO_MAX_SHORT_EDGE,
    maxFps: VIDEO_MAX_FPS,
    acceptedTypes: VIDEO_INPUT_TYPES,
  },
  message: {
    maxLength: MESSAGE_BODY_MAX_LENGTH,
    pageSizeMax: MESSAGE_PAGE_SIZE_MAX,
    images: {
      maxCount: MESSAGE_IMAGE_MAX_COUNT,
      maxBytes: MESSAGE_IMAGE_MAX_BYTES,
      maxTotalBytes: MESSAGE_IMAGE_MAX_TOTAL_BYTES,
    },
    voice: {
      maxBytes: MESSAGE_VOICE_MAX_BYTES,
      maxDurationMs: MESSAGE_VOICE_MAX_DURATION_MS,
      acceptedTypes: MESSAGE_VOICE_INPUT_TYPES,
    },
  },
  profile: {
    usernameMinLength: USERNAME_MIN_LENGTH,
    usernameMaxLength: USERNAME_MAX_LENGTH,
    usernamePattern: USERNAME_PATTERN,
    bioMaxLength: BIO_MAX_LENGTH,
    minimumAgeYears: MINIMUM_AGE_YEARS,
    imageMaxMegapixels: MAX_IMAGE_MEGAPIXELS,
    avatar: IMAGE_LIMITS.avatar,
    banner: IMAGE_LIMITS.banner,
  },
  search: { queryMaxLength: SEARCH_QUERY_MAX_LENGTH, pageSizeMax: SEARCH_PAGE_SIZE_MAX },
  lists: {
    followPageSizeMax: FOLLOW_PAGE_SIZE_MAX,
    notificationPageSizeMax: NOTIFICATION_PAGE_SIZE_MAX,
  },
  appeal: { reasonMinLength: APPEAL_REASON_MIN_LENGTH, reasonMaxLength: APPEAL_REASON_MAX_LENGTH },
  cursor: { maxEncodedLength: CURSOR_MAX_ENCODED_LENGTH },
  rankedFeed: { snapshotTtlMs: FEED_RANK_SNAPSHOT_TTL_MS },
  mediaVariantWidths: MEDIA_VARIANT_WIDTHS,
} as const;

/** The legal document version every account must have accepted. */
export const CLIENT_LEGAL = {
  version: LEGAL_VERSION,
  termsPath: "/terms",
  privacyPath: "/privacy",
} as const;
