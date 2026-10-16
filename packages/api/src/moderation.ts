import { and, asc, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { ORPCError } from "@orpc/server";
import { z } from "zod";
import type { Database } from "@my-tuums/db";
import {
  follow,
  followRequest,
  message,
  moderationAction,
  post,
  report,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import {
  LINK_CARD_URL_MAX_LENGTH,
  MODERATION_NOTE_MAX_LENGTH,
  POST_REPORT_REASONS,
  SEARCH_QUERY_MAX_LENGTH,
  SUSPENSION_MAX_SECONDS,
  SUSPENSION_MIN_SECONDS,
  USER_REPORT_REASONS,
} from "./constants.js";
import { createCursorCodec } from "./cursor.js";
import { purgeLinkCard } from "./link-card.js";
import { buildMessageReportSnapshot, messageParticipationExists } from "./message-report.js";
import { appealsRouter } from "./moderation-appeals.js";
import {
  banUser,
  removePost,
  restorePost,
  setRole,
  suspendUser,
  unbanUser,
} from "./moderation-actions.js";
import { noteInput, queueInput } from "./moderation-inputs.js";
import { queueRouter } from "./moderation-queue.js";
import { keysetPage } from "./pagination.js";
import { moderatorProcedure, protectedProcedure, rateLimit, staffProcedure } from "./procedures.js";
import { RATE_LIMITS } from "./rate-limit.js";
import { roleAtLeast, roleRank, USER_ROLES } from "./roles.js";
import { matchesUserQuery, userQueryRank } from "./search.js";
import { publicUserColumns } from "./users.js";
import { AuditDetails, AuditEntry, BlockedUser, StaffUserEntry, page } from "./outputs.js";

/**
 * The moderation router (issue #38): reports, blocks, the staff actions and
 * the audit log. The triage procedures (queue, case, resolve) live in
 * ./moderation-queue.ts and the two appeal procedures in
 * ./moderation-appeals.ts; this file assembles all three into
 * `moderationRouter` and holds the user-facing procedures and the actions.
 *
 * Every procedure is built from one of the role gates in procedures.ts plus
 * a rate tier from RATE_LIMITS — except `appealOpen`, the app's one public
 * surface (a suspended user cannot sign in; the HMAC token is the gate). It
 * is not unthrottled for that: it consumes its own budget on the `report`
 * tier, keyed on the capability the caller presented rather than on a
 * session (see `rateLimitCapability` in procedures.ts).
 */

/** Whether a block exists between two users in either direction. */
async function hasBlockBetween(db: Database, a: string, b: string): Promise<boolean> {
  const [row] = await db
    .select({ blockerId: userBlock.blockerId })
    .from(userBlock)
    .where(
      sql`(${userBlock.blockerId} = ${a} and ${userBlock.blockedId} = ${b})
           or (${userBlock.blockerId} = ${b} and ${userBlock.blockedId} = ${a})`,
    )
    .limit(1);
  return row !== undefined;
}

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
    // A message is content: it reports with the post reason set (every code
    // of which the report table's union check already accepts). The
    // account-shaped codes — impersonation, underage — belong to a user
    // report against the sender.
    reason: z.enum(POST_REPORT_REASONS),
  }),
]);

/**
 * The columns both roster surfaces project: the team list and the account
 * lookup that feeds it. One definition so a row picked out of a search
 * renders exactly like a row of the roster it is about to join.
 */
const rosterColumns = {
  id: user.id,
  name: user.name,
  username: user.username,
  displayUsername: user.displayUsername,
  image: user.image,
  role: user.role,
};

/**
 * How many accounts `searchUsers` returns. A picker, not a results page:
 * enough rows to disambiguate a common name, few enough that the answer to a
 * too-broad query is "type more", not a page to scroll. No cursor for the
 * same reason.
 */
const USER_LOOKUP_LIMIT = 10;

const suspensionInput = z.object({
  userId: z.string().min(1),
  reason: z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH),
  durationSeconds: z.number().int().min(SUSPENSION_MIN_SECONDS).max(SUSPENSION_MAX_SECONDS),
});

/** The purge input: the card's URL under the same scheme rule reads accept. */
const linkCardPurgeInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
  reason: z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH),
});

