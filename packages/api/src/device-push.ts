/**
 * App push delivery (the native client program): the FCM and APNs half of
 * push, beside browser push in `src/push-delivery.ts`.
 *
 * Obligations are written by database triggers in the event's own
 * transaction (migration 0021): one per device for a notification, and one per
 * device and conversation for messages, collapsed to the newest. This module
 * leases due rows, rechecks everything that could have changed since the
 * event, and sends a kind plus opaque ids, never content. The jobs Worker runs
 * it every minute and right after a message is sent; leases make concurrent
 * runs safe. A crash after the provider accepted a push can repeat it.
 *
 * Message pushes respect message requests (a pending request never pushes),
 * group membership (joined members only), read state (nothing the reader has
 * already seen) and direct-message blocks, and expire after a day.
 */
import type { Database } from "@my-tuums/db";
import {
  conversation,
  conversationParticipant,
  message,
  notification,
  notificationLastSeen,
  post,
  pushDevice,
  pushDeviceDelivery,
  pushDeviceMessage,
  session,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { and, eq, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type {
  DevicePushPayload,
  DevicePushResult,
  DevicePushSender,
  PushChannelName,
} from "./device-push-senders.js";
import { visibleNotification } from "./notification-visibility.js";

const now = sql`cast(unixepoch('subsec') * 1000 as integer)`;
const BATCH = 25;
const MAX_ATTEMPTS = 6;
const DAY_MS = 86_400_000;

export type DevicePushSenders = Partial<Record<PushChannelName, DevicePushSender>>;

/** A recipient may receive pushes unless a ban is in force. */
function recipientNotBanned(recipient: { banned: SQLWrapper; banExpires: SQLWrapper }) {
  return sql`(${recipient.banned} is not true or (${recipient.banExpires} is not null and ${recipient.banExpires} <= ${now}))`;
}

interface Lease {
  attempts: number;
  owned: ReturnType<typeof and>;
}

/** Sends through the device's channel; a channel no longer configured drops the obligation. */
async function attempt(
  senders: DevicePushSenders,
  device: { channel: PushChannelName; token: string; environment: "production" | "sandbox" | null },
  payload: DevicePushPayload,
): Promise<DevicePushResult | "unsupported"> {
  const sender = senders[device.channel];
  if (!sender) return "unsupported";
  try {
    return await sender.send(device, payload);
  } catch {
    return "retry";
  }
}

export async function deliverDevicePush(db: Database, senders: DevicePushSenders) {
  // Stop devices of expired sessions even before auth prunes the session rows.
  await db.delete(pushDevice).where(sql`${pushDevice.id} in (
    select d.id from push_device d join session on session.id = d.session_id
    where session.expires_at <= ${now} limit 100
  )`);

  let processed = 0;
  let sent = 0;

  async function settle(
    result: DevicePushResult | "unsupported",
    deviceId: string,
    lease: Lease,
    table: typeof pushDeviceDelivery | typeof pushDeviceMessage,
  ) {
    if (result === "gone") {
      await db.delete(pushDevice).where(eq(pushDevice.id, deviceId));
    } else if (result === "sent" || result === "unsupported" || lease.attempts >= MAX_ATTEMPTS) {
      await db.delete(table).where(lease.owned);
      if (result === "sent") sent += 1;
    } else {
      const delay = Math.min(3_600_000, 60_000 * 2 ** lease.attempts);
      await db
        .update(table)
        .set({ lease: null, nextAttemptAt: sql`${now} + ${delay}` })
        .where(lease.owned);
    }
  }

  const dueNotifications = await db
    .select({
      deviceId: pushDeviceDelivery.deviceId,
      notificationId: pushDeviceDelivery.notificationId,
      userId: pushDevice.userId,
    })
    .from(pushDeviceDelivery)
    .innerJoin(pushDevice, eq(pushDevice.id, pushDeviceDelivery.deviceId))
    .where(sql`${pushDeviceDelivery.nextAttemptAt} <= ${now}`)
    .orderBy(pushDeviceDelivery.nextAttemptAt)
    .limit(BATCH);
  for (const due of dueNotifications) {
    processed += 1;
    const identity = and(
      eq(pushDeviceDelivery.deviceId, due.deviceId),
      eq(pushDeviceDelivery.notificationId, due.notificationId),
    );
    const leaseId = crypto.randomUUID();
    const [claimed] = await db
      .update(pushDeviceDelivery)
      .set({
        lease: leaseId,
        attempts: sql`${pushDeviceDelivery.attempts} + 1`,
        nextAttemptAt: sql`${now} + 60000`,
      })
      .where(and(identity, sql`${pushDeviceDelivery.nextAttemptAt} <= ${now}`))
      .returning();
    if (!claimed) continue;
    const lease = {
      attempts: claimed.attempts,
      owned: and(identity, eq(pushDeviceDelivery.lease, leaseId)),
    };
    const recipient = alias(user, "push_recipient");
    const [target] = await db
      .select({
        channel: pushDevice.channel,
        token: pushDevice.token,
        environment: pushDevice.environment,
      })
      .from(pushDevice)
      .innerJoin(session, eq(session.id, pushDevice.sessionId))
      .innerJoin(recipient, eq(recipient.id, pushDevice.userId))
      .innerJoin(
        notification,
        and(
          eq(notification.id, due.notificationId),
          eq(notification.recipientId, pushDevice.userId),
        ),
      )
      .leftJoin(user, eq(user.id, notification.actorId))
      .leftJoin(post, eq(post.id, notification.postId))
      .leftJoin(notificationLastSeen, eq(notificationLastSeen.recipientId, pushDevice.userId))
      .where(
        and(
          eq(pushDevice.id, due.deviceId),
          sql`${session.expiresAt} > ${now}`,
          recipientNotBanned(recipient),
          sql`${notification.createdAt} > ${now} - ${DAY_MS}`,
          sql`(${notificationLastSeen.seenAt} is null or ${notification.createdAt} > ${notificationLastSeen.seenAt})`,
          // The inbox's own visibility predicate: hidden or deleted notices never push.
          visibleNotification(due.userId),
        ),
      );
    if (!target) {
      await db.delete(pushDeviceDelivery).where(lease.owned);
      continue;
    }
    await settle(
      await attempt(senders, target, { kind: "notification", notificationId: due.notificationId }),
      due.deviceId,
      lease,
      pushDeviceDelivery,
    );
  }

  const dueMessages = await db
    .select({
      deviceId: pushDeviceMessage.deviceId,
      conversationId: pushDeviceMessage.conversationId,
    })
    .from(pushDeviceMessage)
    .where(sql`${pushDeviceMessage.nextAttemptAt} <= ${now}`)
    .orderBy(pushDeviceMessage.nextAttemptAt)
    .limit(BATCH);
  for (const due of dueMessages) {
    processed += 1;
    const identity = and(
      eq(pushDeviceMessage.deviceId, due.deviceId),
      eq(pushDeviceMessage.conversationId, due.conversationId),
    );
    const leaseId = crypto.randomUUID();
    const [claimed] = await db
      .update(pushDeviceMessage)
      .set({
        lease: leaseId,
        attempts: sql`${pushDeviceMessage.attempts} + 1`,
        nextAttemptAt: sql`${now} + 60000`,
      })
      .where(and(identity, sql`${pushDeviceMessage.nextAttemptAt} <= ${now}`))
      .returning();
    if (!claimed) continue;
    const lease = {
      attempts: claimed.attempts,
      owned: and(identity, eq(pushDeviceMessage.lease, leaseId)),
    };
    const recipient = alias(user, "push_recipient");
    const [target] = await db
      .select({
        channel: pushDevice.channel,
        token: pushDevice.token,
        environment: pushDevice.environment,
      })
      .from(pushDevice)
      .innerJoin(session, eq(session.id, pushDevice.sessionId))
      .innerJoin(recipient, eq(recipient.id, pushDevice.userId))
      .innerJoin(message, eq(message.id, claimed.messageId))
      .innerJoin(conversation, eq(conversation.id, message.conversationId))
      .innerJoin(
        conversationParticipant,
        and(
          eq(conversationParticipant.conversationId, message.conversationId),
          eq(conversationParticipant.userId, pushDevice.userId),
        ),
      )
      .leftJoin(
        userBlock,
        and(
          eq(conversation.kind, "direct"),
          or(
            and(
              eq(userBlock.blockerId, pushDevice.userId),
              eq(userBlock.blockedId, message.senderId),
            ),
            and(
              eq(userBlock.blockerId, message.senderId),
              eq(userBlock.blockedId, pushDevice.userId),
            ),
          ),
        ),
      )
      .where(
        and(
          eq(pushDevice.id, due.deviceId),
          sql`${session.expiresAt} > ${now}`,
          recipientNotBanned(recipient),
          sql`${message.senderId} <> ${pushDevice.userId}`,
          sql`${message.deletedAt} is null`,
          sql`${message.createdAt} > ${now} - ${DAY_MS}`,
          // Requests (pending) never push; joined members only.
          eq(conversationParticipant.membership, "joined"),
          sql`${conversationParticipant.status} <> 'pending'`,
          sql`(${conversationParticipant.lastReadAt} is null or ${message.createdAt} > ${conversationParticipant.lastReadAt})`,
          sql`${userBlock.blockerId} is null`,
        ),
      );
    if (!target) {
      await db.delete(pushDeviceMessage).where(lease.owned);
      continue;
    }
    await settle(
      await attempt(senders, target, { kind: "message", conversationId: due.conversationId }),
      due.deviceId,
      lease,
      pushDeviceMessage,
    );
  }

  return { processed, sent };
}
