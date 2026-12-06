import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { moderationAction, notification, notificationLastSeen } from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import {
  clearNotifications,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "./notifications.js";
import { pruneExpiredNotifications } from "./notification-retention.js";

/**
 * The notification lifecycle on Postgres: concurrent page opens, the badge
 * damper, bounded retention, deletion, and the visibility rules. Results match
 * D1's `notification-lifecycle.int.test.ts` and `notifications.int.test.ts`.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function user(id: string) {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'user')
     on conflict (id) do nothing`,
    [id],
  );
}

async function notice(values: {
  recipientId: string;
  actorId?: string | null;
  type: "like" | "reply" | "follow" | "follow_request" | "moderation" | "video_failed";
  postId?: string | null;
  actionId?: string | null;
  videoId?: string | null;
  createdAt?: Date;
}) {
  const rowValues: typeof notification.$inferInsert = {
    id: randomUUID(),
    recipientId: values.recipientId,
    actorId: values.actorId ?? null,
    type: values.type,
    postId: values.postId ?? null,
    actionId: values.actionId ?? null,
    videoId: values.videoId ?? null,
  };
  if (values.createdAt) rowValues.createdAt = values.createdAt;
  const [row] = await db.insert(notification).values(rowValues).returning({ id: notification.id });
  return row.id;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  for (const id of ["r-1", "r-2", "r-3", "r-4", "r-5", "a-1", "a-2", "a-3"]) await user(id);
});

afterAll(async () => {
  await pgDb.drop();
});

describe("mark read", () => {
  it("counts each newly read row once under concurrent page opens and leaves future rows unread", async () => {
    const recipient = "r-1";
    const actor = "a-1";
    const current = await notice({ recipientId: recipient, actorId: actor, type: "follow" });
    const future = await notice({
      recipientId: recipient,
      actorId: actor,
      type: "follow",
      createdAt: new Date(Date.now() + 3_600_000),
    });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => markNotificationsRead(db, recipient)),
    );
    expect(results.map(({ read }) => read).sort()).toEqual([0, 0, 0, 0, 0, 1]);
    const page = await listNotifications(db, { viewerId: recipient });
    expect(page.items.map(({ id, read }) => ({ id, read }))).toEqual([
      { id: future, read: false },
      { id: current, read: true },
    ]);
  });

  it("never moves the cursor backwards", async () => {
    const recipient = "a-2";
    const actor = "a-1";
    await notice({ recipientId: recipient, actorId: actor, type: "follow" });
    await markNotificationsRead(db, recipient);
    const [ahead] = await db
      .update(notificationLastSeen)
      .set({ seenAt: new Date(Date.now() + 3_600_000) })
      .where(eq(notificationLastSeen.recipientId, recipient))
      .returning({ seenAt: notificationLastSeen.seenAt });
    const result = await markNotificationsRead(db, recipient);
    expect(result.read).toBe(0);
    const [after] = await db
      .select({ seenAt: notificationLastSeen.seenAt })
      .from(notificationLastSeen)
      .where(eq(notificationLastSeen.recipientId, recipient));
    expect(after.seenAt.getTime()).toBe(ahead.seenAt.getTime());
  });
});

describe("the badge damper", () => {
  it("collapses a same-actor same-type minute but never dampens actionable or system rows", async () => {
    const recipient = "a-3";
    const actor = "a-1";
    const [post] = await pgDb.pool
      .query<{ id: string }>(
        `insert into post (id, author_id, content) values ($1, $2, 'own post') returning id`,
        [randomUUID(), recipient],
      )
      .then((result) => result.rows);
    const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    await notice({
      recipientId: recipient,
      actorId: actor,
      type: "like",
      postId: post.id,
      createdAt: minute,
    });
    await notice({
      recipientId: recipient,
      actorId: actor,
      type: "like",
      postId: post.id,
      createdAt: minute,
    });
    await notice({
      recipientId: recipient,
      actorId: actor,
      type: "follow_request",
      createdAt: minute,
    });
    await notice({
      recipientId: recipient,
      actorId: actor,
      type: "follow_request",
      createdAt: minute,
    });
    await notice({
      recipientId: recipient,
      type: "video_failed",
      videoId: randomUUID(),
      createdAt: minute,
    });
    await notice({
      recipientId: recipient,
      type: "video_failed",
      videoId: randomUUID(),
      createdAt: minute,
    });
    expect(await unreadNotificationCount(db, recipient)).toEqual({ unreadCount: 5 });
    const page = await listNotifications(db, { viewerId: recipient });
    expect(page.items).toHaveLength(6);
    expect(page.items.every((item) => !item.read)).toBe(true);
    expect(
      page.items.filter((item) => item.type === "video_failed").map((item) => item.actor),
    ).toEqual([null, null]);
  });
});

describe("retention", () => {
  it("prunes in bounded restartable steps without losing moderation notices or read cursors", async () => {
    const recipient = "r-2";
    const actor = "a-1";
    const old = new Date(Date.now() - 100 * 86_400_000);
    const [action] = await pgDb.pool
      .query<{ id: string }>(
        `insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details, created_at)
         values ($1, 'user_banned', 'a-3', 'user', $2, 'retention fixture', '{}'::jsonb, $3)
         returning id`,
        [randomUUID(), recipient, old],
      )
      .then((result) => result.rows);
    const retained = await notice({
      recipientId: recipient,
      type: "moderation",
      actionId: action.id,
      createdAt: old,
    });
    await pgDb.pool.query(
      `insert into notification (id, recipient_id, actor_id, type, created_at)
       select gen_random_uuid()::text, $1, $2, 'follow', $3
       from generate_series(1, 251)`,
      [recipient, actor, old],
    );
    await markNotificationsRead(db, recipient);
    const [cursor] = await db
      .select()
      .from(notificationLastSeen)
      .where(eq(notificationLastSeen.recipientId, recipient));
    const fresh = await notice({
      recipientId: recipient,
      actorId: actor,
      type: "follow",
      createdAt: new Date(cursor.seenAt.getTime() + 1),
    });

    expect(await pruneExpiredNotifications(db)).toEqual({ deletedCount: 250, hasMore: true });
    expect(await pruneExpiredNotifications(db)).toEqual({ deletedCount: 1, hasMore: false });
    expect(await pruneExpiredNotifications(db)).toEqual({ deletedCount: 0, hasMore: false });
    const page = await listNotifications(db, { viewerId: recipient });
    expect(page.items.map(({ id, read }) => ({ id, read }))).toEqual([
      { id: fresh, read: false },
      { id: retained, read: true },
    ]);
    expect(
      await db
        .select()
        .from(notificationLastSeen)
        .where(eq(notificationLastSeen.recipientId, recipient)),
    ).toEqual([cursor]);
    expect(
      await db.select().from(moderationAction).where(eq(moderationAction.id, action.id)),
    ).toHaveLength(1);
  });
});

describe("visibility and deletion", () => {
  it("hides a blocked or banned actor and a post its author deleted, and restores on release", async () => {
    const recipient = "r-3";
    const actor = "a-2";
    const post = randomUUID();
    await pgDb.pool.query(`insert into post (id, author_id, content) values ($1, $2, 'words')`, [
      post,
      recipient,
    ]);
    await notice({ recipientId: recipient, actorId: actor, type: "like", postId: post });
    await pgDb.pool.query(`insert into user_block (blocker_id, blocked_id) values ($1, $2)`, [
      recipient,
      actor,
    ]);
    expect((await listNotifications(db, { viewerId: recipient })).items).toHaveLength(0);
    expect(await unreadNotificationCount(db, recipient)).toEqual({ unreadCount: 0 });
    await pgDb.pool.query(`delete from user_block where blocker_id = $1 and blocked_id = $2`, [
      recipient,
      actor,
    ]);
    expect((await listNotifications(db, { viewerId: recipient })).items).toHaveLength(1);
    await pgDb.pool.query(`update "user" set banned = true, ban_expires = null where id = $1`, [
      actor,
    ]);
    expect((await listNotifications(db, { viewerId: recipient })).items).toHaveLength(0);
    await pgDb.pool.query(`update "user" set banned = false where id = $1`, [actor]);
    await pgDb.pool.query(`update post set deleted_at = clock_timestamp() where id = $1`, [post]);
    expect((await listNotifications(db, { viewerId: recipient })).items).toHaveLength(0);
  });

  it("deletes only the caller's own rows and clears one recipient at a time", async () => {
    const first = "r-4";
    const second = "r-5";
    const actor = "a-3";
    await notice({ recipientId: first, actorId: actor, type: "follow" });
    await notice({ recipientId: second, actorId: actor, type: "follow" });
    const [row] = (await listNotifications(db, { viewerId: first })).items;
    await expect(deleteNotification(db, second, row.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await deleteNotification(db, first, row.id);
    expect((await listNotifications(db, { viewerId: first })).items).toHaveLength(0);
    expect((await listNotifications(db, { viewerId: second })).items).toHaveLength(1);
    expect(await clearNotifications(db, second)).toEqual({ deletedCount: 1 });
    expect(await clearNotifications(db, second)).toEqual({ deletedCount: 0 });
  });
});
