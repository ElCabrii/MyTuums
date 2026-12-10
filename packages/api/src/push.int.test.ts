import { afterAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  notification,
  pushDelivery,
  pushSubscription,
  session,
  userBlock,
} from "@my-tuums/db/schema";
import { db, closeDb } from "./testing/runtime.js";
import {
  createTestUser,
  insertDuplicateNotifications,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { restRequest } from "./testing/rest.js";
import { clearNotifications, markNotificationsRead } from "./notifications.js";
import { notificationInsert } from "./notification-writer.js";
import { pushStatus, subscribePush, unsubscribePush } from "./push.js";
import { deliverPushNotifications } from "./push-delivery.js";
import type { PushSender } from "./web-push.js";

const publicKey = `B${"a".repeat(86)}`;
beforeEach(truncateAll);
afterAll(closeDb);

const statusFor = (viewer: TestUser, key: string | null = publicKey) =>
  pushStatus(db, { viewerId: viewer.id, sessionId: viewer.session.session.id, publicKey: key });

const subscribeFor = (viewer: TestUser, endpoint: string) =>
  subscribePush(db, {
    userId: viewer.id,
    sessionId: viewer.session.session.id,
    publicKey,
    endpoint,
    applicationServerKey: publicKey,
  });

const unsubscribeFor = (viewer: TestUser) => unsubscribePush(db, viewer.session.session.id);

async function subscribedUser() {
  const viewer = await createTestUser();
  const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
  await subscribeFor(viewer, endpoint);
  return { viewer, endpoint };
}

it("requires authentication and refuses arbitrary HTTP destinations", async () => {
  expect((await restRequest("/api/v1/push/subscription")).status).toBe(401);
  const member = await createTestUser();
  for (const endpoint of [
    "https://localhost/private",
    "https://fcm.googleapis.com.evil.example/token",
    "http://fcm.googleapis.com/token",
    "https://fcm.googleapis.com:8080/token",
    "https://user:password@fcm.googleapis.com/token",
  ]) {
    const response = await restRequest(
      "/api/v1/push/subscription",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ endpoint, applicationServerKey: publicKey }),
      },
      member,
      { webPushPublicKey: publicKey },
    );
    expect(response.status, endpoint).toBe(400);
  }
});

it("only queues future notifications, and rolls back delivery with its cause", async () => {
  const viewer = await createTestUser();
  const actor = await createTestUser();
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  await subscribeFor(viewer, "https://web.push.apple.com/test");
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
  await expect(
    insertDuplicateNotifications(db, {
      id: crypto.randomUUID(),
      recipientId: viewer.id,
      actorId: actor.id,
      type: "follow",
    }),
  ).rejects.toThrow();
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  expect(await db.select().from(pushDelivery)).toHaveLength(1);
  await subscribeFor(viewer, "https://web.push.apple.com/test");
  expect(await db.select().from(pushDelivery)).toHaveLength(1);
});

it("cannot take over or unsubscribe another login's device", async () => {
  const first = await subscribedUser();
  const second = await subscribedUser();
  await expect(subscribeFor(second.viewer, first.endpoint)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await unsubscribeFor(second.viewer);
  expect(await statusFor(first.viewer)).toMatchObject({
    endpoint: first.endpoint,
  });
  expect(await statusFor(second.viewer)).toMatchObject({
    endpoint: null,
  });
});

it.each(["unsubscribe", "logout", "expired"] as const)(
  "revokes queued deliveries on %s",
  async (action) => {
    const { viewer } = await subscribedUser();
    const actor = await createTestUser();
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
    if (action === "unsubscribe") await unsubscribeFor(viewer);
    if (action === "logout")
      await db.delete(session).where(eq(session.id, viewer.session.session.id));
    if (action === "expired")
      await db
        .update(session)
        .set({ expiresAt: new Date(0) })
        .where(eq(session.id, viewer.session.session.id));
    const delivered: string[] = [];
    await deliverPushNotifications(db, {
      publicKey,
      send: (endpoint) => {
        delivered.push(endpoint);
        return Promise.resolve("sent" as const);
      },
    });
    expect(delivered).toEqual([]);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
    expect(await db.select().from(pushSubscription)).toHaveLength(0);
  },
);

it.each(["blocked", "read", "deleted"] as const)(
  "rechecks %s notifications at delivery time",
  async (state) => {
    const { viewer } = await subscribedUser();
    const actor = await createTestUser();
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
    if (state === "blocked")
      await db.insert(userBlock).values({ blockerId: viewer.id, blockedId: actor.id });
    if (state === "read") await markNotificationsRead(db, viewer.id);
    if (state === "deleted") await clearNotifications(db, viewer.id);
    const delivered: string[] = [];
    await deliverPushNotifications(db, {
      publicKey,
      send: (endpoint) => {
        delivered.push(endpoint);
        return Promise.resolve("sent" as const);
      },
    });
    expect(delivered).toEqual([]);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  },
);

it("retries transient failures durably and retires expired endpoints", async () => {
  const { viewer, endpoint } = await subscribedUser();
  const actor = await createTestUser();
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  const failedSender: PushSender = { publicKey, send: () => Promise.resolve("retry") };
  await deliverPushNotifications(db, failedSender);
  const [pending] = await db.select().from(pushDelivery);
  expect(pending.attempts).toBe(1);
  expect(pending.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  const delivered: string[] = [];
  const sender: PushSender = {
    publicKey,
    send: (target) => {
      delivered.push(target);
      return Promise.resolve("sent" as const);
    },
  };
  await deliverPushNotifications(db, sender);
  expect(delivered).toEqual([]);
  await db.update(pushDelivery).set({ nextAttemptAt: new Date(0) });
  await Promise.all([deliverPushNotifications(db, sender), deliverPushNotifications(db, sender)]);
  expect(delivered).toEqual([endpoint]);
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  await deliverPushNotifications(db, { publicKey, send: () => Promise.resolve("gone") });
  expect(await db.select().from(pushSubscription)).toHaveLength(0);
});

it("bounds retry exhaustion and drops stale notifications", async () => {
  const { viewer } = await subscribedUser();
  const actor = await createTestUser();
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  await db.update(pushDelivery).set({ attempts: 5 });
  await deliverPushNotifications(db, { publicKey, send: () => Promise.resolve("retry") });
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  await db.update(notification).set({ createdAt: new Date(0) });
  const result = await deliverPushNotifications(db, {
    publicKey,
    send: () => Promise.resolve("sent"),
  });
  expect(result.sent).toBe(0);
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
});

it("reports unavailable push when the environment has no signing key configured", async () => {
  const viewer = await createTestUser();
  expect(await statusFor(viewer, null)).toEqual({
    publicKey: null,
    endpoint: null,
  });
});
