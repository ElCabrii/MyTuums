import { and, eq, lte, not, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { PgDatabase } from "@my-tuums/db";
import {
  notification,
  notificationLastSeen,
  post,
  pushDelivery,
  pushSubscription,
  session,
  user,
} from "@my-tuums/db/schema";
import type { PushSender } from "./web-push.js";
import { visibleNotification } from "./notification-visibility.js";
import { bannedOf } from "./visibility.js";

/**
 * Delivery obligations are minted
 * by the notification trigger; this worker removes expired subscriptions,
 * claims due rows in bounded batches, rechecks every gate at delivery time and
 * only sends after the claim. A crash after provider acceptance may repeat a
 * generic alert — a payload carries no content.
 *
 * The lease is the at-most-once claim: only one worker's conditional update
 * can move `next_attempt_at` out of the due set, and every later write is
 * conditioned on that same lease id.
 */

const by = sql`date_trunc('milliseconds', clock_timestamp())`;

/** The most alerts one pass sends, across everyone. */
export const PUSH_DELIVERY_BATCH_LIMIT = 100;

/**
 * When a pass stops claiming alerts. A send can hang for five seconds, so a full batch could
 * outlast the three-minute Workflow step (apps/jobs/src/index.ts). Unclaimed alerts stay due.
 */
const PUSH_DELIVERY_BUDGET_MS = 90_000;

export async function deliverPushNotifications(
  db: PgDatabase,
  sender: PushSender,
  { budgetMs = PUSH_DELIVERY_BUDGET_MS, now = Date.now } = {},
) {
  const startedAt = now();
  // Expired sessions may remain stored; stop their subscriptions even before
  // auth prunes them.
  await db.execute(sql`
    delete from push_subscription
    where id in (
      select subscription.id from push_subscription subscription
      join session on session.id = subscription.session_id
      where session.expires_at <= clock_timestamp()
      limit 100
    )`);

  const oldest = db
    .select()
    .from(pushDelivery)
    .where(sql`${pushDelivery.nextAttemptAt} <= clock_timestamp()`)
    .orderBy(pushDelivery.nextAttemptAt)
    .limit(1_000)
    .as("oldest");
  const due = await db
    .select({
      delivery: {
        subscriptionId: oldest.subscriptionId,
        notificationId: oldest.notificationId,
      },
      userId: pushSubscription.userId,
    })
    .from(oldest)
    .innerJoin(pushSubscription, eq(pushSubscription.id, oldest.subscriptionId))
    // Everyone's oldest alert before anyone's second: one busy person cannot fill the batch.
    .orderBy(
      sql`row_number() over (partition by ${pushSubscription.userId}
        order by ${oldest.nextAttemptAt})`,
      oldest.nextAttemptAt,
    )
    .limit(PUSH_DELIVERY_BATCH_LIMIT);

  let processed = 0;
  let sent = 0;
  let timedOut = false;
  for (const { delivery, userId } of due) {
    if (now() - startedAt >= budgetMs) {
      timedOut = true;
      break;
    }
    const identity = and(
      eq(pushDelivery.subscriptionId, delivery.subscriptionId),
      eq(pushDelivery.notificationId, delivery.notificationId),
    );
    const lease = crypto.randomUUID();
    const [claimed] = await db
      .update(pushDelivery)
      .set({
        lease,
        attempts: sql`${pushDelivery.attempts} + 1`,
        nextAttemptAt: sql`${by} + interval '60 seconds'`,
      })
      .where(and(identity, sql`${pushDelivery.nextAttemptAt} <= clock_timestamp()`))
      .returning();
    if (!claimed) continue;
    processed += 1;

    const owned = and(identity, eq(pushDelivery.lease, lease));
    const recipient = alias(user, "push_recipient");
    const [target] = await db
      .select({
        endpoint: pushSubscription.endpoint,
        key: pushSubscription.applicationServerKey,
      })
      .from(pushSubscription)
      .innerJoin(session, eq(session.id, pushSubscription.sessionId))
      .innerJoin(recipient, eq(recipient.id, pushSubscription.userId))
      .innerJoin(
        notification,
        and(
          eq(notification.id, delivery.notificationId),
          eq(notification.recipientId, pushSubscription.userId),
        ),
      )
      .leftJoin(user, eq(user.id, notification.actorId))
      .leftJoin(post, eq(post.id, notification.postId))
      .leftJoin(notificationLastSeen, eq(notificationLastSeen.recipientId, pushSubscription.userId))
      .where(
        and(
          eq(pushSubscription.id, delivery.subscriptionId),
          sql`${session.expiresAt} > clock_timestamp()`,
          not(bannedOf(recipient)),
          sql`${notification.createdAt} > clock_timestamp() - interval '1 day'`,
          sql`(${notificationLastSeen.seenAt} is null or ${notification.createdAt} > ${notificationLastSeen.seenAt})`,
          visibleNotification(userId),
        ),
      );

    if (!target || target.key !== sender.publicKey) {
      await db.delete(pushDelivery).where(owned);
      continue;
    }

    let result: "sent" | "gone" | "retry";
    try {
      result = await sender.send(target.endpoint);
    } catch {
      result = "retry";
    }

    if (result === "gone") {
      await db.delete(pushSubscription).where(eq(pushSubscription.id, delivery.subscriptionId));
    } else if (result === "sent") {
      // Every alert reads the same, so this one also stood for the others that
      // were due on this browser when it was claimed (a due row has no live lease).
      await db
        .delete(pushDelivery)
        .where(
          or(
            owned,
            and(
              eq(pushDelivery.subscriptionId, delivery.subscriptionId),
              lte(pushDelivery.nextAttemptAt, new Date(claimed.nextAttemptAt.getTime() - 60_000)),
            ),
          ),
        );
      sent += 1;
    } else if (claimed.attempts >= 6) {
      await db.delete(pushDelivery).where(owned);
    } else {
      const delay = Math.min(3_600_000, 60_000 * 2 ** claimed.attempts);
      await db
        .update(pushDelivery)
        .set({ lease: null, nextAttemptAt: sql`${by} + ${delay} * interval '1 millisecond'` })
        .where(owned);
    }
  }

  return { processed, sent, timedOut };
}
