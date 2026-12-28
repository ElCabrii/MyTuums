import { sql } from "drizzle-orm";
import { ACCOUNT_DELETION_GRACE_DAYS, ACCOUNT_DELETION_REMINDER_DAYS } from "@my-tuums/auth/rules";
import type { PgDatabase } from "@my-tuums/db";
import { ACCOUNT_DELETION_EMAIL_PREFIX } from "@my-tuums/db/account-deletion";
import { AppError } from "./errors.js";
import { lockUsers, withTransactionRetry } from "./transactions.js";

/**
 * Self-service account deletion with a grace period (owner decision,
 * 2026-12-19; docs/product.md "Account deletion"):
 *
 *   request -> deactivated at once (sessions revoked, hidden everywhere)
 *   sign in during the grace period -> cancelled, everything restored
 *   purge   -> the maintenance Workflow hard-deletes the user row; the
 *              existing cascades and cleanup intents remove or retain
 *              everything else exactly as an admin deletion always did.
 */

const clock = sql`date_trunc('milliseconds', clock_timestamp())`;

export interface DeletionState {
  requestedAt: Date;
  scheduledFor: Date;
}

/**
 * Deactivates the account and schedules its purge. Repeating the request while
 * one is pending changes nothing and answers with the original dates, so a
 * retried tap cannot move the date or send a second email.
 */
export async function requestAccountDeletion(
  db: PgDatabase,
  args: { userId: string; fallbackLocale: "en" | "fr" },
): Promise<DeletionState & { created: boolean; emailSourceId: string | null }> {
  return withTransactionRetry(() =>
    db.transaction(async (tx) => {
      const [locked] = (await lockUsers(tx, [args.userId])).rows;
      if (!locked) throw new AppError("UNAUTHORIZED");
      const updated = await tx.execute<{
        requested_at: Date | string;
        scheduled_for: Date | string;
      }>(sql`
        update "user"
        set deletion_requested_at = ${clock},
            deletion_scheduled_for = ${clock} + ${ACCOUNT_DELETION_GRACE_DAYS} * interval '1 day',
            deletion_reminded_at = null
        where id = ${args.userId} and deletion_requested_at is null
        returning deletion_requested_at as requested_at, deletion_scheduled_for as scheduled_for`);
      const row = updated.rows[0];
      if (!row) {
        const current = await tx.execute<{
          requested_at: Date | string;
          scheduled_for: Date | string;
        }>(sql`
          select deletion_requested_at as requested_at, deletion_scheduled_for as scheduled_for
          from "user" where id = ${args.userId}`);
        const pending = current.rows[0];
        if (!pending) throw new AppError("UNAUTHORIZED");
        return {
          requestedAt: new Date(pending.requested_at),
          scheduledFor: new Date(pending.scheduled_for),
          created: false,
          emailSourceId: null,
        };
      }
      const scheduledFor = new Date(row.scheduled_for);
      const emailSourceId = `${ACCOUNT_DELETION_EMAIL_PREFIX}scheduled:${scheduledFor.getTime()}`;
      // Every login ends (cascading the browser-push subscriptions bound to
      // them) and unredeemed native sign-in codes die with them, like a ban.
      await tx.execute(sql`delete from session where user_id = ${args.userId}`);
      await tx.execute(sql`delete from native_authorization_code where user_id = ${args.userId}`);
      await tx.execute(sql`
        insert into moderation_email
          (id, source_id, user_id, locale, content, attempts, next_attempt_at,
           lease_id, lease_until, failed_at, created_at, expires_at)
        select gen_random_uuid()::text, ${emailSourceId}, u.id,
          case when u.locale_preference in ('en', 'fr') then u.locale_preference
            else ${args.fallbackLocale} end,
          ${JSON.stringify({ kind: "account_deletion_scheduled", scheduledFor: scheduledFor.getTime() })}::jsonb,
          0, ${clock}, null, null, null, ${clock}, u.deletion_scheduled_for
        from "user" u where u.id = ${args.userId}`);
      return {
        requestedAt: new Date(row.requested_at),
        scheduledFor,
        created: true,
        emailSourceId,
      };
    }),
  );
}

