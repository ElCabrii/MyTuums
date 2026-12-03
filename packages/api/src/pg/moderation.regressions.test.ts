import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import { banUser } from "./moderation-actions.js";
import { moderatePost } from "./moderation-post.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { cleanupModerationEmails } from "./moderation-email.js";
import { reportContent } from "./moderation.js";

const signer = createAppealTokenSigner("moderation-regression-secret-32-chars");
let pgDb: PgTestDatabase;
let db: PgDatabase;
const sent: string[] = [];
const emailSender: EmailSender = {
  send: (email) => {
    sent.push(email.to);
    return Promise.resolve();
  },
};
const context = () => ({
  db,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "regression",
});

async function user(id: string, role = "user") {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1,$1,$1||'@x.test',true,$1,$2) on conflict (id) do nothing`,
    [id, role],
  );
}
async function post(id: string, authorId: string) {
  await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'regression')`, [
    id,
    authorId,
  ]);
}
async function appealToken(actionId: string, userId: string) {
  return signer.sign({
    purpose: "appeal",
    actionId,
    userId,
    nonce: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
  });
}
async function latestAction(targetId: string, action?: string) {
  const [row] = await db
    .select()
    .from(pg.moderationAction)
    .where(
      action
        ? sql`${pg.moderationAction.targetId} = ${targetId} and ${pg.moderationAction.action} = ${action}`
        : eq(pg.moderationAction.targetId, targetId),
    )
    .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
    .limit(1);
  return row;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("r-admin", "admin");
  await user("r-staff", "staff");
  await user("r-mod", "moderator");
  await user("r-plain");
});
afterAll(async () => {
  await pgDb.drop();
});

