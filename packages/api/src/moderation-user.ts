import { AppError } from "./errors.js";
import { sql } from "drizzle-orm";
import { user } from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";

import { moderationEmailRows, reporterEmailRows } from "./moderation-email.js";
import { canManageRole, roleAtLeast } from "./roles.js";
import type { UserRole } from "./roles.js";
import {
  lockUserState,
  withTransactionRetry,
  type LockedUserState,
  type PgTx,
} from "./transactions.js";

export type UserModerationArgs = {
  userId: string;
  actorId: string;
  actorRole: string;
  closeAppeals?: boolean;
  emailLocale?: "en" | "fr";
  actorGate?: "moderator" | "staff";
} & (
  | { operation: "suspend"; reason: string; durationSeconds: number }
  | { operation: "ban"; reason: string }
  | { operation: "unban"; note?: string; tolerateNotBanned?: boolean }
  | { operation: "role"; role: UserRole }
  | { operation: "restoreRole"; grantedRole: string; oldRole: string; note?: string }
);

type UserModerationDetails = {
  durationSeconds?: number;
  oldRole?: string;
  newRole?: string;
};

export interface UserModerationResult {
  target: { id: string; role: string | null; banned: boolean | null; banExpires: Date | null };
  actionId: string;
  changed: boolean;
  banExpires: Date | null;
  action: string | null;
}

