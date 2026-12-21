import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import { user } from "@my-tuums/db/schema";
import { moderationActionState } from "./moderation-state.js";
import { MODERATION_RECORD_RETENTION_MONTHS } from "./constants.js";
import { bannedOf } from "./visibility.js";

const horizon = sql`clock_timestamp() - ${MODERATION_RECORD_RETENTION_MONTHS} * interval '1 month'`;

/**
 * One bounded, restartable step of the moderation-record retention duty
 * (docs/product.md, "Moderation records"): deletes at most `batchSize` resolved
 * reports (with their evidence snapshots) and `batchSize` moderation actions
 * whose decision is older than twelve months. The decision date is
 * `report.resolved_at` or `moderation_action.created_at`, pushed later by the
 * review of an appeal against the action (its `reviewed_at`). Deleting an action
 * deletes its appeal rows with it.
 *
 * Never deleted: an unresolved report, an open appeal (and the action it
 * contests, and the reports about the same target), and the record of a ban or
 * suspension still in force. Enforcement
 * itself reads only the `user` row (`banned`, `ban_expires`); those records are
 * kept because the account's owner appeals through the action, and the report
 * history is what that decision rests on.
 */
export async function pruneModerationRecords(db: Pick<PgDatabase, "execute">, batchSize = 250) {
  const subject = alias(user, "subject");
  const reports = await db.execute<{ n: number }>(sql`
    with doomed as (
      select r.reporter_id, r.target_type, r.target_id from report r
      where r.resolved_at is not null and r.resolved_at < ${horizon}
        and not exists (
          select 1 from "user" subject
          where ${bannedOf(subject)}
            and subject.id = case r.target_type
              when 'user' then r.target_id
              when 'post' then (select p.author_id from post p where p.id = r.target_id)
              else (select m.sender_id from message m where m.id = r.target_id)
            end
        )
        and not exists (
          select 1 from moderation_action ma
          join appeal a on a.action_id = ma.id
          where ma.target_type = r.target_type and ma.target_id = r.target_id
            and (a.status = 'open' or coalesce(a.reviewed_at, a.created_at) >= ${horizon})
        )
      order by r.resolved_at, r.reporter_id, r.target_type, r.target_id
      limit ${batchSize}
    ), deleted as (
      delete from report
      where (reporter_id, target_type, target_id) in (select * from doomed)
      returning 1
    )
    select count(*)::int as n from deleted`);
  const actions = await db.execute<{ n: number }>(sql`
    with doomed as (
      select moderation_action.id from moderation_action
      where moderation_action.created_at < ${horizon}
        and not exists (
          select 1 from appeal a
          where a.action_id = moderation_action.id
            and (a.status = 'open' or coalesce(a.reviewed_at, a.created_at) >= ${horizon})
        )
        and not (moderation_action.action in ('user_suspended', 'user_banned')
          and ${moderationActionState.current})
      order by moderation_action.created_at, moderation_action.id
      limit ${batchSize}
    ), deleted as (
      delete from moderation_action where id in (select id from doomed) returning 1
    )
    select count(*)::int as n from deleted`);
  const deletedReports = reports.rows[0]?.n ?? 0;
  const deletedActions = actions.rows[0]?.n ?? 0;
  return {
    deletedReports,
    deletedActions,
    hasMore: deletedReports === batchSize || deletedActions === batchSize,
  };
}
