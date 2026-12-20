import { sql } from "drizzle-orm";
import type { PgDatabase } from "./index.js";

/**
 * Account deletion's one database half that `packages/auth` also needs (its
 * sign-in hook cancels a pending deletion). The request, the purge and the
 * reminder live in `packages/api`; see docs/product.md for the lifecycle.
 */

/** `moderation_email.source_id` prefix of the confirmation and reminder notices. */
export const ACCOUNT_DELETION_EMAIL_PREFIX = "account-deletion:";

/**
 * Restores a deactivated account: clears the deletion dates and withdraws the
 * confirmation or reminder email that has not gone out yet. Safe to repeat:
 * resolves true only for the call that actually cancelled a pending deletion.
 */
export async function cancelAccountDeletionPg(db: PgDatabase, userId: string): Promise<boolean> {
  const result = await db.execute<{ cancelled: number }>(sql`
    with cleared as (
      update "user"
      set deletion_requested_at = null, deletion_scheduled_for = null, deletion_reminded_at = null
      where id = ${userId} and deletion_requested_at is not null
      returning id
    ), withdrawn as (
      delete from moderation_email
      where user_id = ${userId} and source_id like ${`${ACCOUNT_DELETION_EMAIL_PREFIX}%`}
        and exists (select 1 from cleared)
    )
    select count(*)::int as cancelled from cleared`);
  return (result.rows[0]?.cancelled ?? 0) > 0;
}
