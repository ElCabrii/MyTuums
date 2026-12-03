import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { EmailSender } from "../context.js";
import {
  banUser,
  removePost,
  restorePost,
  setRole,
  suspendUser,
  unbanUser,
} from "./moderation-actions.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { resolveModerationCase } from "./moderation-queue.js";
import { reportContent } from "./moderation.js";

/**
 * Every transactional moderation writer is forced through one 40P01 after its
 * callback. The retry must produce the same committed result as a clean run.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;
const signer = createAppealTokenSigner("moderation-retry-secret-32-characters");
const emailSender: EmailSender = { send: () => Promise.resolve() };
const context = (database: PgDatabase) => ({
  db: database,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "retry",
});

function flaky() {
  const target = createPgDatabase(pgDb.pool);
  const transaction = target.transaction.bind(target);
  let tries = 0;
  target.transaction = (run) =>
    transaction(async (tx) => {
      const result = await run(tx);
      tries += 1;
      if (tries === 1) {
        throw Object.assign(new Error("deadlock"), { code: "40P01" });
      }
      return result;
    });
  return { db: target, tries: () => tries };
}

async function user(id: string, role = "user") {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1,$1,$1||'@x.test',true,$1,$2)`,
    [id, role],
  );
}
async function post(id: string, authorId: string) {
  await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'retry')`, [
    id,
    authorId,
  ]);
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("r-admin", "admin");
  await user("r-staff", "staff");
  await user("r-target");
});
afterAll(async () => {
  await pgDb.drop();
});

it("retries ban once and commits", async () => {
  const target = `r-ban-${randomUUID()}`;
  await user(target);
  const retry = flaky();
  await banUser(context(retry.db), {
    userId: target,
    actorId: "r-admin",
    actorRole: "admin",
    reason: "retry",
  });
  expect(retry.tries()).toBe(2);
  const [row] = await db.select().from(pg.user).where(eq(pg.user.id, target));
  expect(row?.banned).toBe(true);
});

it("retries suspend, unban and role once", async () => {
  const target = `r-user-${randomUUID()}`;
  await user(target);
  const suspend = flaky();
  await suspendUser(context(suspend.db), {
    userId: target,
    actorId: "r-admin",
    actorRole: "admin",
    reason: "retry",
    durationSeconds: 3600,
  });
  expect(suspend.tries()).toBe(2);
  const unban = flaky();
  await unbanUser(context(unban.db), {
    userId: target,
    actorId: "r-admin",
    actorRole: "admin",
    note: "retry",
  });
  expect(unban.tries()).toBe(2);
  const role = flaky();
  await setRole(context(role.db), {
    userId: target,
    actorId: "r-admin",
    actorRole: "admin",
    role: "moderator",
  });
  expect(role.tries()).toBe(2);
});

it("retries remove and restore once", async () => {
  const author = `r-author-${randomUUID()}`;
  const id = randomUUID();
  await user(author);
  await post(id, author);
  const remove = flaky();
  await removePost(context(remove.db), {
    postId: id,
    actorId: "r-admin",
    actorRole: "admin",
    reason: "retry",
  });
  expect(remove.tries()).toBe(2);
  const restore = flaky();
  await restorePost(context(restore.db), {
    postId: id,
    actorId: "r-admin",
    actorRole: "admin",
    note: "retry",
  });
  expect(restore.tries()).toBe(2);
});

it("retries report, resolve, intake and review once", async () => {
  const author = `r-rep-${randomUUID()}`;
  const id = randomUUID();
  await user(author);
  await post(id, author);
  // A report is one autocommit upsert, not a transaction: nothing to retry.
  await reportContent(db, {
    reporterId: "r-target",
    targetType: "post",
    targetId: id,
    reason: "spam",
  });

  const resolve = flaky();
  await resolveModerationCase(context(resolve.db), {
    targetType: "post",
    targetId: id,
    outcome: "dismissed",
    note: "retry",
    actorId: "r-admin",
    emailLocale: "en",
  });
  expect(resolve.tries()).toBe(2);

  const target = `r-appeal-${randomUUID()}`;
  await user(target);
  await banUser(context(db), {
    userId: target,
    actorId: "r-admin",
    actorRole: "admin",
    reason: "retry",
  });
  const [action] = await db
    .select()
    .from(pg.moderationAction)
    .where(eq(pg.moderationAction.targetId, target))
    .limit(1);
  if (!action) throw new Error("no ban action");
  const token = await signer.sign({
    purpose: "appeal",
    actionId: action.id,
    userId: target,
    nonce: randomUUID(),
    iat: Math.floor(Date.now() / 1000),
  });
  const intake = flaky();
  const opened = await openAppeal(intake.db, {
    token,
    reason: "please review this",
    appealToken: signer,
  });
  expect(intake.tries()).toBe(2);
  const review = flaky();
  await reviewAppeal(context(review.db), {
    appealId: opened.appealId,
    outcome: "overturned",
    note: "retry",
    actorId: "r-staff",
    actorRole: "staff",
    emailLocale: "en",
  });
  expect(review.tries()).toBe(2);
});