describe("review regressions", () => {
  it("allows a review when the original moderator's account was deleted", async () => {
    const target = `r-deleted-mod-${randomUUID()}`;
    const mod = `r-gone-mod-${randomUUID()}`;
    await user(target);
    await user(mod, "staff");
    await banUser(context(), {
      userId: target,
      actorId: mod,
      actorRole: "moderator",
      reason: "regression",
    });
    await db.delete(pg.user).where(eq(pg.user.id, mod));
    const action = await latestAction(target, "user_banned");
    const token = await appealToken(action.id, target);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    const result = await reviewAppeal(context(), {
      appealId: opened.appealId,
      outcome: "upheld",
      note: "ok",
      actorId: "r-staff",
      actorRole: "staff",
      emailLocale: "en",
    });
    expect(result.status).toBe("upheld");
  });

  it("upholds an appeal on a post its author deleted", async () => {
    const author = `r-uphold-${randomUUID()}`;
    const id = randomUUID();
    await user(author);
    await post(id, author);
    await moderatePost(context().db, {
      postId: id,
      actorId: "r-mod",
      actorRole: "moderator",
      reason: "regression",
      operation: "remove",
    });
    await db.update(pg.post).set({ deletedAt: new Date() }).where(eq(pg.post.id, id));
    const action = await latestAction(id, "post_removed");
    const token = await appealToken(action.id, author);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    const result = await reviewAppeal(context(), {
      appealId: opened.appealId,
      outcome: "upheld",
      note: "ok",
      actorId: "r-staff",
      actorRole: "staff",
      emailLocale: "en",
    });
    expect(result.status).toBe("upheld");
  });

  it("refuses a plain user before withdrawing an author-deleted post's appeal", async () => {
    const author = `r-plain-${randomUUID()}`;
    const id = randomUUID();
    await user(author);
    await post(id, author);
    await moderatePost(context().db, {
      postId: id,
      actorId: "r-mod",
      actorRole: "moderator",
      reason: "regression",
      operation: "remove",
    });
    await db.update(pg.post).set({ deletedAt: new Date() }).where(eq(pg.post.id, id));
    const action = await latestAction(id, "post_removed");
    const token = await appealToken(action.id, author);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    await expect(
      reviewAppeal(context(), {
        appealId: opened.appealId,
        outcome: "overturned",
        note: "no",
        actorId: "r-plain",
        actorRole: "user",
        emailLocale: "en",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const [row] = await db.select().from(pg.appeal).where(eq(pg.appeal.id, opened.appealId));
    expect(row?.status).toBe("open");
  });

  it("does not delete sessions when a ban is overturned", async () => {
    const target = `r-session-${randomUUID()}`;
    await user(target);
    await banUser(context(), {
      userId: target,
      actorId: "r-admin",
      actorRole: "admin",
      reason: "regression",
    });
    // A banned person cannot log in any more, so the rule is off for this one insert.
    await pgDb.pool.query("alter table session disable trigger session_refuse_banned");
    await pgDb.pool.query(
      `insert into session (id, user_id, expires_at, token)
       values ($1,$2,clock_timestamp() + interval '1 day',$1)`,
      [randomUUID(), target],
    );
    await pgDb.pool.query("alter table session enable trigger session_refuse_banned");
    const action = await latestAction(target, "user_banned");
    const token = await appealToken(action.id, target);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    await reviewAppeal(context(), {
      appealId: opened.appealId,
      outcome: "overturned",
      note: "ok",
      actorId: "r-staff",
      actorRole: "staff",
      emailLocale: "en",
    });
    expect(await db.select().from(pg.session).where(eq(pg.session.userId, target))).toHaveLength(1);
  });

  it("does not close appeals when closeAppeals is false", async () => {
    const author = `r-close-${randomUUID()}`;
    const id = randomUUID();
    await user(author);
    await post(id, author);
    await moderatePost(db, {
      postId: id,
      actorId: "r-mod",
      actorRole: "moderator",
      reason: "regression",
      operation: "remove",
      closeAppeals: true,
    });
    const action = await latestAction(id, "post_removed");
    const token = await appealToken(action.id, author);
    const opened = await openAppeal(db, {
      token,
      reason: "please review this",
      appealToken: signer,
    });
    await moderatePost(db, {
      postId: id,
      actorId: "r-mod",
      actorRole: "moderator",
      operation: "restore",
      closeAppeals: false,
    });
    const [row] = await db.select().from(pg.appeal).where(eq(pg.appeal.id, opened.appealId));
    expect(row?.status).toBe("open");
  });
});

describe("cleanup lease regression", () => {
  it("does not let leased exhausted rows hide unleased ones", async () => {
    const recipient = `r-lease-${randomUUID()}`;
    await user(recipient);
    await pgDb.pool.query(
      `insert into moderation_email
        (id, source_id, user_id, locale, content, attempts, next_attempt_at,
         lease_id, lease_until, created_at, expires_at)
       select gen_random_uuid()::text, gen_random_uuid()::text, $1, 'en',
         '{"kind":"post_restored"}'::jsonb, 6, clock_timestamp(),
         gen_random_uuid()::text, clock_timestamp() + interval '10 minutes',
         clock_timestamp(), clock_timestamp() + interval '1 day'
       from generate_series(1, 100)`,
      [recipient],
    );
    await db.insert(pg.moderationEmail).values({
      id: randomUUID(),
      sourceId: randomUUID(),
      userId: recipient,
      locale: "en",
      content: { kind: "post_restored" },
      attempts: 6,
      createdAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp() + interval '1 day'`,
    });
    const result = await cleanupModerationEmails(db);
    expect(result.failed).toBeGreaterThanOrEqual(1);
  });
});

describe("report writer deletion", () => {
  it("gives a clean answer when the reporter is deleted during the report", async () => {
    const reporter = `r-report-reporter-${randomUUID()}`;
    const target = `r-report-target-${randomUUID()}`;
    await user(reporter);
    await user(target);
    const other = await pgDb.pool.connect();
    try {
      await other.query("begin");
      await other.query(`delete from "user" where id = $1`, [reporter]);
      const pending = reportContent(db, {
        reporterId: reporter,
        targetType: "user",
        targetId: target,
        reason: "underage",
      }).then(
        () => ({ ok: true as const }),
        (error: Error) => {
          // SAFETY: oRPC errors carry their code as a string.
          const { code } = error as { code?: string };
          return { ok: false as const, code };
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await other.query("commit");
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).not.toBeUndefined();
    } finally {
      other.release();
    }
  });
});

describe("appeal intake target lock", () => {
  it("cannot keep an appeal open on a ban lifted at the same moment", async () => {
    const target = `r-intake-${randomUUID()}`;
    await user(target);
    await banUser(context(), {
      userId: target,
      actorId: "r-admin",
      actorRole: "admin",
      reason: "regression",
    });
    const action = await latestAction(target, "user_banned");
    const token = await appealToken(action.id, target);
    const other = await pgDb.pool.connect();
    try {
      await other.query("begin");
      await other.query(
        `update "user" set banned = false, ban_expires = null, ban_reason = null where id = $1`,
        [target],
      );
      const pending = openAppeal(db, {
        token,
        reason: "please review this",
        appealToken: signer,
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: Error) => {
          // SAFETY: oRPC errors carry their code as a string.
          const { code } = error as { code?: string };
          return { ok: false as const, code };
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await other.query("commit");
      const result = await pending;
      if (result.ok) {
        const [row] = await db.select().from(pg.user).where(eq(pg.user.id, target));
        expect(row?.banned).toBe(true);
      } else {
        expect(result.code).not.toBeUndefined();
      }
    } finally {
      other.release();
    }
  });
});
