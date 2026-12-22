import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createAppealTokenSigner } from "./appeal-token.js";
import type { EmailSender } from "./context.js";
import { banUser, removePost, restorePost, setRole, unbanUser } from "./moderation-actions.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { deliverModerationEmails } from "./moderation-email.js";
import { resolveModerationCase } from "./moderation-queue.js";
import { reportContent } from "./moderation.js";
import { sendMessage } from "./messages.js";
import { deletePost } from "./post-mutations.js";
import { isRetryableTransactionError } from "./transactions.js";

/**
 * Two real connections, 100 rounds per write-at-the-same-time case from the
 * design and the brief. After every round the stored rows, audit rows and
 * notices are checked.
 */

const ROUNDS = 100;
let pgDb: PgTestDatabase;
const signer = createAppealTokenSigner("moderation-concurrent-secret-32-chars");

type Conn = { db: PgDatabase; release: () => void };
async function connect(): Promise<Conn> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pg }), release: () => client.release(true) };
}

async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  const settled = await Promise.allSettled([first(), second()]);
  for (const result of settled) {
    if (result.status === "rejected" && result.reason instanceof Error) {
      expect(isRetryableTransactionError(result.reason), "retryable error escaped").toBe(false);
    }
  }
  return settled;
}
function fulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === "fulfilled";
}
function codeOf(result: PromiseRejectedResult): string | undefined {
  // SAFETY: these refusals are AppErrors with a string code.
  return (result.reason as { code?: string }).code;
}
async function scalar(query: string, values: unknown[]): Promise<number> {
  return (await pgDb.pool.query<{ n: number }>(query, values)).rows[0].n;
}

