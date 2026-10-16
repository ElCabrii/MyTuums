import { closeDb, auth, db } from "./testing/runtime.js";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  notification,
  pushDevice,
  pushDeviceDelivery,
  pushDeviceMessage,
} from "@my-tuums/db/schema";
import type { DevicePushPayload, DevicePushSender } from "./device-push-senders.js";
import { deliverDevicePush } from "./device-push.js";
import { appRouter } from "./router.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const policy = { minimumVersions: {}, appleSignIn: false, pushChannels: ["fcm", "apns"] as const };

function appContext(account: TestUser) {
  return {
    ...contextFor(account),
    clientPolicy: { ...policy, pushChannels: [...policy.pushChannels] },
  };
}

async function register(account: TestUser, token = `fcm-${crypto.randomUUID()}`) {
  await call(
    appRouter.push.registerDevice,
    { channel: "fcm", token, appBuild: "142", locale: "en" },
    { context: appContext(account) },
  );
  return token;
}

/** A recording FCM transport; `result` decides what the provider answers. */
function fakeFcm(result: "sent" | "gone" = "sent") {
  const pushes: { token: string; payload: DevicePushPayload }[] = [];
  const sender: DevicePushSender = {
    channel: "fcm",
    send: (device, payload) => {
      pushes.push({ token: device.token, payload });
      return Promise.resolve(result);
    },
  };
  return { pushes, sender };
}

describe("device registration", () => {
  it("refuses a channel this deployment does not deliver", async () => {
    const account = await createTestUser();
    await expect(
      call(
        appRouter.push.registerDevice,
        { channel: "apns", token: "abc12345", environment: "sandbox", appBuild: "1", locale: "fr" },
        { context: { ...contextFor(account), clientPolicy: { ...policy, pushChannels: ["fcm"] } } },
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      data: { code: "PUSH_CHANNEL_UNAVAILABLE" },
    });
  });

  it("keeps one registration per session, moves a token to its newest session and goes with the session", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    const token = await register(first);
    await register(first);
    expect(await db.select().from(pushDevice).where(eq(pushDevice.userId, first.id))).toHaveLength(
      1,
    );

    await register(second, token);
    const [moved] = await db.select().from(pushDevice).where(eq(pushDevice.token, token));
    expect(moved?.userId).toBe(second.id);

    await (await auth.$context).internalAdapter.deleteSession(second.session.session.token);
    expect(await db.select().from(pushDevice).where(eq(pushDevice.token, token))).toHaveLength(0);
  });
});

describe("notification pushes", () => {
  it("pushes a new notification as a kind and an id, and never one already read", async () => {
    const author = await createTestUser();
    const liker = await createTestUser();
    const token = await register(author);
    const post = await call(
      appRouter.post.create,
      { content: "push me" },
      { context: contextFor(author) },
    );

    await call(appRouter.post.like, { postId: post.id }, { context: contextFor(liker) });
    const [liked] = await db
      .select({ id: notification.id })
      .from(notification)
      .where(eq(notification.recipientId, author.id));
    const fcm = fakeFcm();
    await deliverDevicePush(db, { fcm: fcm.sender });
    expect(fcm.pushes).toEqual([
      { token, payload: { kind: "notification", notificationId: liked?.id } },
    ]);

    // A notification the recipient has already seen is dropped, not pushed.
    await call(appRouter.post.unlike, { postId: post.id }, { context: contextFor(liker) });
    await call(appRouter.post.like, { postId: post.id }, { context: contextFor(liker) });
    await call(appRouter.notification.markRead, {}, { context: contextFor(author) });
    const later = fakeFcm();
    await deliverDevicePush(db, { fcm: later.sender });
    expect(later.pushes).toEqual([]);
    expect(await db.select().from(pushDeviceDelivery)).toHaveLength(0);
  });

  it("removes a registration the provider reports as gone", async () => {
    const author = await createTestUser();
    const liker = await createTestUser();
    const token = await register(author);
    const post = await call(
      appRouter.post.create,
      { content: "gone" },
      { context: contextFor(author) },
    );
    await call(appRouter.post.like, { postId: post.id }, { context: contextFor(liker) });

    await deliverDevicePush(db, { fcm: fakeFcm("gone").sender });

    expect(await db.select().from(pushDevice).where(eq(pushDevice.token, token))).toHaveLength(0);
  });
});

describe("message pushes", () => {
  it("collapses a burst into one push per conversation, naming no content", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    // Following the sender makes this an inbox conversation rather than a request.
    await call(appRouter.user.follow, { userId: sender.id }, { context: contextFor(recipient) });
    const token = await register(recipient);

    const first = await call(
      appRouter.message.send,
      { recipientId: recipient.id, body: "one" },
      { context: contextFor(sender) },
    );
    await call(
      appRouter.message.send,
      { recipientId: recipient.id, body: "two" },
      { context: contextFor(sender) },
    );
    expect(await db.select().from(pushDeviceMessage)).toHaveLength(1);

    const fcm = fakeFcm();
    await deliverDevicePush(db, { fcm: fcm.sender });
    expect(fcm.pushes).toEqual([
      { token, payload: { kind: "message", conversationId: first.conversationId } },
    ]);
  });

  it("never pushes a message request", async () => {
    const stranger = await createTestUser();
    const recipient = await createTestUser();
    await register(recipient);

    await call(
      appRouter.message.send,
      { recipientId: recipient.id, body: "hi?" },
      { context: contextFor(stranger) },
    );
    const fcm = fakeFcm();
    await deliverDevicePush(db, { fcm: fcm.sender });

    expect(fcm.pushes).toEqual([]);
  });

  it("drops a message push once the recipient has read the conversation", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await call(appRouter.user.follow, { userId: sender.id }, { context: contextFor(recipient) });
    await register(recipient);
    const sent = await call(
      appRouter.message.send,
      { recipientId: recipient.id, body: "seen already" },
      { context: contextFor(sender) },
    );

    await call(
      appRouter.message.markRead,
      { conversationId: sent.conversationId, lastSeenMessageId: sent.id },
      { context: contextFor(recipient) },
    );
    const fcm = fakeFcm();
    await deliverDevicePush(db, { fcm: fcm.sender });

    expect(fcm.pushes).toEqual([]);
  });
});