/**
 * Queues the reminder for accounts whose purge is within three days, once each.
 * The mark and the email commit together, so a retry cannot send twice.
 */
export async function queueDeletionReminders(db: PgDatabase, limit = 25): Promise<number> {
  const result = await db.execute<{ id: string }>(sql`
    with due as (
      select id from "user"
      where deletion_scheduled_for is not null
        and deletion_reminded_at is null
        and deletion_scheduled_for > ${clock}
        and deletion_scheduled_for - ${ACCOUNT_DELETION_REMINDER_DAYS} * interval '1 day' <= ${clock}
      order by deletion_scheduled_for
      limit ${limit}
      for update skip locked
    ), marked as (
      update "user" u set deletion_reminded_at = ${clock}
      from due where u.id = due.id
      returning u.id, u.locale_preference, u.deletion_scheduled_for
    ), queued as (
      insert into moderation_email
        (id, source_id, user_id, locale, content, attempts, next_attempt_at,
         lease_id, lease_until, failed_at, created_at, expires_at)
      select gen_random_uuid()::text,
        ${ACCOUNT_DELETION_EMAIL_PREFIX} || 'reminder:'
          || floor(extract(epoch from m.deletion_scheduled_for) * 1000)::bigint,
        m.id,
        case when m.locale_preference in ('en', 'fr') then m.locale_preference else 'en' end,
        jsonb_build_object('kind', 'account_deletion_reminder',
          'scheduledFor', floor(extract(epoch from m.deletion_scheduled_for) * 1000)::bigint),
        0, ${clock}, null, null, null, ${clock}, m.deletion_scheduled_for
      from marked m
      returning user_id
    )
    select user_id as id from queued`);
  return result.rows.length;
}

/**
 * Hard-deletes accounts whose grace period has ended, at most `limit` per call.
 * One statement per account re-checks the deadline, so a sign-in that cancels
 * the deletion wins over a purge that already selected it, and a replay finds
 * nothing left to do. Deleting the row is the whole job: its foreign-key
 * cascades remove owned rows, and the database triggers record cleanup intents
 * for media and Stream videos, which the other maintenance duties then remove
 * (docs/product.md, "Account deletion"). An account whose delete fails is
 * skipped and counted in `failed`, and stays due. The batch is a random draw of
 * the due accounts. Taken oldest first, `limit` accounts that keep failing would
 * fill every batch, and no later account would ever be purged.
 */
export async function purgeDeletedAccounts(
  db: PgDatabase,
  limit = 10,
): Promise<{ purged: number; failed: number; hasMore: boolean }> {
  const due = await db.execute<{ id: string }>(sql`
    select id from "user"
    where deletion_scheduled_for is not null and deletion_scheduled_for <= ${clock}
    order by random()
    limit ${limit + 1}`);
  let purged = 0;
  let failed = 0;
  for (const { id } of due.rows.slice(0, limit)) {
    try {
      purged += await withTransactionRetry(() =>
        db.transaction(async (tx) => {
          const result = await tx.execute<{ id: string }>(sql`
            delete from "user"
            where id = ${id} and deletion_scheduled_for is not null
              and deletion_scheduled_for <= ${clock}
            returning id`);
          // Opaque reset and two-factor challenges hold the id as their value; a pending
          // email change holds the new address, under the id.
          if (result.rows.length > 0)
            await tx.execute(sql`
              delete from verification
              where value = ${id} or identifier = ${`email-change:${id}`}`);
          return result.rows.length;
        }),
      );
    } catch {
      // One account that cannot be deleted must not stop the rest of the batch.
      // The caller reports the count; the account stays due for a later draw.
      failed += 1;
    }
  }
  return { purged, failed, hasMore: due.rows.length > limit };
}
