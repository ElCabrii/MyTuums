import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import {
  getMessageThread,
  listConversations,
  markMessageRead,
  messageUnreadCount,
  sendMessage,
} from "./messages.js";
import {
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "./notifications.js";
import { sendMessageWithMedia } from "./message-service.js";
import { countingPg } from "./testing/counting.js";
import { notificationInsert } from "./notification-writer.js";
import { canViewMessageMedia } from "./message-media.js";

/** Round trips per message and notification call, BEGIN and COMMIT included. */

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const aliceId = "trip-msg-a";
const bobId = "trip-msg-b";
let conversationId: string;
let messageId: string;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  await pgDatabase.insert(pgSchema.user).values(
    [aliceId, bobId].map((id) => ({
      id,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
      username: id,
    })),
  );
  await pgDatabase.insert(pgSchema.follow).values({ followerId: bobId, followingId: aliceId });
  const sent = await sendMessage(pgDatabase, {
    senderId: aliceId,
    recipientId: bobId,
    body: "trip",
  });
  conversationId = sent.conversationId;
  messageId = sent.id;
  await pgDatabase.insert(pgSchema.messageAttachment).values({
    id: crypto.randomUUID(),
    messageId,
    kind: "image",
    mediaPath: "/media/messages/trip/photo.png",
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
  });
  await notificationInsert(pgDatabase, {
    recipientId: bobId,
    actorId: aliceId,
    type: "follow",
  });
});

afterAll(async () => {
  await pgDb.drop();
});

it("keeps every message and notification call within its round-trip ceiling", async () => {
  const counter = await countingPg(pgDb);
  const trips: { call: string; pg: number }[] = [];
  const measure = async <T>(name: string, run: () => Promise<T>) => {
    await run();
    trips.push({ call: name, pg: counter.take() });
  };
  try {
    await measure("inbox", () => listConversations(counter.db, { viewerId: bobId, limit: 20 }));
    await measure("thread", () =>
      getMessageThread(counter.db, { viewerId: bobId, conversationId, limit: 20 }),
    );
    await measure("send", () =>
      sendMessage(counter.db, {
        senderId: aliceId,
        recipientId: bobId,
        body: "trip again",
      }),
    );
    await measure("send text (service)", () =>
      sendMessageWithMedia(
        { db: counter.db, storage: null, videoJobs: null, messageNotifier: null },
        aliceId,
        { recipientId: bobId, body: "trip through the service", images: [] },
      ),
    );
    await measure("mark read", () =>
      markMessageRead(counter.db, {
        viewerId: bobId,
        conversationId,
        lastSeenMessageId: messageId,
      }),
    );
    await measure("message media", () =>
      canViewMessageMedia(counter.db, "messages/trip/photo.png", bobId),
    );
    await measure("message unread count", () => messageUnreadCount(counter.db, bobId));
    await measure("notifications page", () =>
      listNotifications(counter.db, { viewerId: bobId, limit: 20 }),
    );
    await measure("notifications badge", () => unreadNotificationCount(counter.db, bobId));
    await measure("notifications mark read", () => markNotificationsRead(counter.db, bobId));

    console.log("message trips:", JSON.stringify(trips));
    const byName = new Map(trips.map((trip) => [trip.call, trip.pg]));
    expect(byName.get("inbox")).toBeLessThanOrEqual(1);
    expect(byName.get("thread")).toBeLessThanOrEqual(2);
    expect(byName.get("send")).toBeLessThanOrEqual(5);
    // The same send: its transaction is the only check of a text, and names who to tell.
    expect(byName.get("send text (service)")).toBe(byName.get("send"));
    expect(byName.get("message media")).toBeLessThanOrEqual(1);
    expect(byName.get("message unread count")).toBeLessThanOrEqual(1);
    expect(byName.get("mark read")).toBeLessThanOrEqual(1);
    expect(byName.get("notifications page")).toBeLessThanOrEqual(1);
    expect(byName.get("notifications badge")).toBeLessThanOrEqual(1);
    expect(byName.get("notifications mark read")).toBeLessThanOrEqual(1);
  } finally {
    counter.close();
  }
}, 60_000);
