import { ORPCError } from "@orpc/server";
import { USERNAME_MAX_LENGTH, USERNAME_MIN_LENGTH } from "@my-tuums/auth/rules";
import { z } from "zod";
import {
  CURSOR_MAX_ENCODED_LENGTH,
  FOLLOW_PAGE_SIZE,
  FOLLOW_PAGE_SIZE_MAX,
  IMAGE_KINDS,
} from "../../constants.js";
import { acceptImage, type ImageRejection } from "../../image.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import {
  cancelFollowRequest,
  followUser,
  rejectFollowRequest,
  unfollowUser,
} from "../follow-lifecycle.js";
import { removeProfileMedia, replaceProfileMedia, requireStorage } from "../profile-media.js";
import { guardedProtectedProcedure, rateLimit } from "../procedures.js";
import {
  acceptRequestAndReport,
  getProfileByUsername,
  listFollowers,
  listFollowing,
  listFollowRequests,
} from "../users.js";

/**
 * The `user` procedure group on Postgres: byUsername, uploadImage, removeImage,
 * follow, unfollow, followers, following and the follow-request inbox. The
 * input schemas, rate limits, checks and responses are D1's; only the
 * database work is Postgres.
 */

const usernameInput = z.string().trim().min(USERNAME_MIN_LENGTH).max(USERNAME_MAX_LENGTH);

/** The same refusal strings as D1 (`../users.ts`), mapped at the render boundary. */
const IMAGE_REJECTIONS = {
  type: "That image format isn't supported. Use a PNG, JPEG, WebP or GIF.",
  size: "That image is too large.",
  content: "That file doesn't look like an image.",
} satisfies Record<ImageRejection, string>;

export const userRouter = {
  /**
   * One user's public profile by handle, through the same privacy boundary and
   * redaction as D1. A blocked pair answers NOT_FOUND; a banned account
   * resolves to its stub with authored fields zeroed.
   */
  byUsername: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(z.object({ username: usernameInput }))
    .handler(({ input, context }) =>
      getProfileByUsername(context.db, { username: input.username, viewerId: context.user.id }),
    ),

  /** Replaces the caller's avatar or banner. */
  uploadImage: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.upload))
    .input(
      z.object({
        kind: z.enum(IMAGE_KINDS),
        original: z.instanceof(File),
        display: z.instanceof(File),
      }),
    )
    .handler(async ({ input, context }) => {
      const storage = requireStorage(context);

      const originalBytes = new Uint8Array(await input.original.arrayBuffer());
      const originalVerdict = acceptImage(
        originalBytes,
        input.original.type,
        input.kind,
        "original",
      );
      if (!originalVerdict.ok || !originalVerdict.type) {
        throw new ORPCError("BAD_REQUEST", {
          message: IMAGE_REJECTIONS[originalVerdict.reason ?? "type"],
        });
      }

      const displayBytes = new Uint8Array(await input.display.arrayBuffer());
      const displayVerdict = acceptImage(displayBytes, input.display.type, input.kind, "display");
      if (!displayVerdict.ok || !displayVerdict.type) {
        throw new ORPCError("BAD_REQUEST", {
          message: IMAGE_REJECTIONS[displayVerdict.reason ?? "type"],
        });
      }

      return replaceProfileMedia(context.db, storage, context.user.id, {
        kind: input.kind,
        displayBytes,
        displayType: displayVerdict.type,
        originalBytes,
        originalType: originalVerdict.type,
      });
    }),

  /** Clears one image slot and deletes both objects behind it, if they were ours. */
  removeImage: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.upload))
    .input(z.object({ kind: z.enum(IMAGE_KINDS) }))
    .handler(({ input, context }) => {
      const storage = requireStorage(context);
      return removeProfileMedia(context.db, storage, context.user.id, input.kind);
    }),

  /** Follows a user: an edge for a public account, a request for a private one. */
  follow: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ userId: z.string().min(1) }))
    .handler(({ input, context }) => followUser(context.db, context.user.id, input.userId)),

  /**
   * Unfollows a user. Deliberately not symmetric with `follow`'s self-check:
   * unfollowing yourself is a legitimate no-op.
   */
  unfollow: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.follow))
    .input(z.object({ userId: z.string().min(1) }))
    .handler(({ input, context }) => unfollowUser(context.db, context.user.id, input.userId)),

  /** Pages a user's followers, newest first. */
  followers: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        username: usernameInput,
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z.number().int().min(1).max(FOLLOW_PAGE_SIZE_MAX).default(FOLLOW_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) =>
      listFollowers(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** Pages the users a person follows, newest first. */
  following: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.read))
    .input(
      z.object({
        username: usernameInput,
        cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
        limit: z.number().int().min(1).max(FOLLOW_PAGE_SIZE_MAX).default(FOLLOW_PAGE_SIZE),
      }),
    )
    .handler(({ input, context }) =>
      listFollowing(context.db, { ...input, viewerId: context.user.id }),
    ),

  /** The follow-request inbox and its three writes. */
  followRequest: {
    /** Pages inbound follow requests, newest first; keyed on the viewer alone. */
    list: guardedProtectedProcedure
      .use(rateLimit(RATE_LIMITS.read))
      .input(
        z.object({
          cursor: z.string().max(CURSOR_MAX_ENCODED_LENGTH).optional(),
          limit: z.number().int().min(1).max(FOLLOW_PAGE_SIZE_MAX).default(FOLLOW_PAGE_SIZE),
        }),
      )
      .handler(({ input, context }) =>
        listFollowRequests(context.db, { ...input, viewerId: context.user.id }),
      ),

    /**
     * Accepts a pending request: the request becomes a follow edge, and the
     * target is notified they gained a follower. Idempotent.
     */
    accept: guardedProtectedProcedure
      .use(rateLimit(RATE_LIMITS.follow))
      .input(z.object({ requesterId: z.string().min(1) }))
      .handler(({ input, context }) =>
        acceptRequestAndReport(context.db, {
          requesterId: input.requesterId,
          targetId: context.user.id,
        }),
      ),

    /** Rejects a pending request; no edge and no notice. Idempotent. */
    reject: guardedProtectedProcedure
      .use(rateLimit(RATE_LIMITS.follow))
      .input(z.object({ requesterId: z.string().min(1) }))
      .handler(({ input, context }) =>
        rejectFollowRequest(context.db, context.user.id, input.requesterId),
      ),

    /** Withdraws the viewer's own outgoing request. Idempotent. */
    cancel: guardedProtectedProcedure
      .use(rateLimit(RATE_LIMITS.follow))
      .input(z.object({ targetId: z.string().min(1) }))
      .handler(({ input, context }) =>
        cancelFollowRequest(context.db, context.user.id, input.targetId),
      ),
  },
};