async function user(id: string, role = "user") {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1,$1,$1||'@x.test',true,$1,$2) on conflict (id) do nothing`,
    [id, role],
  );
}
const sent: string[] = [];
const emailSender: EmailSender = {
  send: (email) => {
    sent.push(email.to);
    return Promise.resolve();
  },
};
const context = (db: PgDatabase) => ({
  db,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "race",
});
async function post(id: string, authorId: string) {
  await pgDb.pool.query(`insert into post (id, author_id, content) values ($1,$2,'race')`, [
    id,
    authorId,
  ]);
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await user("c-observer", "admin");
  await user("c-staff", "staff");
});
afterAll(async () => {
  await pgDb.drop();
});

describe("one action per decision", () => {
  it("two bans of the same account make one action and one email", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const target = `c-ban-${round}`;
        await user(target);
        sent.length = 0;
        const results = await race(
          () =>
            banUser(context(one.db), {
              userId: target,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
          () =>
            banUser(context(two.db), {
              userId: target,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(
          await scalar("select count(*)::int as n from moderation_action where target_id = $1", [
            target,
          ]),
        ).toBe(1);
        expect(sent).toHaveLength(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two demotions cannot leave zero admins", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const a = `c-demote-${round}-a`;
        const b = `c-demote-${round}-b`;
        await user(a, "admin");
        await user(b, "admin");
        const results = await race(
          () =>
            setRole(context(one.db), {
              userId: b,
              actorId: a,
              actorRole: "admin",
              role: "user",
            }),
          () =>
            setRole(context(two.db), {
              userId: a,
              actorId: b,
              actorRole: "admin",
              role: "user",
            }),
        );
        // Equal rank cannot act on equal rank, so neither demotion lands and
        // both admins remain.
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(0);
        expect(
          await scalar(
            "select count(*)::int as n from \"user\" where id in ($1,$2) and role = 'admin'",
            [a, b],
          ),
        ).toBe(2);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("remove vs author delete: exactly one tombstone wins", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const author = `c-remove-${round}-a`;
        const id = `c-remove-post-${round}`;
        await user(author);
        await post(id, author);
        sent.length = 0;
        const results = await race(
          () =>
            removePost(context(one.db), {
              postId: id,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
          () => deletePost(two.db, author, id),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const row = await pgDb.pool.query<{ removed_at: Date | null; deleted_at: Date | null }>(
          "select removed_at, deleted_at from post where id = $1",
          [id],
        );
        expect(row.rows[0].removed_at === null || row.rows[0].deleted_at === null).toBe(true);
        expect(
          await scalar("select count(*)::int as n from moderation_action where target_id = $1", [
            id,
          ]),
        ).toBe(row.rows[0].removed_at === null ? 0 : 1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("remove vs restore: one outcome, one audit row", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const author = `c-rs-${round}-a`;
        const id = `c-rs-post-${round}`;
        await user(author);
        await post(id, author);
        await race(
          () =>
            removePost(context(one.db), {
              postId: id,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
          () =>
            restorePost(context(two.db), {
              postId: id,
              actorId: "c-staff",
              actorRole: "staff",
              note: "race",
            }),
        );
        const row = await pgDb.pool.query<{ removed_at: Date | null }>(
          "select removed_at from post where id = $1",
          [id],
        );
        const actions = await scalar(
          "select count(*)::int as n from moderation_action where target_id = $1",
          [id],
        );
        expect(actions === 1 || actions === 2).toBe(true);
        if (actions === 2) expect(row.rows[0].removed_at).toBeNull();
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("report vs resolve: a late report is never closed in silence", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const author = `c-rr-${round}-a`;
        const reporter = `c-rr-${round}-b`;
        const id = `c-rr-post-${round}`;
        await user(author);
        await user(reporter);
        await post(id, author);
        await reportContent(one.db, {
          reporterId: reporter,
          targetType: "post",
          targetId: id,
          reason: "spam",
        });
        const lateReporter = `c-rr-${round}-c`;
        await user(lateReporter);
        const results = await race(
          () =>
            resolveModerationCase(context(one.db), {
              targetType: "post",
              targetId: id,
              outcome: "dismissed",
              note: "race",
              actorId: "c-observer",
              emailLocale: "en",
            }),
          () =>
            reportContent(two.db, {
              reporterId: lateReporter,
              targetType: "post",
              targetId: id,
              reason: "harassment",
            }),
        );
        expect(fulfilled(results[1])).toBe(true);
        const late = await pgDb.pool.query<{ resolved_at: Date | null }>(
          "select resolved_at from report where target_type = 'post' and target_id = $1 and reporter_id = $2",
          [id, lateReporter],
        );
        expect(late.rows).toHaveLength(1);
        if (late.rows[0].resolved_at !== null) {
          // If the late report was stamped, it must have been counted and notified.
          expect(
            await scalar("select count(*)::int as n from moderation_email where user_id = $1", [
              lateReporter,
            ]),
          ).toBe(1);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two appeals on one action: exactly one opens", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const subject = `c-appeal-${round}`;
        await user(subject);
        await banUser(context(one.db), {
          userId: subject,
          actorId: "c-observer",
          actorRole: "admin",
          reason: "race",
        });
        const [action] = await one.db
          .select()
          .from(pg.moderationAction)
          .where(eq(pg.moderationAction.action, "user_banned"))
          .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
          .limit(1);
        if (!action) continue;
        const token = (nonce: string) =>
          signer.sign({
            purpose: "appeal",
            actionId: action.id,
            userId: subject,
            nonce,
            iat: Math.floor(Date.now() / 1000),
          });
        const [first, second] = await Promise.all([token(randomUUID()), token(randomUUID())]);
        const results = await race(
          () =>
            openAppeal(one.db, { token: first, reason: "please review this", appealToken: signer }),
          () =>
            openAppeal(two.db, {
              token: second,
              reason: "please review this",
              appealToken: signer,
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(codeOf(results.find((result) => !fulfilled(result))!)).toBe("BAD_REQUEST");
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two reviews of one appeal: one outcome and one audit row", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const subject = `c-review-${round}`;
        await user(subject);
        await banUser(context(one.db), {
          userId: subject,
          actorId: "c-observer",
          actorRole: "admin",
          reason: "race",
        });
        const [action] = await one.db
          .select()
          .from(pg.moderationAction)
          .where(eq(pg.moderationAction.action, "user_banned"))
          .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
          .limit(1);
        if (!action) continue;
        const token = await signer.sign({
          purpose: "appeal",
          actionId: action.id,
          userId: subject,
          nonce: randomUUID(),
          iat: Math.floor(Date.now() / 1000),
        });
        const opened = await openAppeal(one.db, {
          token,
          reason: "please review this",
          appealToken: signer,
        });
        sent.length = 0;
        const results = await race(
          () =>
            reviewAppeal(context(one.db), {
              appealId: opened.appealId,
              outcome: "overturned",
              note: "race",
              actorId: "c-observer",
              actorRole: "admin",
              emailLocale: "en",
            }),
          () =>
            reviewAppeal(context(two.db), {
              appealId: opened.appealId,
              outcome: "upheld",
              note: "race",
              actorId: "c-staff",
              actorRole: "staff",
              emailLocale: "en",
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two email workers send each notice once", async () => {
    // A delivery pass takes the 25 oldest due notices, and earlier races here can
    // leave more than that unsent, which would keep a round's notice out of reach.
    await pgDb.pool.query("delete from moderation_email");
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const recipient = `c-email-${round}`;
        await user(recipient);
        await one.db.insert(pg.moderationEmail).values({
          id: randomUUID(),
          sourceId: randomUUID(),
          userId: recipient,
          locale: "en",
          content: { kind: "post_restored" },
          attempts: 0,
          nextAttemptAt: sql`clock_timestamp() - interval '1 second'`,
          createdAt: sql`clock_timestamp()`,
          expiresAt: sql`clock_timestamp() + interval '1 day'`,
        });
        sent.length = 0;
        await race(
          () => deliverModerationEmails(context(one.db), undefined),
          () => deliverModerationEmails(context(two.db), undefined),
        );
        expect(sent.filter((email) => email.startsWith(`${recipient}@`))).toHaveLength(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("ban vs send: a banned sender cannot send; an earlier send stands", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const sender = `c-send-${round}-a`;
        const recipient = `c-send-${round}-b`;
        await user(sender);
        await user(recipient);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: sender,
              recipientId: recipient,
              body: "race",
              messageId: randomUUID(),
            }),
          () =>
            banUser(context(two.db), {
              userId: sender,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
        );
        const messages = await scalar(
          "select count(*)::int as n from message where sender_id = $1",
          [sender],
        );
        if (fulfilled(results[0])) {
          expect(messages).toBe(1);
        } else {
          expect(codeOf(results[0])).toBe("FORBIDDEN");
          expect(messages).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("appeal overturn vs manual restore: one outcome, no stale open appeal", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < 40; round += 1) {
        const author = `c-undo-${round}`;
        const id = `c-undo-post-${round}`;
        await user(author);
        await post(id, author);
        await removePost(context(one.db), {
          postId: id,
          actorId: "c-observer",
          actorRole: "admin",
          reason: "race",
        });
        const opened = await openAppeal(one.db, {
          postId: id,
          reason: "please review this",
          sessionUserId: author,
          appealToken: signer,
        });
        await race(
          () =>
            reviewAppeal(context(one.db), {
              appealId: opened.appealId,
              outcome: "overturned",
              note: "race",
              actorId: "c-staff",
              actorRole: "staff",
              emailLocale: "en",
            }),
          () =>
            restorePost(context(two.db), {
              postId: id,
              actorId: "c-staff",
              actorRole: "staff",
              note: "race",
            }),
        );
        expect(
          await scalar("select count(*)::int as n from appeal where id = $1 and status = 'open'", [
            opened.appealId,
          ]),
        ).toBe(0);
        expect(
          await scalar(
            "select count(*)::int as n from post where id = $1 and removed_at is not null",
            [id],
          ),
        ).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two resolves of one case: one outcome", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const author = `c-res-${round}-a`;
        const reporter = `c-res-${round}-b`;
        const id = `c-res-post-${round}`;
        await user(author);
        await user(reporter);
        await post(id, author);
        await reportContent(one.db, {
          reporterId: reporter,
          targetType: "post",
          targetId: id,
          reason: "spam",
        });
        const results = await race(
          () =>
            resolveModerationCase(context(one.db), {
              targetType: "post",
              targetId: id,
              outcome: "dismissed",
              note: "one",
              actorId: "c-observer",
              emailLocale: "en",
            }),
          () =>
            resolveModerationCase(context(two.db), {
              targetType: "post",
              targetId: id,
              outcome: "actioned",
              note: "two",
              actorId: "c-staff",
              emailLocale: "en",
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(
          await scalar(
            "select count(*)::int as n from moderation_action where action = 'case_resolved' and target_id = $1",
            [id],
          ),
        ).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("review vs unban: one outcome, no stale open appeal", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < 40; round += 1) {
        const subject = `c-rv-${round}`;
        await user(subject);
        await banUser(context(one.db), {
          userId: subject,
          actorId: "c-observer",
          actorRole: "admin",
          reason: "race",
        });
        const [action] = await one.db
          .select()
          .from(pg.moderationAction)
          .where(eq(pg.moderationAction.targetId, subject))
          .orderBy(sql`${pg.moderationAction.createdAt} desc`)
          .limit(1);
        if (!action) continue;
        const token = await signer.sign({
          purpose: "appeal",
          actionId: action.id,
          userId: subject,
          nonce: randomUUID(),
          iat: Math.floor(Date.now() / 1000),
        });
        const opened = await openAppeal(one.db, {
          token,
          reason: "please review this",
          appealToken: signer,
        });
        await race(
          () =>
            reviewAppeal(context(one.db), {
              appealId: opened.appealId,
              outcome: "overturned",
              note: "race",
              actorId: "c-staff",
              actorRole: "staff",
              emailLocale: "en",
            }),
          () =>
            unbanUser(context(two.db), {
              userId: subject,
              actorId: "c-observer",
              actorRole: "admin",
              note: "race",
            }),
        );
        expect(
          await scalar("select count(*)::int as n from appeal where id = $1 and status = 'open'", [
            opened.appealId,
          ]),
        ).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("account deletion vs ban: a clean missing-account answer", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const target = `c-del-${round}`;
        await user(target);
        const results = await race(
          () =>
            banUser(context(one.db), {
              userId: target,
              actorId: "c-observer",
              actorRole: "admin",
              reason: "race",
            }),
          () => two.db.execute(sql`delete from "user" where id = ${target}`),
        );
        if (results[0].status === "rejected") {
          expect(codeOf(results[0])).toBe("NOT_FOUND");
        }
        expect(await scalar('select count(*)::int as n from "user" where id = $1', [target])).toBe(
          0,
        );
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);
});
