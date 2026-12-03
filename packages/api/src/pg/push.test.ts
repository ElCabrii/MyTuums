import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { notification, pushDelivery, pushSubscription, session } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import type { PushSender } from "../web-push.js";
import { notificationInsert } from "./notification-writer.js";
import { clearNotifications, markNotificationsRead } from "./notifications.js";
import { deliverPushNotifications } from "./push-delivery.js";
import { pushStatus, subscribePush, unsubscribePush } from "./push.js";

/**
 * The Postgres push layer: one subscription per login, the notification
 * trigger's delivery obligations, leased at-most-once sending, all delivery
 * gates, retry and expiry — the cases in `push.int.test.ts`.
 */

const publicKey = `B${"a".repeat(86)}`;
const otherKey = `B${"b".repeat(86)}`;
let pgDb: PgTestDatabase;
let db: PgDatabase;

async function user(id: string): Promise<string> {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'user') on conflict (id) do nothing`,
    [id],
  );
  return id;
}

async function createSession(id: string, userId: string): Promise<void> {
  await pgDb.pool.query(
    `insert into session (id, user_id, expires_at, token)
     values ($1, $2, clock_timestamp() + interval '1 day', $3)
     on conflict (id) do nothing`,
    [id, userId, `token-${id}`],
  );
}

async function subscribed(
  id: string,
): Promise<{ userId: string; sessionId: string; endpoint: string }> {
  const userId = `p-${id}`;
  const sessionId = `s-${id}`;
  await user(userId);
  await createSession(sessionId, userId);
  const endpoint = `https://fcm.googleapis.com/fcm/send/${id}`;
  await subscribePush(db, {
    userId,
    sessionId,
    publicKey,
    endpoint,
    applicationServerKey: publicKey,
  });
  return { userId, sessionId, endpoint };
}

function sender(
  result: "sent" | "gone" | "retry",
  key = publicKey,
): PushSender & { delivered: string[] } {
  const delivered: string[] = [];
  return {
    publicKey: key,
    delivered,
    send(endpoint) {
      delivered.push(endpoint);
      return Promise.resolve(result);
    },
  };
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("p-actor");
});

afterEach(async () => {
  await pgDb.pool.query("delete from push_delivery");
  await pgDb.pool.query("delete from push_subscription");
  await pgDb.pool.query("delete from notification");
  await pgDb.pool.query("delete from session");
  await pgDb.pool.query("delete from user_block");
  await pgDb.pool.query('update "user" set banned = false, ban_expires = null');
});

afterAll(async () => {
  await pgDb.drop();
});

