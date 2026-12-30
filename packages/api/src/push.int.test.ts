import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  notification,
  pushDelivery,
  pushSubscription,
  session,
  user,
  userBlock,
} from "@my-tuums/db/schema";
import { db, closeDb, local } from "./testing/runtime.js";
import {
  createTestUser,
  insertDuplicateNotifications,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { waitForBlocked } from "./testing/locks.js";
import { restRequest } from "./testing/rest.js";
import { clearNotifications, markNotificationsRead } from "./notifications.js";
import { notificationInsert } from "./notification-writer.js";
import { pushStatus, subscribePush, unsubscribePush } from "./push.js";
import { deliverPushNotifications } from "./push-delivery.js";
import type { PushSender } from "./web-push.js";

const publicKey = `B${"a".repeat(86)}`;
const otherKey = `B${"b".repeat(86)}`;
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
  // A caller's own failure after a successful insert rolls the delivery back too.
  await expect(
    db.transaction(async (tx) => {
      await notificationInsert(tx, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
      throw new Error("cause failed");
    }),
  ).rejects.toThrow("cause failed");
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

it.each(["blocked", "read", "deleted", "banned"] as const)(
  "rechecks %s notifications at delivery time",
  async (state) => {
    const { viewer } = await subscribedUser();
    const actor = await createTestUser();
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
    if (state === "blocked")
      await db.insert(userBlock).values({ blockerId: viewer.id, blockedId: actor.id });
    if (state === "read") await markNotificationsRead(db, viewer.id);
    if (state === "deleted") await clearNotifications(db, viewer.id);
    if (state === "banned")
      await db.update(user).set({ banned: true }).where(eq(user.id, actor.id));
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

it.each([
  { ban: "a ban in force", expiresInMs: 60_000, alerts: 0 },
  { ban: "an expired ban", expiresInMs: -60_000, alerts: 1 },
])("sends $alerts alerts to a recipient with $ban", async ({ expiresInMs, alerts }) => {
  const { viewer } = await subscribedUser();
  const actor = await createTestUser();
  await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  await db
    .update(user)
    .set({ banned: true, banExpires: new Date(Date.now() + expiresInMs) })
    .where(eq(user.id, viewer.id));
  const delivered: string[] = [];
  await deliverPushNotifications(db, {
    publicKey,
    send: (endpoint) => {
      delivered.push(endpoint);
      return Promise.resolve("sent" as const);
    },
  });
  expect(delivered).toHaveLength(alerts);
});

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

it("sends one alert for a burst, and never lets one busy person hold back another", async () => {
  const [busy, other] = [await subscribedUser(), await subscribedUser()];
  const actor = await createTestUser();
  const event = (recipientId: string) =>
    notificationInsert(db, { recipientId, actorId: actor.id, type: "follow" });
  for (let i = 0; i < 30; i += 1) await event(busy.viewer.id);
  await event(other.viewer.id);
  const delivered: string[] = [];

  const result = await deliverPushNotifications(db, {
    publicKey,
    send: async (endpoint) => {
      delivered.push(endpoint);
      // Lands while the alert is on its way: it was not part of the burst.
      if (endpoint === busy.endpoint) await event(busy.viewer.id);
      return "sent";
    },
  });

  expect(delivered.sort()).toEqual([busy.endpoint, other.endpoint].sort());
  // The rest of the burst was cleared, not processed.
  expect(result.processed).toBe(2);
  expect(await db.select().from(pushDelivery)).toHaveLength(1);
  // Only the alerts merge: every event is still in the inbox.
  expect(await db.select().from(notification)).toHaveLength(32);
});

it("stops claiming when its time is up, and leaves the other alerts due", async () => {
  const people = [await subscribedUser(), await subscribedUser(), await subscribedUser()];
  const actor = await createTestUser();
  for (const { viewer } of people)
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
  let clock = 0;
  const delivered: string[] = [];
  const sender: PushSender = {
    publicKey,
    send: (endpoint) => {
      delivered.push(endpoint);
      clock += 5_000;
      return Promise.resolve("sent" as const);
    },
  };

  expect(
    await deliverPushNotifications(db, sender, { budgetMs: 10_000, now: () => clock }),
  ).toEqual({ processed: 2, sent: 2, timedOut: true });
  const [left, ...others] = await db.select().from(pushDelivery);
  expect(others).toEqual([]);
  expect(left).toMatchObject({ attempts: 0, lease: null });

  expect(await deliverPushNotifications(db, sender)).toMatchObject({
    processed: 1,
    timedOut: false,
  });
  expect(delivered.sort()).toEqual(people.map(({ endpoint }) => endpoint).sort());
  expect(await db.select().from(pushDelivery)).toHaveLength(0);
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

describe("subscription refusals", () => {
  it("does not queue deliveries for an expired login", async () => {
    const viewer = await createTestUser();
    const actor = await createTestUser();
    await db
      .update(session)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(session.id, viewer.session.session.id));
    await db.insert(pushSubscription).values({
      id: crypto.randomUUID(),
      userId: viewer.id,
      sessionId: viewer.session.session.id,
      endpoint: "https://fcm.googleapis.com/fcm/send/expired",
      applicationServerKey: publicKey,
    });
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  });

  it("refuses an opt-in while its login is being deleted", async () => {
    const viewer = await createTestUser();
    const other = await local.connect();
    try {
      await other.query("begin");
      await other.query("delete from session where id = $1", [viewer.session.session.id]);
      const optIn = subscribeFor(viewer, "https://fcm.googleapis.com/fcm/send/logout");
      const refused = expect(optIn).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await waitForBlocked(local.pool);
      await other.query("commit");
      await refused;
    } finally {
      other.release(true);
    }
  });

  it("refuses a session that does not belong to the caller", async () => {
    const owner = await createTestUser();
    const thief = await createTestUser();
    await expect(
      subscribePush(db, {
        userId: thief.id,
        sessionId: owner.session.session.id,
        publicKey,
        endpoint: "https://fcm.googleapis.com/fcm/send/steal",
        applicationServerKey: publicKey,
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("delivery gates", () => {
  it("skips a subscription whose stored key is not this sender's", async () => {
    const { viewer } = await subscribedUser();
    const actor = await createTestUser();
    await notificationInsert(db, { recipientId: viewer.id, actorId: actor.id, type: "follow" });
    const delivered: string[] = [];
    const result = await deliverPushNotifications(db, {
      publicKey: otherKey,
      send: (endpoint) => {
        delivered.push(endpoint);
        return Promise.resolve("sent" as const);
      },
    });
    expect(result.sent).toBe(0);
    expect(delivered).toEqual([]);
    expect(await db.select().from(pushDelivery)).toHaveLength(0);
  });
});
