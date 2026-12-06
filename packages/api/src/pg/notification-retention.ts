import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { notification } from "@my-tuums/db/pg/schema";
import { NOTIFICATION_RETENTION_DAYS } from "../constants.js";

const horizon = sql`clock_timestamp() - ${NOTIFICATION_RETENTION_DAYS} * interval '1 day'`;

/** The list and badge share the pruning boundary; moderation never expires. */
export function withinNotificationRetention() {
  return sql<boolean>`(
    ${notification.type} = 'moderation' or ${notification.createdAt} > ${horizon}
  )`.mapWith(Boolean);
}

/**
 * One bounded, restartable pruning step, exactly D1's: at most 250 rows past
 * the horizon, oldest first; moderation audit notices and read cursors stay.
 */
export async function pruneExpiredNotifications(db: Pick<PgDatabase, "delete" | "execute">) {
  const batchSize = 250;
  const deleted = await db
    .delete(notification)
    .where(
      sql`${notification.id} in (
      select ${notification.id} from ${notification}
      where not ${withinNotificationRetention()}
      order by ${notification.createdAt}, ${notification.id}
      limit ${batchSize}
    )`,
    )
    .returning({ id: notification.id });
  return { deletedCount: deleted.length, hasMore: deleted.length === batchSize };
}
