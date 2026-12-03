import { ORPCError } from "@orpc/server";
import { sql } from "drizzle-orm";
import { user } from "@my-tuums/db/pg/schema";
import type { PgDatabase } from "@my-tuums/db/pg";

import { canManageRole, roleAtLeast } from "../roles.js";
import type { UserRole } from "../roles.js";
import { lockUserState, withTransactionRetry } from "./transactions.js";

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
  | { operation: "restoreRole"; grantedRole: string; oldRole: string }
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
export async function moderateUser(
  db: PgDatabase,
  args: UserModerationArgs,
): Promise<UserModerationResult> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const locked = await lockUserState(tx, [args.actorId, args.userId]);
      const actor = locked.byId.get(args.actorId);
      const target = locked.byId.get(args.userId);
      if (!target) throw new ORPCError("NOT_FOUND", { message: "This account doesn't exist." });
      if (!actor) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", { message: "Internal server error." });
      }
      // The locked row's role is the authority: a concurrent demotion must
      // close this actor's gate even though the session still says moderator.
      const actorRole = actor.role ?? "user";
      if (args.actorGate && !roleAtLeast(actorRole, args.actorGate)) {
        throw new ORPCError("FORBIDDEN");
      }
      const actionId = crypto.randomUUID();
      let action: string;
      let details: UserModerationDetails = {};

      // D1 checks an absent sentence and a superseded grant before the rank
      // guard, so its caller-facing answer is BAD_REQUEST/no-op, not FORBIDDEN.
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
        throw new ORPCError("BAD_REQUEST", {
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

      if (!canManageRole(actorRole, target.role ?? "user")) throw new ORPCError("FORBIDDEN");
      if (args.operation === "restoreRole" && !canManageRole(actorRole, args.oldRole)) {
        throw new ORPCError("FORBIDDEN");
      }
      if (
        args.operation === "role" &&
        roleAtLeast(args.role, "staff") &&
        !roleAtLeast(actorRole, "admin")
      ) {
        throw new ORPCError("FORBIDDEN");
      }

      if (args.operation === "suspend" || args.operation === "ban") {
        if (target.banned && target.banExpires === null) {
          throw new ORPCError("BAD_REQUEST", {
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
            throw new ORPCError("FORBIDDEN", { message: "Only staff can shorten a suspension." });
          }
        }
        action = args.operation === "suspend" ? "user_suspended" : "user_banned";
        details = args.operation === "suspend" ? { durationSeconds: args.durationSeconds } : {};
      } else if (args.operation === "unban") {
        action = target.banExpires === null ? "user_unbanned" : "user_unsuspended";
      } else if (args.operation === "role") {
        if ((target.role ?? "user") === args.role) {
          throw new ORPCError("BAD_REQUEST", {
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
        args.operation === "role"
          ? args.role
          : args.operation === "restoreRole"
            ? args.oldRole
            : null;
      const userSet =
        args.operation === "suspend"
          ? sql`banned = true, ban_reason = ${args.reason},
              ban_expires = (select created_at from inserted) + ${args.durationSeconds} * interval '1 second'`
          : args.operation === "ban"
            ? sql`banned = true, ban_reason = ${args.reason}, ban_expires = null`
            : args.operation === "unban"
              ? sql`banned = false, ban_reason = null, ban_expires = null`
              : sql`role = ${finalRole}`;
      const emailContent =
        args.operation === "suspend"
          ? sql`jsonb_build_object('kind', 'user_suspended', 'reason', ${args.reason}::text,
              'expiresAt', floor(extract(epoch from ((select created_at from inserted)
                + ${args.durationSeconds} * interval '1 second')) * 1000)::bigint)`
          : args.operation === "ban"
            ? sql`jsonb_build_object('kind', 'user_banned', 'reason', ${args.reason}::text)`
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
        sql`appeals as (
          update appeal set status = ${args.operation === "suspend" || args.operation === "ban" ? "superseded" : "reversed"}
          where status = 'open'
            and action_id in (select id from moderation_action
              where target_type = 'user' and target_id = ${args.userId}
                and action in (${sql.join(
                  family.map((code) => sql`${code}`),
                  sql`, `,
                )}))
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
          from "user" u where u.id = ${args.userId} and exists (select 1 from inserted)
        )`,
      ];
      if (args.operation === "suspend" || args.operation === "ban") {
        ctes.push(sql`sessions as (
          delete from session where user_id = ${args.userId}
            and exists (select 1 from inserted)
        )`);
        ctes.push(sql`reports as (
          update report set resolved_at = date_trunc('milliseconds', clock_timestamp()),
            resolved_by = ${args.actorId}, resolved_outcome = 'actioned',
            resolution_note = ${args.reason}
          where target_type = 'user' and target_id = ${args.userId}
            and resolved_at is null and exists (select 1 from inserted)
        )`);
      }
      const updated = await tx.execute<{ ban_expires: Date | string | null }>(sql`
        with ${sql.join(ctes, sql`, `)}
        select ban_expires from user_update`);
      const banExpires =
        updated.rows[0]?.ban_expires == null ? null : new Date(updated.rows[0].ban_expires);
      if (args.operation === "suspend" && !banExpires) {
        throw new ORPCError("INTERNAL_SERVER_ERROR", {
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
    }),
  );
}
