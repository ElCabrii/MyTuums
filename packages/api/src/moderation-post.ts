import { AppError } from "./errors.js";
import { and, eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { appeal, moderationAction, post } from "@my-tuums/db/schema";
import { canManageRole, roleAtLeast } from "./roles.js";
import {
  lockUserState,
  withTransactionRetry,
  type LockedUserState,
  type PgTx,
} from "./transactions.js";

export const POST_AUTHOR_DELETED_MESSAGE =
  "This post was deleted by its author and can no longer be moderated.";

export type PostModerationArgs = {
  postId: string;
  actorId: string;
  actorRole: string;
  closeAppeals?: boolean;
  emailLocale?: "en" | "fr";
  actorGate?: "moderator";
} & (
  | { operation: "remove"; reason: string; note?: never }
  | { operation: "restore"; note?: string; reason?: never }
);

export interface PostModerationResult {
  postId: string;
  authorId: string;
  actionId: string;
  content: string;
  attachmentCount: number;
  changed: boolean;
}

/**
 * Withdraw open appeals against removals of a post its author has deleted.
 * This commits on its own so the caller's refusal cannot roll it back.
 */
export async function withdrawDeletedPostAppeals(db: PgDatabase, postId: string) {
  await db
    .update(appeal)
    .set({ status: "withdrawn" })
    .where(
      and(
        eq(appeal.status, "open"),
        sql`${appeal.actionId} in (select ${moderationAction.id} from ${moderationAction}
          where ${moderationAction.targetType} = 'post'
            and ${moderationAction.targetId} = ${postId}
            and ${moderationAction.action} = 'post_removed')`,
        sql`exists (select 1 from ${post}
          where ${post.id} = ${postId} and ${post.deletedAt} is not null)`,
      ),
    );
}

/** D1's guard: the withdrawal commits, then the refusal. */
export async function refuseIfAuthorDeleted(db: PgDatabase, postId: string) {
  const [row] = await db
    .select({ deletedAt: post.deletedAt })
    .from(post)
    .where(eq(post.id, postId))
    .limit(1);
  if (!row?.deletedAt) return;
  await withdrawDeletedPostAppeals(db, postId);
  throw new AppError("BAD_REQUEST", { message: POST_AUTHOR_DELETED_MESSAGE });
}

/** Remove or restore one post, its audit, notice, email, reports and appeals. */
export async function moderatePostTx(
  tx: PgTx,
  args: PostModerationArgs,
  lockedUsers: Map<string, LockedUserState>,
): Promise<PostModerationResult> {
  // State is built inside the retry; the author is read before the lock
  // only to know whom to lock, and re-read under the post lock below.
  const [pre] = await tx
    .select({ authorId: post.authorId })
    .from(post)
    .where(eq(post.id, args.postId))
    .limit(1);
  if (!pre) throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
  const actor = lockedUsers.get(args.actorId);
  if (!actor) {
    throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
  }
  // The locked row decides: a demotion that just committed must count.
  const actorRole = actor.role ?? "user";
  if (args.actorGate && !roleAtLeast(actorRole, args.actorGate)) {
    throw new AppError("FORBIDDEN");
  }
  // One locked statement carries the attachment count too: a separate count
  // costs a trip the moderation budget does not have.
  const lockedTarget = await tx.execute<{
    author_id: string | null;
    content: string;
    removed_at: Date | null;
    deleted_at: Date | null;
    attachment_count: number;
  }>(sql`
    select author_id, content, removed_at, deleted_at,
      (select count(*)::int from post_attachment where post_id = ${args.postId})
        as attachment_count
    from post where id = ${args.postId} for no key update`);
  const lockedRow = lockedTarget.rows[0];
  if (!lockedRow) throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
  const target = {
    authorId: lockedRow.author_id,
    content: lockedRow.content,
    removedAt: lockedRow.removed_at,
    deletedAt: lockedRow.deleted_at,
  };
  const attachmentCount = lockedRow.attachment_count;
  // An account tombstone (`author_id` null) always carries `deleted_at`, but the
  // type, not the check order, is what keeps a null author out of the code below.
  if (target.deletedAt || target.authorId === null) {
    throw new AppError("BAD_REQUEST", { message: POST_AUTHOR_DELETED_MESSAGE });
  }
  if (target.authorId === args.actorId) {
    throw new AppError("FORBIDDEN", { message: "You can't moderate your own post." });
  }
  const author = lockedUsers.get(target.authorId);
  if (!canManageRole(actorRole, author?.role ?? "user")) {
    throw new AppError("FORBIDDEN");
  }
  if (args.operation === "remove" && target.removedAt) {
    throw new AppError("BAD_REQUEST", { message: "This post is already removed." });
  }
  const changed = args.operation === "remove" || target.removedAt !== null;

  const actionId = crypto.randomUUID();
  if (!changed) {
    if (args.closeAppeals) {
      await tx
        .update(appeal)
        .set({ status: "reversed" })
        .where(
          and(
            eq(appeal.status, "open"),
            sql`${appeal.actionId} in (select ${moderationAction.id} from ${moderationAction}
                  where ${moderationAction.targetType} = 'post'
                    and ${moderationAction.targetId} = ${args.postId}
                    and ${moderationAction.action} = 'post_removed')`,
          ),
        );
    }
    return {
      postId: args.postId,
      authorId: target.authorId,
      actionId,
      content: target.content,
      attachmentCount,
      changed: false,
    };
  }

  const emailContent =
    args.operation === "remove"
      ? sql`jsonb_build_object('kind', 'post_removed', 'postText', ${target.content}::text,
              'attachmentCount', ${attachmentCount}::integer, 'reason', ${args.reason}::text)`
      : sql`jsonb_build_object('kind', 'post_restored')`;
  const ctes: ReturnType<typeof sql>[] = [
    sql`inserted as (
          insert into moderation_action
            (id, action, actor_id, target_type, target_id, reason, note, details, created_at)
          values (${actionId}, ${args.operation === "remove" ? "post_removed" : "post_restored"},
            ${args.actorId}, 'post', ${args.postId}, ${args.reason ?? null},
            ${args.note ?? null}, '{}'::jsonb, date_trunc('milliseconds', clock_timestamp()))
          returning id, created_at
        )`,
    sql`post_update as (
          update post set ${
            args.operation === "remove"
              ? sql`removed_at = (select created_at from inserted),
                  removed_by = ${args.actorId}, removed_reason = ${args.reason}`
              : sql`removed_at = null, removed_by = null, removed_reason = null`
          }
          where id = ${args.postId} and exists (select 1 from inserted)
        )`,
    sql`notice as (
          insert into notification (id, recipient_id, actor_id, type, action_id, created_at)
          select ${crypto.randomUUID()}, ${target.authorId}, null, 'moderation', ${actionId},
            date_trunc('milliseconds', clock_timestamp())
          where exists (select 1 from inserted)
        )`,
    sql`mail as (
          insert into moderation_email
            (id, source_id, user_id, locale, content, attempts, next_attempt_at,
             lease_id, lease_until, failed_at, created_at, expires_at)
          select gen_random_uuid()::text, ${actionId}, u.id,
            case when u.locale_preference in ('en', 'fr') then u.locale_preference
              else ${args.emailLocale ?? "en"} end,
            ${emailContent}, 0, date_trunc('milliseconds', clock_timestamp()), null, null, null,
            date_trunc('milliseconds', clock_timestamp()),
            date_trunc('milliseconds', clock_timestamp()) + interval '1 day'
          from "user" u where u.id = ${target.authorId} and exists (select 1 from inserted)
        )`,
  ];
  if (args.closeAppeals) {
    ctes.push(sql`appeals as (
          update appeal set status = ${args.operation === "remove" ? "superseded" : "reversed"}
          where status = 'open'
            and action_id in (select id from moderation_action
              where target_type = 'post' and target_id = ${args.postId}
                and action = 'post_removed')
        )`);
  }
  if (args.operation === "remove") {
    ctes.push(sql`reports as (
          update report set resolved_at = date_trunc('milliseconds', clock_timestamp()),
            resolved_by = ${args.actorId}, resolved_outcome = 'actioned',
            resolution_note = ${args.reason}
          where target_type = 'post' and target_id = ${args.postId}
            and resolved_at is null and exists (select 1 from inserted)
        )`);
  }
  await tx.execute(sql`with ${sql.join(ctes, sql`, `)} select 1`);
  return {
    postId: args.postId,
    authorId: target.authorId,
    actionId,
    content: target.content,
    attachmentCount,
    changed,
  };
}

/** Lock actor and author, then run the post write. */
export async function moderatePost(
  db: PgDatabase,
  args: PostModerationArgs,
): Promise<PostModerationResult> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const [pre] = await tx
        .select({ authorId: post.authorId })
        .from(post)
        .where(eq(post.id, args.postId))
        .limit(1);
      // An account tombstone has no author and nothing left to moderate.
      if (!pre?.authorId) throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
      const locked = await lockUserState(tx, [args.actorId, pre.authorId]);
      return moderatePostTx(tx, args, locked.byId);
    }),
  );
}