describe("subscription", () => {
  it("answers status with the configured key and refuses an opt-in without it", async () => {
    const viewer = await user("p-status");
    expect(await pushStatus(db, { viewerId: viewer, sessionId: "nope", publicKey: null })).toEqual({
      publicKey: null,
      endpoint: null,
    });
    await createSession("s-status", viewer);
    await expect(
      subscribePush(db, {
        userId: viewer,
        sessionId: "s-status",
        publicKey: null,
        endpoint: "https://fcm.googleapis.com/fcm/send/status",
        applicationServerKey: publicKey,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(
      subscribePush(db, {
        userId: viewer,
        sessionId: "s-status",
        publicKey,
        endpoint: "https://fcm.googleapis.com/fcm/send/status",
        applicationServerKey: otherKey,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("cannot take over or unsubscribe another login's device", async () => {
    const first = await subscribed("take-first");
    const second = await subscribed("take-second");
    await expect(
      subscribePush(db, {
        userId: second.userId,
        sessionId: second.sessionId,
        publicKey,
        endpoint: first.endpoint,
        applicationServerKey: publicKey,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await unsubscribePush(db, second.sessionId);
    expect(
      await pushStatus(db, { viewerId: first.userId, sessionId: first.sessionId, publicKey }),
    ).toMatchObject({
      endpoint: first.endpoint,
    });
    expect(
      await pushStatus(db, { viewerId: second.userId, sessionId: second.sessionId, publicKey }),
    ).toMatchObject({
      endpoint: null,
    });
  });

  it("does not queue deliveries for an expired login", async () => {
    const viewerId = "p-expired";
    await user(viewerId);
    await user("p-actor");
    await createSession("s-expired", viewerId);
    await pgDb.pool.query(
      "update session set expires_at = clock_timestamp() - interval '1 minute' where id = 's-expired'",
    );
    await pgDb.pool.query(
      `insert into push_subscription (id, user_id, session_id, endpoint, application_server_key)
       values ('p-expired-sub', $1, 's-expired', 'https://fcm.googleapis.com/fcm/send/expired', $2)`,
      [viewerId, publicKey],
    );
    await notificationInsert(db, { recipientId: viewerId, actorId: "p-actor", type: "follow" });
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  });

  it("refuses an opt-in while its login is being deleted", async () => {
    await user("p-logout");
    await createSession("s-logout", "p-logout");
    const other = await pgDb.pool.connect();
    try {
      await other.query("begin");
      await other.query("delete from session where id = 's-logout'");
      const optIn = subscribePush(db, {
        userId: "p-logout",
        sessionId: "s-logout",
        publicKey,
        endpoint: "https://fcm.googleapis.com/fcm/send/logout",
        applicationServerKey: publicKey,
      });
      const refused = expect(optIn).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await other.query("commit");
      await refused;
    } finally {
      other.release();
    }
  });

  it("refuses a session that does not belong to the caller", async () => {
    await user("p-owner");
    await user("p-thief");
    await createSession("s-owner", "p-owner");
    await expect(
      subscribePush(db, {
        userId: "p-thief",
        sessionId: "s-owner",
        publicKey,
        endpoint: "https://fcm.googleapis.com/fcm/send/steal",
        applicationServerKey: publicKey,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("delivery obligations", () => {
  it("queues only future notifications and rolls the delivery back with its cause", async () => {
    const viewerId = "p-trigger";
    await user(viewerId);
    await user("p-actor");
    await createSession("s-trigger", viewerId);
    await notificationInsert(db, { recipientId: viewerId, actorId: "p-actor", type: "follow" });
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
    await subscribePush(db, {
      userId: viewerId,
      sessionId: "s-trigger",
      publicKey,
      endpoint: "https://fcm.googleapis.com/fcm/send/trigger",
      applicationServerKey: publicKey,
    });
    await expect(
      db.transaction(async (tx) => {
        await notificationInsert(tx, { recipientId: viewerId, actorId: "p-actor", type: "follow" });
        throw new Error("cause failed");
      }),
    ).rejects.toThrow("cause failed");
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
    await notificationInsert(db, { recipientId: viewerId, actorId: "p-actor", type: "follow" });
    expect(await db.select().from(pushDelivery)).toHaveLength(1);
    await subscribePush(db, {
      userId: viewerId,
      sessionId: "s-trigger",
      publicKey,
      endpoint: "https://fcm.googleapis.com/fcm/send/trigger",
      applicationServerKey: publicKey,
    });
    expect(await db.select().from(pushDelivery)).toHaveLength(1);
  });

  it.each(["unsubscribe", "logout", "expired"] as const)(
    "revokes queued deliveries on %s",
    async (action) => {
      const viewer = await subscribed(`revoke-${action}`);
      await notificationInsert(db, {
        recipientId: viewer.userId,
        actorId: "p-actor",
        type: "follow",
      });
      if (action === "unsubscribe") await unsubscribePush(db, viewer.sessionId);
      if (action === "logout") await db.delete(session).where(eq(session.id, viewer.sessionId));
      if (action === "expired")
        await db
          .update(session)
          .set({ expiresAt: new Date(0) })
          .where(eq(session.id, viewer.sessionId));
      const push = sender("sent");
      await deliverPushNotifications(db, push);
      expect(push.delivered).toEqual([]);
      expect(await db.select().from(pushDelivery)).toHaveLength(0);
      expect(await db.select().from(pushSubscription)).toHaveLength(0);
    },
  );

  it.each(["blocked", "read", "deleted", "banned", "stale"] as const)(
    "rechecks %s notifications at delivery time",
    async (state) => {
      const viewer = await subscribed(`gate-${state}`);
      await user("p-actor");
      await notificationInsert(db, {
        recipientId: viewer.userId,
        actorId: "p-actor",
        type: "follow",
      });
      if (state === "blocked")
        await pgDb.pool.query(
          "insert into user_block (blocker_id, blocked_id) values ($1, 'p-actor')",
          [viewer.userId],
        );
      if (state === "read") await markNotificationsRead(db, viewer.userId);
      if (state === "deleted") await clearNotifications(db, viewer.userId);
      if (state === "banned")
        await pgDb.pool.query("update \"user\" set banned = true where id = 'p-actor'");
      if (state === "stale")
        await db
          .update(notification)
          .set({ createdAt: new Date(0) })
          .where(eq(notification.recipientId, viewer.userId));
      const push = sender("sent");
      await deliverPushNotifications(db, push);
      expect(push.delivered).toEqual([]);
      expect(await db.select().from(pushDelivery)).toHaveLength(0);
    },
  );

  it("skips a subscription whose stored key is not this sender's", async () => {
    const viewer = await subscribed("key-mismatch");
    await user("p-actor");
    await notificationInsert(db, {
      recipientId: viewer.userId,
      actorId: "p-actor",
      type: "follow",
    });
    const push = sender("sent", otherKey);
    const result = await deliverPushNotifications(db, push);
    expect(result.sent).toBe(0);
    expect(push.delivered).toEqual([]);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  });
});

describe("retry", () => {
  it("retries transient failures durably and retires an expired endpoint", async () => {
    const viewer = await subscribed("retry");
    await user("p-actor");
    await notificationInsert(db, {
      recipientId: viewer.userId,
      actorId: "p-actor",
      type: "follow",
    });
    await deliverPushNotifications(db, sender("retry"));
    const [pending] = await db.select().from(pushDelivery);
    expect(pending.attempts).toBe(1);
    expect(pending.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    const push = sender("sent");
    await deliverPushNotifications(db, push);
    expect(push.delivered).toEqual([]);
    await db.update(pushDelivery).set({ nextAttemptAt: new Date(0) });
    await Promise.all([deliverPushNotifications(db, push), deliverPushNotifications(db, push)]);
    expect(push.delivered).toEqual([viewer.endpoint]);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
    await notificationInsert(db, {
      recipientId: viewer.userId,
      actorId: "p-actor",
      type: "follow",
    });
    await deliverPushNotifications(db, sender("gone"));
    expect(await db.select().from(pushSubscription)).toHaveLength(0);
  });

  it("bounds retry exhaustion and drops stale notifications", async () => {
    const viewer = await subscribed("exhaust");
    await user("p-actor");
    await notificationInsert(db, {
      recipientId: viewer.userId,
      actorId: "p-actor",
      type: "follow",
    });
    await db.update(pushDelivery).set({ attempts: 5 });
    await deliverPushNotifications(db, sender("retry"));
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
    await notificationInsert(db, {
      recipientId: viewer.userId,
      actorId: "p-actor",
      type: "follow",
    });
    await db.update(notification).set({ createdAt: new Date(0) });
    const result = await deliverPushNotifications(db, sender("sent"));
    expect(result.sent).toBe(0);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  });
});
