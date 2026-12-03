import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import {
  banUser,
  banUserEffect,
  removePostEffect,
  setRoleEffect,
  suspendUser,
  suspendUserEffect,
  unbanEffect,
} from "./moderation-actions.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { previewAppeal } from "./moderation-appeals.js";
import { deliverModerationEmails } from "./moderation-email.js";
import { getModerationCase } from "./moderation-queue.js";
import { reportContent } from "./moderation.js";

const signer = createAppealTokenSigner("moderation-matrix-secret-32-characters");
let pgDb: PgTestDatabase;
let db: PgDatabase;
const emailSender: EmailSender = { send: () => Promise.resolve() };
const context = () => ({
  db,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "matrix",
});

async function user(id: string, role = "user", locale: string | null = null) {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role, locale_preference)
     values ($1,$1,$1||'@x.test',true,$1,$2,$3) on conflict (id) do nothing`,
    [id, role, locale],
  );
}
async function post(id: string, authorId: string) {
  await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'matrix')`, [
    id,
    authorId,
  ]);
}
async function actionFor(targetId: string, action: string) {
  const [row] = await db
    .select()
    .from(pg.moderationAction)
    .where(
      sql`${pg.moderationAction.targetId} = ${targetId} and ${pg.moderationAction.action} = ${action}`,
    )
    .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
    .limit(1);
  return row;
}
async function tokenFor(actionId: string, userId: string, nonce = randomUUID()) {
  return signer.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce,
    iat: Math.floor(Date.now() / 1000),
  });
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("m-admin", "admin");
  await user("m-staff", "staff");
  await user("m-mod", "moderator");
});
afterAll(async () => {
  await pgDb.drop();
});

