import { ORPCError } from "@orpc/server";
import { z } from "zod";
import {
  LINK_CARD_URL_MAX_LENGTH,
  MODERATION_NOTE_MAX_LENGTH,
  POST_REPORT_REASONS,
  SEARCH_QUERY_MAX_LENGTH,
  SUSPENSION_MAX_SECONDS,
  SUSPENSION_MIN_SECONDS,
  USER_REPORT_REASONS,
} from "../../constants.js";
import { noteInput, queueInput } from "../../moderation-inputs.js";
import { RATE_LIMITS } from "../../rate-limit.js";
import { roleAtLeast, roleRank, USER_ROLES } from "../../roles.js";
import { textInput } from "../../text-input.js";
import {
  banUser,
  removePost,
  restorePost,
  setRole,
  suspendUser,
  unbanUser,
} from "../moderation-actions.js";
import {
  blockUser,
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  purgeLinkCard,
  reportContent,
  searchModerationUsers,
  unblockUser,
} from "../moderation.js";
import { appealsRouter } from "./moderation-appeals.js";
import { queueRouter } from "./moderation-queue.js";
import {
  guardedModeratorProcedure,
  guardedProtectedProcedure,
  rateLimit,
  guardedStaffProcedure,
  staffProcedure,
} from "../procedures.js";

/**
 * The user-facing half of the moderation router on Postgres: reports, blocks,
 * the staff actions and the audit log. The triage and appeal procedures join
 * from their own files. Inputs and gates are D1's; the database work is the
 * Postgres layer.
 */

const reportInput = z.discriminatedUnion("targetType", [
  z.object({
    targetType: z.literal("post"),
    targetId: z.uuid(),
    reason: z.enum(POST_REPORT_REASONS),
  }),
  z.object({
    targetType: z.literal("user"),
    targetId: z.string().min(1),
    reason: z.enum(USER_REPORT_REASONS),
  }),
  z.object({
    targetType: z.literal("message"),
    targetId: z.uuid(),
    reason: z.enum(POST_REPORT_REASONS),
  }),
]);

const suspensionInput = z.object({
  userId: z.string().min(1),
  reason: textInput(z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH)),
  durationSeconds: z.number().int().min(SUSPENSION_MIN_SECONDS).max(SUSPENSION_MAX_SECONDS),
});

const linkCardPurgeInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
  reason: textInput(z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH)),
});

export const moderationRouter = {
  ...queueRouter,
  ...appealsRouter,

  /** Reports a post, user or message; idempotent per reporter and target. */
  report: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.report))
    .input(reportInput)
    .handler(({ input, context }) =>
      reportContent(context.db, {
        reporterId: context.user.id,
        targetType: input.targetType,
        targetId: input.targetId,
        reason: input.reason,
      }),
    ),

  /** Blocks a user: severs the follow edge in both directions, silently. */
  block: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .input(z.object({ userId: z.string().min(1) }))
    .handler(({ input, context }) => blockUser(context.db, context.user.id, input.userId)),

  /** Unblocks a user. Silent and idempotent, like the block. */
  unblock: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .input(z.object({ userId: z.string().min(1) }))
    .handler(({ input, context }) => unblockUser(context.db, context.user.id, input.userId)),

  /** The viewer's blocked users, newest block first. */
  listBlocked: guardedProtectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .handler(({ context }) => listBlockedUsers(context.db, context.user.id)),

  /** Removes a post: tombstone, report stamps, audit row, then the email. */
  removePost: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(
      z.object({
        postId: z.uuid(),
        reason: textInput(z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH)),
      }),
    )
    .handler(async ({ input, context }) => {
      await removePost(context, {
        postId: input.postId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        reason: input.reason,
      });
      return { postId: input.postId, removed: true };
    }),

  /** Restores a removed post, then emails the author if anything changed. */
  restorePost: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ postId: z.uuid(), note: noteInput }))
    .handler(async ({ input, context }) => {
      await restorePost(context, {
        postId: input.postId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        note: input.note,
      });
      return { postId: input.postId, restored: true };
    }),

  /** Purges a link preview card — the staff lever for a hostile unfurl. */
  purgeLinkCard: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(linkCardPurgeInput)
    .handler(async ({ input, context }) => {
      await purgeLinkCard(context.db, context.storage, {
        url: input.url,
        actorId: context.user.id,
        reason: input.reason,
      });
      return { url: input.url, purged: true };
    }),

  /** Suspends a user for a bounded time, then emails with the stored expiry. */
  suspendUser: guardedModeratorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(suspensionInput)
    .handler(async ({ input, context }) => {
      const banExpires = await suspendUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        reason: input.reason,
        durationSeconds: input.durationSeconds,
      });
      return { userId: input.userId, suspended: true, banExpires };
    }),

  /** Bans a user permanently — a suspension without an expiry. Staff+ gate. */
  banUser: guardedStaffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(
      z.object({
        userId: z.string().min(1),
        reason: textInput(z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH)),
      }),
    )
    .handler(async ({ input, context }) => {
      await banUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        reason: input.reason,
      });
      return { userId: input.userId, banned: true };
    }),

  /** Unbans or unsuspends a user; the rank guard lives in the effect. */
  unbanUser: guardedStaffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ userId: z.string().min(1), note: noteInput }))
    .handler(async ({ input, context }) => {
      await unbanUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        note: input.note,
      });
      return { userId: input.userId, unbanned: true };
    }),

  /** Changes a user's role; granting staff or admin stays admin-only. */
  setRole: guardedStaffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ userId: z.string().min(1), role: z.enum(USER_ROLES) }))
    .handler(async ({ input, context }) => {
      if (
        roleRank(input.role) >= roleRank("staff") &&
        !roleAtLeast(context.user.role ?? "user", "admin")
      ) {
        throw new ORPCError("FORBIDDEN");
      }
      await setRole(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        role: input.role,
      });
      return { userId: input.userId, role: input.role };
    }),

  /** The moderation team: every account holding a role, ranked then by name. */
  team: guardedStaffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .handler(({ context }) => listModerationTeam(context.db, context.user.id)),

  /** Finds accounts by handle or name for staff, banned accounts included. */
  searchUsers: staffProcedure
    .use(rateLimit(RATE_LIMITS.search))
    .input(z.object({ q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH) }))
    .handler(({ input, context }) => searchModerationUsers(context.db, input.q, context.user.id)),

  /** The audit log: every moderation action, newest first, keyset-paginated. */
  auditLog: guardedStaffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(queueInput)
    .handler(({ input, context }) =>
      listAuditLog(context.db, { ...input, viewerId: context.user.id }),
    ),
};
