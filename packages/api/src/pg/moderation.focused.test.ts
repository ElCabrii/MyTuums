import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import {
  moderationEmailInsert,
  deliverModerationEmails,
  cleanupModerationEmails,
} from "./moderation-email.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { banUser, removePost } from "./moderation-actions.js";
import {
  listAuditLog,
  listModerationTeam,
  purgeLinkCard,
  reportContent,
  searchModerationUsers,
} from "./moderation.js";
import { getModerationCase, listModerationQueue } from "./moderation-queue.js";

const signer = createAppealTokenSigner("moderation-focused-secret-32-characters");
let pgDb: PgTestDatabase;
let db: PgDatabase;
const sent: { to: string; subject: string }[] = [];
const emailSender: EmailSender = {
  send: (email) => {
    sent.push({ to: email.to, subject: email.subject });
    return Promise.resolve();
  },
};
const context = () => ({
  db,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "focused",
});

async function user(id: string, role = "user") {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1,$1,$1||'@x.test',true,$1,$2) on conflict (id) do nothing`,
    [id, role],
  );
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("f-admin", "admin");
  await user("f-staff", "staff");
  await user("f-target");
});
afterAll(async () => {
  await pgDb.drop();
});

describe("durable moderation email", () => {
  it("recovers a committed notice after its request disappears", async () => {
    const recipient = "f-recover";
    await user(recipient);
    await moderationEmailInsert(db, {
      sourceId: randomUUID(),
      recipientIds: [recipient],
      fallbackLocale: "en",
      content: { kind: "post_restored" },
    });
    sent.length = 0;
    const result = await deliverModerationEmails(context());
    expect(result.sent).toBeGreaterThanOrEqual(1);
    expect(sent.some((email) => email.to.startsWith(`${recipient}@`))).toBe(true);
  });

  it("rolls back the notice with its cause", async () => {
    const recipient = "f-rollback";
    await user(recipient);
    await expect(
      db.transaction(async (tx) => {
        await moderationEmailInsert(tx, {
          sourceId: randomUUID(),
          recipientIds: [recipient],
          fallbackLocale: "en",
          content: { kind: "post_restored" },
        });
        throw new Error("cause failed");
      }),
    ).rejects.toThrow("cause failed");
    expect(
      await db.select().from(pg.moderationEmail).where(eq(pg.moderationEmail.userId, recipient)),
    ).toHaveLength(0);
  });

  it("keeps recipient order while an earlier notice backs off", async () => {
    const recipient = "f-order";
    await user(recipient);
    await db.insert(pg.moderationEmail).values([
      {
        id: randomUUID(),
        sourceId: randomUUID(),
        userId: recipient,
        locale: "en",
        content: { kind: "post_restored" },
        attempts: 1,
        nextAttemptAt: sql`clock_timestamp() + interval '10 minutes'`,
        createdAt: sql`clock_timestamp()`,
        expiresAt: sql`clock_timestamp() + interval '1 day'`,
      },
      {
        id: randomUUID(),
        sourceId: randomUUID(),
        userId: recipient,
        locale: "en",
        content: { kind: "post_restored" },
        attempts: 0,
        nextAttemptAt: sql`clock_timestamp() - interval '1 second'`,
        createdAt: sql`clock_timestamp()`,
        expiresAt: sql`clock_timestamp() + interval '1 day'`,
      },
    ]);
    sent.length = 0;
    await deliverModerationEmails(context());
    expect(sent.filter((email) => email.to.startsWith(`${recipient}@`))).toHaveLength(0);
    await db
      .update(pg.moderationEmail)
      .set({ failedAt: sql`clock_timestamp()` })
      .where(
        and(eq(pg.moderationEmail.userId, recipient), sql`${pg.moderationEmail.attempts} = 1`),
      );
    await deliverModerationEmails(context());
    expect(sent.filter((email) => email.to.startsWith(`${recipient}@`))).toHaveLength(1);
  });

  it("removes expired rows and retires exhausted attempts", async () => {
    const recipient = "f-cleanup";
    await user(recipient);
    await db.insert(pg.moderationEmail).values([
      {
        id: randomUUID(),
        sourceId: randomUUID(),
        userId: recipient,
        locale: "en",
        content: { kind: "post_restored" },
        createdAt: sql`clock_timestamp()`,
        expiresAt: sql`clock_timestamp() - interval '1 second'`,
      },
      {
        id: randomUUID(),
        sourceId: randomUUID(),
        userId: recipient,
        locale: "en",
        content: { kind: "post_restored" },
        attempts: 6,
        createdAt: sql`clock_timestamp()`,
        expiresAt: sql`clock_timestamp() + interval '1 day'`,
      },
    ]);
    const result = await cleanupModerationEmails(db);
    expect(result.removed).toBeGreaterThanOrEqual(1);
    expect(result.failed).toBeGreaterThanOrEqual(1);
  });
});

describe("appeals", () => {
  async function bannedWithToken(userId: string) {
    await user(userId);
    await banUser(context(), {
      userId,
      actorId: "f-admin",
      actorRole: "admin",
      reason: "appeal fixture",
    });
    const [action] = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.targetId, userId))
      .orderBy(sql`${pg.moderationAction.createdAt} desc`)
      .limit(1);
    if (!action) throw new Error("no action");
    const token = await signer.sign({
      purpose: "appeal",
      actionId: action.id,
      userId,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    return { action, token };
  }

  it("spends a token once and one action gets one appeal", async () => {
    const { token } = await bannedWithToken("f-appeal-once");
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    expect(opened.status).toBe("open");
    await expect(
      openAppeal(db, { token, reason: "please review this", appealToken: signer }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const [action] = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.targetId, "f-appeal-once"))
      .orderBy(sql`${pg.moderationAction.createdAt} desc`)
      .limit(1);
    const second = await signer.sign({
      purpose: "appeal",
      actionId: action.id,
      userId: "f-appeal-once",
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    await expect(
      openAppeal(db, { token: second, reason: "please review this", appealToken: signer }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses an expired token", async () => {
    const { action } = await bannedWithToken("f-appeal-expired");
    const token = await signer.sign({
      purpose: "appeal",
      actionId: action.id,
      userId: "f-appeal-expired",
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000) - 8 * 24 * 60 * 60,
    });
    await expect(
      openAppeal(db, { token, reason: "please review this", appealToken: signer }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses an appeal on an action already undone", async () => {
    const author = "f-undone-author";
    const id = randomUUID();
    await user(author);
    await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'gone')`, [
      id,
      author,
    ]);
    await removePost(context(), {
      postId: id,
      actorId: "f-admin",
      actorRole: "admin",
      reason: "appeal fixture",
    });
    await db.update(pg.post).set({ removedAt: null }).where(eq(pg.post.id, id));
    await expect(
      openAppeal(db, {
        postId: id,
        reason: "please review this",
        sessionUserId: author,
        appealToken: signer,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("overturning an appeal restores the post and records one outcome", async () => {
    const author = "f-overturn";
    const id = randomUUID();
    await user(author);
    await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'gone')`, [
      id,
      author,
    ]);
    await removePost(context(), {
      postId: id,
      actorId: "f-admin",
      actorRole: "admin",
      reason: "appeal fixture",
    });
    const opened = await openAppeal(db, {
      postId: id,
      reason: "please review this",
      sessionUserId: author,
      appealToken: signer,
    });
    const result = await reviewAppeal(context(), {
      appealId: opened.appealId,
      outcome: "overturned",
      note: "ok",
      actorId: "f-staff",
      actorRole: "staff",
      emailLocale: "en",
    });
    expect(result.status).toBe("overturned");
    const [row] = await db.select().from(pg.post).where(eq(pg.post.id, id));
    expect(row?.removedAt).toBeNull();
    const [appeal] = await db.select().from(pg.appeal).where(eq(pg.appeal.id, opened.appealId));
    expect(appeal?.status).toBe("overturned");
  });
});

describe("moderation gates", () => {
  it("refuses a plain user every moderation read before its heavy query runs", async () => {
    await expect(listAuditLog(db, { viewerId: "f-target", limit: 5 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(listModerationTeam(db, "f-target")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(searchModerationUsers(db, "f", "f-target")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(listModerationQueue(db, { viewerId: "f-target", limit: 5 })).rejects.toMatchObject(
      { code: "FORBIDDEN" },
    );
    await expect(
      getModerationCase(db, { targetType: "user", targetId: "f-admin" }, "f-target"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const captured: string[] = [];
    const logged = drizzle(pgDb.pool, {
      schema: pg,
      logger: {
        logQuery(query) {
          captured.push(query);
        },
      },
    });
    await expect(listAuditLog(logged, { viewerId: "f-target", limit: 5 })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(captured.some((query) => query.includes('from "moderation_action"'))).toBe(false);
    expect(captured.some((query) => query.includes('from "user"'))).toBe(true);
  });

  it("checks the target's kind before treating a caller id as that kind", async () => {
    const postId = randomUUID();
    await pgDb.pool.query(
      `insert into post (id, author_id, content) values ($1, 'f-target', 'kind')`,
      [postId],
    );
    await expect(
      reportContent(db, {
        reporterId: "f-target",
        targetType: "post",
        targetId: "f-admin",
        reason: "spam",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      reportContent(db, {
        reporterId: "f-target",
        targetType: "user",
        targetId: postId,
        reason: "underage",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      removePost(context(), {
        postId: "f-admin",
        actorId: "f-admin",
        actorRole: "admin",
        reason: "kind",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a token whose action belongs to someone else", async () => {
    const subject = "f-token-owner";
    await user(subject);
    await banUser(context(), {
      userId: subject,
      actorId: "f-admin",
      actorRole: "admin",
      reason: "token",
    });
    const [action] = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.targetId, subject))
      .limit(1);
    const token = await signer.sign({
      purpose: "appeal",
      actionId: action.id,
      userId: "f-admin",
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    await expect(
      openAppeal(db, { token, reason: "please review this", appealToken: signer }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("audit retention", () => {
  it("keeps audit rows when the target's and then the actor's account are deleted", async () => {
    const author = "f-audit-author";
    const mod = "f-audit-mod";
    const id = randomUUID();
    await user(author);
    await user(mod, "moderator");
    await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'audit')`, [
      id,
      author,
    ]);
    await removePost(context(), {
      postId: id,
      actorId: mod,
      actorRole: "moderator",
      reason: "audit fixture",
    });
    const before = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.actorId, mod));
    expect(before).toHaveLength(1);
    await db.delete(pg.user).where(eq(pg.user.id, author));
    const afterTarget = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.id, before[0].id));
    expect(afterTarget).toEqual(before);
    await db.delete(pg.user).where(eq(pg.user.id, mod));
    const afterActor = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.id, before[0].id));
    expect(afterActor[0]).toMatchObject({ actorId: null, action: "post_removed" });
  });
});

describe("link-card purge", () => {
  it("nulls the card, records the actor and removes its image", async () => {
    const url = "https://purge.example/card";
    await pgDb.pool.query(
      `insert into link_card (id, url, domain, title, image_media_path, fetched_at)
       values ($1, $2, 'purge.example', 'title', '/media/link-cards/purge.png', clock_timestamp())`,
      [randomUUID(), url],
    );
    const removed: string[] = [];
    await purgeLinkCard(
      db,
      {
        remove: (key) => {
          removed.push(key);
          return Promise.resolve();
        },
      },
      { url, actorId: "f-admin", reason: "bad" },
    );
    const [card] = await db.select().from(pg.linkCard).where(eq(pg.linkCard.url, url));
    expect(card).toMatchObject({
      title: null,
      domain: null,
      purgedBy: "f-admin",
      purgedReason: "bad",
    });
    expect(card?.purgedAt).not.toBeNull();
    await expect(
      purgeLinkCard(db, null, { url, actorId: "f-admin", reason: "bad" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      purgeLinkCard(db, null, {
        url: "https://purge.example/missing",
        actorId: "f-admin",
        reason: "bad",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