export const moderationRouter = {
  // The triage procedures (queue, case, resolve) and the two appeal
  // procedures live in their own files; the spreads assemble them here.
  ...queueRouter,
  ...appealsRouter,

  /**
   * Reports a post or a user for one of the stable reason codes.
   *
   * Idempotent per (reporter, target): a repeat report refreshes the row's
   * timestamp — an open case stays on top of the queue, a resolved one
   * reopens — while the FIRST reason is kept, so the reporter never has to
   * remember whether they already spoke up and moderators keep the reason
   * they saw first (the test suite pins that contract). Self-reports are
   * rejected, and user reports aimed across a block (either direction) are
   * rejected too — post reports across a block are allowed, because the
   * block hides the author from the viewer, not the evidence from the
   * moderators.
   */
  report: protectedProcedure
    .use(rateLimit(RATE_LIMITS.report))
    .input(reportInput)
    .output(z.object({ reported: z.boolean() }))
    .handler(async ({ input, context }) => {
      if (input.targetType === "user" && input.targetId === context.user.id) {
        throw new ORPCError("BAD_REQUEST", { message: "You can't report yourself." });
      }

      // A message report authorizes BEFORE it reads evidence (issue #408):
      // only a participant of the conversation can report one of its
      // messages, and every participation status counts — hiding the
      // conversation or blocking the sender must not stand in the way of
      // reporting the exchange that caused it. The snapshot then carries the
      // reported message plus its context window, the reporter's evidence,
      // immune to the sender later deleting the message.
      let messageSnapshotJson: string | null = null;
      if (input.targetType === "message") {
        const [mine] = await context.db
          .select({ id: message.id })
          .from(message)
          .where(and(eq(message.id, input.targetId), messageParticipationExists(context.user.id)))
          .limit(1);
        if (!mine) {
          throw new ORPCError("NOT_FOUND", {
            message: "The thing you reported doesn't exist.",
          });
        }
        const snapshot = await buildMessageReportSnapshot(context.db, input.targetId);
        if (!snapshot) {
          // The message vanished between the two reads; there is nothing left
          // to snapshot, so it reads as missing exactly like a deleted post.
          throw new ORPCError("NOT_FOUND", {
            message: "The thing you reported doesn't exist.",
          });
        }
        messageSnapshotJson = JSON.stringify(snapshot);
      }

      // A post report also snapshots the content it is raised against
      // (issue #264): the reason code says *why*, this says *what* — the
      // reporter's own evidence, immune to any later edit of the post. The
      // user branch selects a typed null so both sides share one shape.
      const [target] =
        input.targetType === "post"
          ? await context.db
              .select({ id: post.id, snapshotContent: post.content })
              .from(post)
              .where(eq(post.id, input.targetId))
              .limit(1)
          : input.targetType === "user"
            ? await context.db
                .select({ id: user.id, snapshotContent: sql<string | null>`null` })
                .from(user)
                .where(eq(user.id, input.targetId))
                .limit(1)
            : [{ id: input.targetId, snapshotContent: messageSnapshotJson }];
      if (!target)
        throw new ORPCError("NOT_FOUND", { message: "The thing you reported doesn't exist." });

      if (
        input.targetType === "user" &&
        (await hasBlockBetween(context.db, context.user.id, input.targetId))
      ) {
        throw new ORPCError("BAD_REQUEST", { message: "You can't report this user." });
      }

      await context.db
        .insert(report)
        .values({
          reporterId: context.user.id,
          targetType: input.targetType,
          targetId: input.targetId,
          reason: input.reason,
          snapshotContent: target.snapshotContent,
        })
        .onConflictDoUpdate({
          target: [report.reporterId, report.targetType, report.targetId],
          set: {
            resolvedAt: null,
            resolvedBy: null,
            resolvedOutcome: null,
            resolutionNote: null,
            // The snapshot refreshes with the clock on a repeat report: the
            // reporter is re-reporting what they now see, and the moderators
            // should judge that wording — the edit history keeps whatever it
            // replaced.
            snapshotContent: target.snapshotContent,
            // A repeat report refreshes the case's clock whether the row is
            // open or resolved (docs/product.md: "a repeat report refreshes
            // the row's timestamp without creating a new one"). `reason` is
            // deliberately NOT in the set: the first reason is the one the
            // moderators saw (moderation.int.test.ts pins "reason is fixed
            // at first report").
            createdAt: new Date(),
          },
        });

      return { reported: true };
    }),

  /**
   * Blocks a user. Silent by design — no email, no audit row, no likes
   * touched: it severs the follow edge in both directions and makes the two
   * invisible to each other (visibility.ts). Idempotent.
   */
  block: protectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .input(z.object({ userId: z.string().min(1) }))
    .output(z.object({ userId: z.string(), blocked: z.boolean() }))
    .handler(async ({ input, context }) => {
      if (input.userId === context.user.id) {
        throw new ORPCError("BAD_REQUEST", { message: "You can't block yourself." });
      }
      const [target] = await context.db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, input.userId))
        .limit(1);
      if (!target) throw new ORPCError("NOT_FOUND", { message: "This account doesn't exist." });

      // The block and both kinds of relationship sever commit together.
      // Follow writers must check blocks inside their own D1 batch, so no
      // follow can commit a stale permission check after this sever.
      await context.db.batch([
        context.db.delete(follow).where(
          sql`(${follow.followerId} = ${context.user.id} and ${follow.followingId} = ${input.userId})
            or (${follow.followerId} = ${input.userId} and ${follow.followingId} = ${context.user.id})`,
        ),
        context.db.delete(followRequest).where(
          sql`(${followRequest.requesterId} = ${context.user.id} and ${followRequest.targetId} = ${input.userId})
            or (${followRequest.requesterId} = ${input.userId} and ${followRequest.targetId} = ${context.user.id})`,
        ),
        context.db
          .insert(userBlock)
          .values({ blockerId: context.user.id, blockedId: input.userId })
          .onConflictDoNothing(),
      ]);

      return { userId: input.userId, blocked: true };
    }),

  /** Unblocks a user. Silent and idempotent, like the block. */
  unblock: protectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .input(z.object({ userId: z.string().min(1) }))
    .output(z.object({ userId: z.string(), blocked: z.boolean() }))
    .handler(async ({ input, context }) => {
      const [target] = await context.db
        .select({ id: user.id })
        .from(user)
        .where(eq(user.id, input.userId))
        .limit(1);
      if (!target) throw new ORPCError("NOT_FOUND", { message: "This account doesn't exist." });

      await context.db
        .delete(userBlock)
        .where(
          sql`${userBlock.blockerId} = ${context.user.id} and ${userBlock.blockedId} = ${input.userId}`,
        );

      return { userId: input.userId, blocked: false };
    }),

  /**
   * The viewer's blocked users, newest block first — the settings page's
   * "Blocked users" list. Deliberately not paginated: unlike every feed, the
   * list is personal, bounded by the block rate tier, and read in full on a
   * single settings screen — a keyset cursor would buy nothing here.
   */
  listBlocked: protectedProcedure
    .use(rateLimit(RATE_LIMITS.block))
    .output(z.object({ items: z.array(BlockedUser) }))
    .handler(async ({ context }) => {
      const rows = await context.db
        .select({
          ...publicUserColumns,
          blockedAt: userBlock.createdAt,
        })
        .from(userBlock)
        .innerJoin(user, eq(user.id, userBlock.blockedId))
        .where(eq(userBlock.blockerId, context.user.id))
        .orderBy(desc(userBlock.createdAt), desc(userBlock.blockedId));
      return { items: rows };
    }),

  /**
   * Removes a post: tombstones it (feeds keep showing a bare stub), stamps
   * its open reports actioned, logs `post_removed`, and emails the author
   * quoting their post and linking the appeal.
   */
  removePost: moderatorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(
      z.object({
        postId: z.uuid(),
        reason: z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH),
      }),
    )
    .output(z.object({ postId: z.string(), removed: z.boolean() }))
    .handler(async ({ input, context }) => {
      // The effect commits the tombstone + stamps + audit row, then the
      // author is emailed — a failed send must not roll the removal back.
      await removePost(context, {
        postId: input.postId,
        actorId: context.user.id,
        reason: input.reason,
      });
      return { postId: input.postId, removed: true };
    }),

  /** Restores a removed post: clears the tombstone, logs `post_restored`, emails the author. */
  restorePost: moderatorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ postId: z.uuid(), note: noteInput }))
    .output(z.object({ postId: z.string(), restored: z.boolean() }))
    .handler(async ({ input, context }) => {
      // The effect commits the tombstone clear + audit row, then the author
      // is emailed — and an already-restored post (a race with the appeal
      // overturn) owes no email: nothing happened.
      await restorePost(context, {
        postId: input.postId,
        actorId: context.user.id,
        note: input.note,
      });
      return { postId: input.postId, restored: true };
    }),

  /**
   * Purges a link preview card — the staff lever for a hostile unfurl. A
   * card is shared by every post carrying the URL, so a phishing or NSFW
   * preview is one viewer-wide object; purging nulls the row, removes the
   * stored lead image, and makes the URL never unfurl again. The actor and
   * reason are recorded on the row — the audit trail `moderation_action`
   * cannot carry, its targets being post- and user-shaped by schema.
   */
  purgeLinkCard: moderatorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(linkCardPurgeInput)
    .output(z.object({ url: z.string(), purged: z.boolean() }))
    .handler(async ({ input, context }) => {
      await purgeLinkCard(context, {
        url: input.url,
        actorId: context.user.id,
        reason: input.reason,
      });
      return { url: input.url, purged: true };
    }),

  /**
   * Suspends a user for a bounded time: bans the account with an expiry,
   * deletes every session (the account locks immediately), stamps open
   * user-target reports actioned, logs `user_suspended`, emails with the
   * expiry and the appeal link. Re-suspending an already-suspended account
   * just extends the clock. A permanently banned account (no expiry) is
   * refused instead: the suspension would replace that sentence with a
   * lapsing one, silently undoing a staff decision.
   */
  suspendUser: moderatorProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(suspensionInput)
    .output(z.object({ userId: z.string(), suspended: z.boolean(), banExpires: z.date() }))
    .handler(async ({ input, context }) => {
      // The effect commits the ban + session sweep + stamps + audit row,
      // then the user is emailed with the stored expiry.
      const banExpires = await suspendUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        reason: input.reason,
        durationSeconds: input.durationSeconds,
      });
      return { userId: input.userId, suspended: true, banExpires };
    }),

  /** Bans a user permanently — a suspension without an expiry. Same shape, staff+ gate. */
  banUser: staffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(
      z.object({
        userId: z.string().min(1),
        reason: z.string().trim().min(1).max(MODERATION_NOTE_MAX_LENGTH),
      }),
    )
    .output(z.object({ userId: z.string(), banned: z.boolean() }))
    .handler(async ({ input, context }) => {
      // The effect commits the ban + session sweep + stamps + audit row,
      // then the user is emailed.
      await banUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        reason: input.reason,
      });
      return { userId: input.userId, banned: true };
    }),

  /** Unbans or unsuspends a user — the code follows the expiry read (a clock running = suspension). */
  unbanUser: staffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ userId: z.string().min(1), note: noteInput }))
    .output(z.object({ userId: z.string(), unbanned: z.boolean() }))
    .handler(async ({ input, context }) => {
      // The rank guard lives in the effect (shared with the appeal
      // overturn), so no inverse path can skip it: lifting a sentence is as
      // restricted as imposing one. Strict by default — an account that
      // isn't banned is the caller-facing error; the appeal path passes
      // `tolerateNotBanned` instead.
      await unbanUser(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        note: input.note,
      });
      // The effect commits the clear + audit row, then the user is emailed
      // with the copy matching the sentence that was lifted.
      return { userId: input.userId, unbanned: true };
    }),

  /**
   * Changes a user's role, logging the swing and emailing them.
   *
   * The staff gate admits staff+; granting staff or admin is then still
   * admin-only, checked here because oRPC cannot vary the gate by input at
   * build time. The rank guard stops everyone from touching someone at or
   * above their own rank.
   */
  setRole: staffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(z.object({ userId: z.string().min(1), role: z.enum(USER_ROLES) }))
    .output(z.object({ userId: z.string(), role: z.enum(USER_ROLES) }))
    .handler(async ({ input, context }) => {
      if (
        roleRank(input.role) >= roleRank("staff") &&
        !roleAtLeast(context.user.role ?? "user", "admin")
      ) {
        throw new ORPCError("FORBIDDEN");
      }

      // The effect commits the role write + audit row, then the user is
      // emailed.
      await setRole(context, {
        userId: input.userId,
        actorId: context.user.id,
        actorRole: context.user.role ?? "user",
        role: input.role,
      });
      return { userId: input.userId, role: input.role };
    }),

  /** The moderation team: every account holding a role, ranked then by name. */
  team: staffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .output(z.object({ items: z.array(StaffUserEntry) }))
    .handler(async ({ context }) => {
      const rows = await context.db
        .select(rosterColumns)
        .from(user)
        .where(sql`${user.role} in ('moderator', 'staff', 'admin')`)
        .orderBy(
          sql`case ${user.role} when 'admin' then 0 when 'staff' then 1 else 2 end`,
          asc(user.name),
        );
      return { items: rows };
    }),

  /**
   * Finds accounts by handle or name — how staff reach someone the roster
   * does not list.
   *
   * `team` only returns accounts that already hold a role, so before this
   * there was no way to target a plain `user` for a promotion at all: the
   * only path into the hierarchy was the `db:promote` script (issue #145).
   * Demotion goes on working off the roster; this is the other half.
   *
   * Rows carry `role`, which `publicUserColumns` deliberately withholds from
   * every public surface. That is the same trade `team` already makes: this
   * is staff-gated, and the caller cannot decide whether it may manage an
   * account without knowing the rank it holds.
   *
   * No visibility filter, unlike `search.users`: a moderation surface has to
   * reach a banned account, and hiding someone the viewer happens to have
   * blocked would hide them from the person whose job is to act on them.
   *
   * The `search` tier rather than `moderate`, because this is what the tier
   * is for — a text scan fired by a debounced field. Spending the
   * moderation budget on keystrokes would lock the viewer out of the queue
   * they came to work.
   */
  searchUsers: staffProcedure
    .use(rateLimit(RATE_LIMITS.search))
    .input(z.object({ q: z.string().trim().min(1).max(SEARCH_QUERY_MAX_LENGTH) }))
    .output(z.object({ items: z.array(StaffUserEntry) }))
    .handler(async ({ input, context }) => {
      const rows = await context.db
        .select(rosterColumns)
        .from(user)
        .where(matchesUserQuery(input.q))
        // Exact handle first, then other handle prefixes, then name-only
        // matches; alphabetical order breaks ties within each rank.
        .orderBy(userQueryRank(input.q), asc(user.name))
        .limit(USER_LOOKUP_LIMIT);
      return { items: rows };
    }),

  /** The audit log: every moderation action, newest first, keyset-paginated. */
  auditLog: staffProcedure
    .use(rateLimit(RATE_LIMITS.moderate))
    .input(queueInput)
    .output(page(AuditEntry))
    .handler(async ({ input, context }) => {
      const selection = {
        id: moderationAction.id,
        action: moderationAction.action,
        actorId: moderationAction.actorId,
        targetType: moderationAction.targetType,
        targetPostId: moderationAction.targetPostId,
        targetUserId: moderationAction.targetUserId,
        reason: moderationAction.reason,
        note: moderationAction.note,
        details: moderationAction.details,
        createdAt: moderationAction.createdAt,
        actor: {
          id: actorTable.id,
          name: actorTable.name,
          username: actorTable.username,
          displayUsername: actorTable.displayUsername,
          image: actorTable.image,
        },
        targetUser: {
          id: targetUserTable.id,
          name: targetUserTable.name,
          username: targetUserTable.username,
          displayUsername: targetUserTable.displayUsername,
          image: targetUserTable.image,
        },
      };
      const entries = await keysetPage({
        codec: auditCursor,
        cursor: input.cursor,
        limit: input.limit,
        selection,
        createdAt: moderationAction.createdAt,
        createdAtField: "createdAt",
        id: moderationAction.id,
        idField: "id",
        fetchPage: (cursorFilter) =>
          context.db
            .select(selection)
            .from(moderationAction)
            .leftJoin(actorTable, eq(actorTable.id, moderationAction.actorId))
            .leftJoin(targetUserTable, eq(targetUserTable.id, moderationAction.targetUserId))
            .where(cursorFilter)
            .orderBy(desc(moderationAction.createdAt), desc(moderationAction.id))
            .limit(input.limit + 1),
      });
      // The JSON column decodes to `unknown`; publish it only once it is an object.
      return {
        ...entries,
        items: entries.items.map((entry) => ({
          ...entry,
          details: AuditDetails.parse(entry.details),
        })),
      };
    }),
};

/** Opaque keyset cursor for the audit log, tie-broken on the action id (uuid). */
const auditCursor = createCursorCodec(z.uuid());

/** The `user` table joined twice for the audit log's actor and target summaries. */
const actorTable = alias(user, "actor");
const targetUserTable = alias(user, "target_user");