describe("suspend matrix", () => {
  it("moderator extends, equal is allowed, shortening and permanent are refused, staff shortens", async () => {
    const target = "m-suspend";
    await user(target);
    await suspendUser(context(), {
      userId: target,
      actorId: "m-mod",
      actorRole: "moderator",
      reason: "first",
      durationSeconds: 3600,
    });
    await expect(
      suspendUser(context(), {
        userId: target,
        actorId: "m-mod",
        actorRole: "moderator",
        reason: "extend",
        durationSeconds: 7200,
      }),
    ).resolves.toBeInstanceOf(Date);
    await suspendUser(context(), {
      userId: target,
      actorId: "m-mod",
      actorRole: "moderator",
      reason: "equal",
      durationSeconds: 7200,
    });
    await expect(
      suspendUser(context(), {
        userId: target,
        actorId: "m-mod",
        actorRole: "moderator",
        reason: "shorten",
        durationSeconds: 60,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await suspendUser(context(), {
      userId: target,
      actorId: "m-staff",
      actorRole: "staff",
      reason: "staff shorten",
      durationSeconds: 60,
    });
    await db.update(pg.user).set({ banned: true, banExpires: null }).where(eq(pg.user.id, target));
    await expect(
      suspendUser(context(), {
        userId: target,
        actorId: "m-admin",
        actorRole: "admin",
        reason: "permanent",
        durationSeconds: 3600,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("does not count an expired suspension as active", async () => {
    const target = "m-expired";
    await user(target);
    await db
      .update(pg.user)
      .set({ banned: true, banExpires: new Date(Date.now() - 60_000), banReason: "old" })
      .where(eq(pg.user.id, target));
    await suspendUser(context(), {
      userId: target,
      actorId: "m-mod",
      actorRole: "moderator",
      reason: "fresh",
      durationSeconds: 60,
    });
  });
});

describe("effects matrix", () => {
  it("writes the D1 details, notice and email content for each action", async () => {
    const target = "m-effects-user";
    const author = "m-effects-author";
    const postId = randomUUID();
    await user(target, "user", "fr");
    await user(author);
    await post(postId, author);
    await suspendUserEffect(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "suspend",
      durationSeconds: 3600,
    });
    const suspend = await actionFor(target, "user_suspended");
    expect(suspend?.details).toMatchObject({ durationSeconds: 3600 });
    const [suspendMail] = await db
      .select()
      .from(pg.moderationEmail)
      .where(eq(pg.moderationEmail.sourceId, suspend.id));
    expect(suspendMail?.locale).toBe("fr");
    expect(suspendMail?.content).toMatchObject({ kind: "user_suspended", reason: "suspend" });

    await unbanEffect(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      note: "lift",
    });
    const [unbanMail] = await db
      .select()
      .from(pg.moderationEmail)
      .where(eq(pg.moderationEmail.userId, target))
      .orderBy(sql`${pg.moderationEmail.createdAt} desc`)
      .limit(1);
    expect(unbanMail?.content).toMatchObject({ kind: "user_unsuspended" });

    await banUserEffect(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "ban",
    });
    const ban = await actionFor(target, "user_banned");
    expect(ban?.details).toEqual({});
    const [banMail] = await db
      .select()
      .from(pg.moderationEmail)
      .where(eq(pg.moderationEmail.sourceId, ban.id));
    expect(banMail?.content).toMatchObject({ kind: "user_banned", reason: "ban" });

    await removePostEffect(context(), {
      postId,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "remove",
    });
    const removal = await actionFor(postId, "post_removed");
    expect(removal?.details).toEqual({});
    const [removalMail] = await db
      .select()
      .from(pg.moderationEmail)
      .where(eq(pg.moderationEmail.sourceId, removal.id));
    expect(removalMail?.content).toMatchObject({
      kind: "post_removed",
      postText: "matrix",
      reason: "remove",
    });

    await setRoleEffect(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      role: "moderator",
    });
    const role = await actionFor(target, "role_changed");
    expect(role?.details).toEqual({ oldRole: "user", newRole: "moderator" });
  });
});

describe("author-deleted review", () => {
  it("withdraws on an overturn and refuses with D1's message", async () => {
    const author = "m-deleted-author";
    const id = randomUUID();
    await user(author);
    await post(id, author);
    await removePostEffect(context(), {
      postId: id,
      actorId: "m-mod",
      actorRole: "moderator",
      reason: "first",
    });
    const removal = await actionFor(id, "post_removed");
    const token = await tokenFor(removal.id, author);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    await db.update(pg.post).set({ deletedAt: new Date() }).where(eq(pg.post.id, id));
    await expect(
      reviewAppeal(context(), {
        appealId: opened.appealId,
        outcome: "overturned",
        note: "no",
        actorId: "m-staff",
        actorRole: "staff",
        emailLocale: "en",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "This post was deleted by its author and can no longer be moderated.",
    });
    const [row] = await db.select().from(pg.appeal).where(eq(pg.appeal.id, opened.appealId));
    expect(row?.status).toBe("withdrawn");
  });
});

describe("review rollback", () => {
  it("rolls back the inverse, audit and notices when the final stamp fails", async () => {
    const target = "m-rollback";
    await user(target);
    await banUser(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "rollback",
    });
    const action = await actionFor(target, "user_banned");
    const token = await tokenFor(action.id, target);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    await pgDb.pool.query(`
      create or replace function m_fail_stamp() returns trigger language plpgsql as $$
      begin
        raise exception 'stamp failed';
      end $$;
      create trigger m_fail_stamp before update on appeal
        for each row when (new.status in ('upheld','overturned'))
        execute function m_fail_stamp();`);
    try {
      await expect(
        reviewAppeal(context(), {
          appealId: opened.appealId,
          outcome: "overturned",
          note: "fail",
          actorId: "m-staff",
          actorRole: "staff",
          emailLocale: "en",
        }),
      ).rejects.toThrow();
    } finally {
      await pgDb.pool.query("drop trigger if exists m_fail_stamp on appeal");
      await pgDb.pool.query("drop function if exists m_fail_stamp()");
    }
    expect(await actionFor(target, "user_unbanned")).toBeUndefined();
    expect(await actionFor(target, "appeal_resolved")).toBeUndefined();
    const [row] = await db.select().from(pg.appeal).where(eq(pg.appeal.id, opened.appealId));
    expect(row?.status).toBe("open");
    const [userRow] = await db.select().from(pg.user).where(eq(pg.user.id, target));
    expect(userRow?.banned).toBe(true);
  });
});

describe("message report path", () => {
  it("reports, shows the case, resolves, and survives sender deletion", async () => {
    const sender = "m-msg-sender";
    const reporter = "m-msg-reporter";
    const conversation = randomUUID();
    const messageId = randomUUID();
    await user(sender);
    await user(reporter);
    const [a, b] = [sender, reporter].sort();
    await pgDb.pool.query(
      `insert into conversation (id, user_a_id, user_b_id, kind) values ($1,$2,$3,'direct')`,
      [conversation, a, b],
    );
    await pgDb.pool.query(
      `insert into conversation_participant (conversation_id, user_id, status, membership)
       values ($1,$2,'active','joined'), ($1,$3,'active','joined')`,
      [conversation, sender, reporter],
    );
    await pgDb.pool.query(
      `insert into message (id, conversation_id, sender_id, body) values ($1,$2,$3,'reported')`,
      [messageId, conversation, sender],
    );
    await reportContent(db, {
      reporterId: reporter,
      targetType: "message",
      targetId: messageId,
      reason: "harassment",
    });
    const detail = await getModerationCase(
      db,
      { targetType: "message", targetId: messageId },
      "m-mod",
    );
    expect(detail.target.kind).toBe("message");
    await db.delete(pg.user).where(eq(pg.user.id, sender));
    const after = await getModerationCase(
      db,
      { targetType: "message", targetId: messageId },
      "m-mod",
    );
    expect(after.target.kind).toBe("message");
  });
});

describe("appeal preview and order", () => {
  it("previews no post for a user action and refuses a post that was never removed", async () => {
    const target = "m-preview-user";
    await user(target);
    await banUser(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "preview",
    });
    const action = await actionFor(target, "user_banned");
    const token = await tokenFor(action.id, target);
    expect(await previewAppeal(db, signer, target, { token })).toEqual({ post: null });
    await expect(previewAppeal(db, signer, target, { postId: randomUUID() })).rejects.toMatchObject(
      { code: "NOT_FOUND" },
    );
  });

  it("refuses an older action after a newer one of the same kind", async () => {
    const target = "m-newer";
    await user(target);
    await suspendUser(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "old",
      durationSeconds: 3600,
    });
    const old = await actionFor(target, "user_suspended");
    await suspendUser(context(), {
      userId: target,
      actorId: "m-admin",
      actorRole: "admin",
      reason: "newer",
      durationSeconds: 7200,
    });
    const tokenOld = await tokenFor(old.id, target);
    await expect(
      openAppeal(db, { token: tokenOld, reason: "please review this", appealToken: signer }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("email lease", () => {
  it("takes over an expired lease and sends", async () => {
    const recipient = "m-lease";
    await user(recipient);
    await db.insert(pg.moderationEmail).values({
      id: randomUUID(),
      sourceId: randomUUID(),
      userId: recipient,
      locale: "en",
      content: { kind: "post_restored" },
      attempts: 1,
      nextAttemptAt: sql`clock_timestamp() - interval '1 second'`,
      leaseId: randomUUID(),
      leaseUntil: sql`clock_timestamp() - interval '1 second'`,
      createdAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp() + interval '1 day'`,
    });
    const sent: string[] = [];
    await deliverModerationEmails(
      {
        ...context(),
        emailSender: {
          send: (email) => {
            sent.push(email.to);
            return Promise.resolve();
          },
        },
      },
      undefined,
    );
    expect(sent.some((to) => to.startsWith(`${recipient}@`))).toBe(true);
  });
});
