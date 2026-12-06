import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { createDatabase } from "@my-tuums/db";
import {
  conversation as d1Conversation,
  conversationParticipant as d1Participant,
  follow as d1Follow,
  message as d1Message,
  messageAttachment as d1MessageAttachment,
  notification as d1Notification,
  user as d1User,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { createRateLimiter } from "../rate-limit.js";
import { appRouter } from "../router.js";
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
import { countingD1, countingPg } from "./counting.js";
import { notificationInsert } from "./notification-writer.js";
import { canViewMessageMedia as d1CanViewMedia } from "../message-media.js";
import { canViewMessageMedia as pgCanViewMedia } from "./message-media.js";

/** Round trips per call on both implementations, BEGIN and COMMIT included. */

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let alice: TestUser;
let bob: TestUser;
let conversationId: string;
let messageId: string;

async function copyUser(person: TestUser) {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, person.id));
  await pgDatabase.insert(pgSchema.user).values({
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    username: row.username,
    displayUsername: row.displayUsername,
    role: row.role,
    banned: row.banned,
    banReason: row.banReason,
    banExpires: row.banExpires,
    twoFactorEnabled: row.twoFactorEnabled,
    lastLoginMethod: row.lastLoginMethod,
    dateOfBirth: row.dateOfBirth,
    legalAcceptedAt: row.legalAcceptedAt,
    legalVersion: row.legalVersion,
    isPrivate: row.isPrivate,
  });
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  alice = await createTestUser({ username: "trip-msg-a" });
  bob = await createTestUser({ username: "trip-msg-b" });
  await copyUser(alice);
  await copyUser(bob);
  await db.insert(d1Follow).values({
    followerId: bob.id,
    followingId: alice.id,
    createdAt: new Date(),
  });
  await pgDatabase.insert(pgSchema.follow).values({
    followerId: bob.id,
    followingId: alice.id,
    createdAt: new Date(Date.now()),
  });
  const sent = await call(
    appRouter.message.send,
    { recipientId: bob.id, body: "trip" },
    { context: contextFor(alice, createRateLimiter()) },
  );
  conversationId = sent.conversationId;
  messageId = sent.id;
  const [conversation] = await db
    .select()
    .from(d1Conversation)
    .where(eq(d1Conversation.id, conversationId));
  await pgDatabase.insert(pgSchema.conversation).values(conversation);
  const participants = await db
    .select()
    .from(d1Participant)
    .where(eq(d1Participant.conversationId, conversationId));
  await pgDatabase.insert(pgSchema.conversationParticipant).values(participants);
  const [message] = await db.select().from(d1Message).where(eq(d1Message.id, messageId));
  await pgDatabase.insert(pgSchema.message).values(message);
  const attachment = {
    id: crypto.randomUUID(),
    messageId,
    kind: "image" as const,
    mediaPath: "/media/messages/trip/photo.png",
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
  };
  await db.insert(d1MessageAttachment).values(attachment);
  await pgDatabase.insert(pgSchema.messageAttachment).values(attachment);
  await db.insert(d1Notification).values({
    recipientId: bob.id,
    actorId: alice.id,
    type: "follow",
  });
  await notificationInsert(pgDatabase, {
    recipientId: bob.id,
    actorId: alice.id,
    type: "follow",
  });
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

it("reports the trips for every message and notification call", async () => {
  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  const pgCounter = await countingPg(pgDb);
  const trips: { call: string; d1: number; pg: number }[] = [];
  const pair = async <A, B>(name: string, d1Run: () => Promise<A>, pgRun: () => Promise<B>) => {
    await d1Run();
    const d1Count = d1.take();
    await pgRun();
    const pgCount = pgCounter.take();
    trips.push({ call: name, d1: d1Count, pg: pgCount });
  };
  try {
    await pair(
      "inbox",
      () =>
        call(
          appRouter.message.conversations,
          { limit: 20 },
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => listConversations(pgCounter.db, { viewerId: bob.id, limit: 20 }),
    );
    await pair(
      "thread",
      () =>
        call(
          appRouter.message.thread,
          { conversationId, limit: 20 },
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => getMessageThread(pgCounter.db, { viewerId: bob.id, conversationId, limit: 20 }),
    );
    await pair(
      "send",
      () =>
        call(
          appRouter.message.send,
          { recipientId: bob.id, body: "trip again" },
          { context: { ...contextFor(alice, createRateLimiter()), db: d1Db } },
        ),
      () =>
        sendMessage(pgCounter.db, {
          senderId: alice.id,
          recipientId: bob.id,
          body: "trip again",
        }),
    );
    await pair(
      "mark read",
      () =>
        call(
          appRouter.message.markRead,
          { conversationId, lastSeenMessageId: messageId },
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () =>
        markMessageRead(pgCounter.db, {
          viewerId: bob.id,
          conversationId,
          lastSeenMessageId: messageId,
        }),
    );
    await pair(
      "message media",
      () => d1CanViewMedia(d1Db, "messages/trip/photo.png", bob.id),
      () => pgCanViewMedia(pgCounter.db, "messages/trip/photo.png", bob.id),
    );
    await pair(
      "message unread count",
      () =>
        call(
          appRouter.message.unreadCount,
          {},
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => messageUnreadCount(pgCounter.db, bob.id),
    );
    await pair(
      "notifications page",
      () =>
        call(
          appRouter.notification.list,
          { limit: 20 },
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => listNotifications(pgCounter.db, { viewerId: bob.id, limit: 20 }),
    );
    await pair(
      "notifications badge",
      () =>
        call(
          appRouter.notification.unreadCount,
          {},
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => unreadNotificationCount(pgCounter.db, bob.id),
    );
    await pair(
      "notifications mark read",
      () =>
        call(
          appRouter.notification.markRead,
          {},
          { context: { ...contextFor(bob, createRateLimiter()), db: d1Db } },
        ),
      () => markNotificationsRead(pgCounter.db, bob.id),
    );

    console.log("message trips (D1 vs Postgres):", JSON.stringify(trips));
    const byName = new Map(trips.map((trip) => [trip.call, trip.pg]));
    expect(byName.get("inbox")).toBeLessThanOrEqual(2);
    expect(byName.get("thread")).toBeLessThanOrEqual(3);
    expect(byName.get("send")).toBeLessThanOrEqual(6);
    expect(byName.get("message media")).toBeLessThanOrEqual(1);
    expect(byName.get("mark read")).toBeLessThanOrEqual(4);
    expect(byName.get("notifications page")).toBeLessThanOrEqual(3);
    expect(byName.get("notifications badge")).toBeLessThanOrEqual(3);
    expect(byName.get("notifications mark read")).toBeLessThanOrEqual(3);
  } finally {
    pgCounter.close();
  }
}, 60_000);
