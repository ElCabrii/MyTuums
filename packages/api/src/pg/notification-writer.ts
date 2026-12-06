import { sql, type SQL } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import { notification } from "@my-tuums/db/pg/schema";

type NotificationType = typeof notification.$inferInsert.type;

/**
 * The Postgres twin of `../notification-writer.ts`: mint one notification
 * inside the cause's own transaction, so the notice and the event commit or
 * roll back together. The conditional `INSERT ... SELECT` means a retried
 * cause mints nothing, and self-caused events never notify.
 */
export async function notificationInsert(
  db: Pick<PgDatabase, "execute">,
  args: {
    recipientId: string;
    actorId: string | null;
    type: NotificationType;
    postId?: string | null;
    actionId?: string | null;
    videoId?: string | null;
  },
  when: SQL = sql`true`,
) {
  if (args.actorId !== null && args.actorId === args.recipientId) return null;
  const result = await db.execute<{ id: string }>(sql`
    insert into notification
      (id, recipient_id, actor_id, type, post_id, action_id, video_id, created_at)
    select ${crypto.randomUUID()}, ${args.recipientId}, ${args.actorId}, ${args.type},
      ${args.postId ?? null}, ${args.actionId ?? null}, ${args.videoId ?? null},
      date_trunc('milliseconds', clock_timestamp())
    where ${when} and (${args.actorId}::text is null or ${args.actorId}::text <> ${args.recipientId}::text)
    on conflict (video_id) do nothing
    returning id`);
  return result.rows[0] ?? null;
}