/** Ban, suspend, unban or change one account's role, with its audit and notice. */
export async function moderateUserTx(
  tx: PgTx,
  args: UserModerationArgs,
  lockedUsers: Map<string, LockedUserState>,
): Promise<UserModerationResult> {
  const actor = lockedUsers.get(args.actorId);
  const target = lockedUsers.get(args.userId);
  if (!target) throw new AppError("NOT_FOUND", { message: "This account doesn't exist." });
  if (!actor) {
    throw new AppError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
  }
  // The locked row's role is the authority: a concurrent demotion must
  // close this actor's gate even though the session still says moderator.
  const actorRole = actor.role ?? "user";
  if (args.actorGate && !roleAtLeast(actorRole, args.actorGate)) {
    throw new AppError("FORBIDDEN");
  }
  const actionId = crypto.randomUUID();
  let action: string;
  let details: UserModerationDetails = {};

  // An absent sentence and a superseded grant are checked before the rank
  // guard, so the caller-facing answer is BAD_REQUEST/no-op, not FORBIDDEN.
  if (args.operation === "unban" && !target.banned) {
    if (args.tolerateNotBanned) {
      return {
        target: {
          id: target.id,
          role: target.role,
          banned: target.banned,
          banExpires: target.banExpires,
        },
        actionId,
        changed: false,
        banExpires: null,
        action: null,
      };
    }
    throw new AppError("BAD_REQUEST", {
      message: "This account isn't banned or suspended.",
    });
  }
  if (args.operation === "restoreRole" && (target.role ?? "user") !== args.grantedRole) {
    return {
      target: {
        id: target.id,
        role: target.role,
        banned: target.banned,
        banExpires: target.banExpires,
      },
      actionId,
      changed: false,
      banExpires: null,
      action: null,
    };
  }

  if (!canManageRole(actorRole, target.role ?? "user")) throw new AppError("FORBIDDEN");
  if (args.operation === "restoreRole" && !canManageRole(actorRole, args.oldRole)) {
    throw new AppError("FORBIDDEN");
  }
  if (
    args.operation === "role" &&
    roleAtLeast(args.role, "staff") &&
    !roleAtLeast(actorRole, "admin")
  ) {
    throw new AppError("FORBIDDEN");
  }

  if (args.operation === "suspend" || args.operation === "ban") {
    if (target.banned && target.banExpires === null) {
      throw new AppError("BAD_REQUEST", {
        message:
          args.operation === "suspend"
            ? "This account is permanently banned. Unban it before suspending."
            : "This account is already permanently banned.",
      });
    }
    if (args.operation === "suspend" && !roleAtLeast(actorRole, "staff")) {
      // A shorter sentence is the only refusal the batch can still earn.
      const timing = await tx.execute<{
        current: Date | string | null;
        next: Date | string;
      }>(sql`
            select ${user.banExpires} as current,
              date_trunc('milliseconds', clock_timestamp())
                + ${args.durationSeconds} * interval '1 second' as next
            from ${user} where ${user.id} = ${args.userId}`);
      const row = timing.rows[0];
      if (
        row &&
        target.banned &&
        row.current !== null &&
        new Date(row.current).getTime() > new Date(row.next).getTime()
      ) {
        throw new AppError("FORBIDDEN", { message: "Only staff can shorten a suspension." });
      }
    }
    action = args.operation === "suspend" ? "user_suspended" : "user_banned";
    details = args.operation === "suspend" ? { durationSeconds: args.durationSeconds } : {};
  } else if (args.operation === "unban") {
    action = target.banExpires === null ? "user_unbanned" : "user_unsuspended";
  } else if (args.operation === "role") {
    if ((target.role ?? "user") === args.role) {
      throw new AppError("BAD_REQUEST", {
        message: "This account already has that role.",
      });
    }
    action = "role_changed";
    details = { oldRole: target.role ?? "user", newRole: args.role };
  } else {
    action = "role_changed";
    details = { oldRole: target.role ?? "user", newRole: args.oldRole };
  }

  const family =
    args.operation === "role" || args.operation === "restoreRole"
      ? ["role_changed"]
      : ["user_suspended", "user_banned"];
  const finalRole =
    args.operation === "role" ? args.role : args.operation === "restoreRole" ? args.oldRole : null;
  const userSet =
    args.operation === "suspend"
      ? sql`banned = true, ban_reason = ${args.reason},
              ban_expires = (select created_at from inserted) + ${args.durationSeconds} * interval '1 second'`
      : args.operation === "ban"
        ? sql`banned = true, ban_reason = ${args.reason}, ban_expires = null`
        : args.operation === "unban"
          ? sql`banned = false, ban_reason = null, ban_expires = null`
          : sql`role = ${finalRole}`;
  const fallbackLocale = args.emailLocale ?? "en";
  // The console sanctions a sender from the message's case and an author after their post's,
  // and neither closes those reports: an open one is still why the person was looked at.
  const reported = sql`(exists (select 1 from reports)
    or exists (select 1 from report r join post p on p.id = r.target_id
      where r.target_type = 'post' and r.resolved_at is null and p.author_id = ${args.userId})
    or exists (select 1 from report r
      where r.target_type = 'message' and r.resolved_at is null
        and jsonb_path_exists(r.snapshot_json,
          '$.messages[*] ? (@.id == $reported && @.senderId == $sender)',
          jsonb_build_object('reported', r.snapshot_json -> 'reportedMessageId',
            'sender', ${args.userId}::text))))`;
  const emailContent =
    args.operation === "suspend"
      ? sql`jsonb_build_object('kind', 'user_suspended', 'reason', ${args.reason}::text,
              'expiresAt', floor(extract(epoch from ((select created_at from inserted)
                + ${args.durationSeconds} * interval '1 second')) * 1000)::bigint, 'reported', ${reported})`
      : args.operation === "ban"
        ? sql`jsonb_build_object('kind', 'user_banned', 'reason', ${args.reason}::text,
              'reported', ${reported})`
        : args.operation === "unban"
          ? sql`jsonb_build_object('kind', ${action === "user_unbanned" ? "user_unbanned" : "user_unsuspended"}::text)`
          : sql`jsonb_build_object('kind', 'role_changed', 'role', ${finalRole}::text, 'reason', null)`;

  const ctes: ReturnType<typeof sql>[] = [
    sql`inserted as (
          insert into moderation_action
            (id, action, actor_id, target_type, target_id, reason, note, details, created_at)
          values (${actionId}, ${action}, ${args.actorId}, 'user', ${args.userId},
            ${"reason" in args ? args.reason : null}, ${"note" in args ? (args.note ?? null) : null},
            ${JSON.stringify(details)}::jsonb, date_trunc('milliseconds', clock_timestamp()))
          returning id, created_at
        )`,
    sql`user_update as (
          update "user" set ${userSet}
          where id = ${args.userId} and exists (select 1 from inserted)
          returning ban_expires
        )`,
    sql`notice as (
          insert into notification (id, recipient_id, actor_id, type, action_id, created_at)
          select ${crypto.randomUUID()}, ${args.userId}, null, 'moderation', ${actionId},
            date_trunc('milliseconds', clock_timestamp())
          where exists (select 1 from inserted)
        )`,
  ];
  if (args.operation === "suspend" || args.operation === "ban") {
    ctes.push(sql`reports as (
          update report set resolved_at = date_trunc('milliseconds', clock_timestamp()),
            resolved_by = ${args.actorId}, resolved_outcome = 'actioned',
            resolution_note = ${args.reason}
          where target_type = 'user' and target_id = ${args.userId}
            and resolved_at is null and exists (select 1 from inserted)
          returning reporter_id
        )`);
    ctes.push(
      sql`reporter_mail as (${reporterEmailRows({
        sourceId: actionId,
        subjectId: args.userId,
        fallbackLocale,
      })})`,
    );
  }
  // After `reports`, which a sanction's notice reads.
  ctes.push(
    sql`mail as (${moderationEmailRows({
      sourceId: actionId,
      content: emailContent,
      fallbackLocale,
      recipients: sql`u.id = ${args.userId} and exists (select 1 from inserted)`,
    })})`,
  );
  if (args.closeAppeals) {
    ctes.push(sql`appeals as (
          update appeal set status = ${args.operation === "suspend" || args.operation === "ban" ? "superseded" : "reversed"}
          where status = 'open'
            and action_id in (select id from moderation_action
              where target_type = 'user' and target_id = ${args.userId}
                and action in (${sql.join(
                  family.map((code) => sql`${code}`),
                  sql`, `,
                )}))
        )`);
  }
  if (args.operation === "suspend" || args.operation === "ban") {
    ctes.push(sql`sessions as (
          delete from session where user_id = ${args.userId}
            and exists (select 1 from inserted)
        )`);
  }
  const updated = await tx.execute<{ ban_expires: Date | string | null }>(sql`
        with ${sql.join(ctes, sql`, `)}
        select ban_expires from user_update`);
  const banExpires =
    updated.rows[0]?.ban_expires == null ? null : new Date(updated.rows[0].ban_expires);
  if (args.operation === "suspend" && !banExpires) {
    throw new AppError("INTERNAL_SERVER_ERROR", {
      message: "Failed to set the suspension expiry.",
    });
  }

  return {
    target: {
      id: target.id,
      role: target.role,
      banned: target.banned,
      banExpires: target.banExpires,
    },
    actionId,
    changed: true,
    banExpires,
    action,
  };
}

/** Lock actor and target, then run the account write. */
export async function moderateUser(
  db: PgDatabase,
  args: UserModerationArgs,
): Promise<UserModerationResult> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await lockUserState(tx, [args.actorId, args.userId]);
      return moderateUserTx(tx, args, locked.byId);
    }),
  );
}
