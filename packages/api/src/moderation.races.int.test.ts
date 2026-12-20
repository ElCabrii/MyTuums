import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { AppError } from "./errors.js";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createAppealTokenSigner } from "./appeal-token.js";
import { openAppeal } from "./appeal-intake.js";
import { reviewAppeal } from "./appeal-review.js";
import { banUser, removePost, restorePost, setRole, unbanUser } from "./moderation-actions.js";
import { deliverModerationEmails } from "./moderation-email.js";
import { resolveModerationCase } from "./moderation-queue.js";
import { reportContent } from "./moderation.js";
import { deletePost } from "./post-mutations.js";

/**
 * Moderation writers that overlap. A trigger holds every audit insert open, so
 * the second writer really waits for the first instead of relying on luck.
 */

const ROUNDS = 30;
const signer = createAppealTokenSigner("moderation-races-secret-32-characters");
let pgDb: PgTestDatabase;
let db: PgDatabase;

const context = () => ({
  db,
  emailSender: {
    send: () => Promise.resolve(),
  },
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "races",
});

async function rows<Row extends object>(text: string, values: unknown[] = []): Promise<Row[]> {
  return (await pgDb.pool.query<Row>(text, values)).rows;
}

async function user(role = "user"): Promise<string> {
  const id = randomUUID();
  await rows(
    `insert into "user" (id, name, email, email_verified, role) values ($1, $1, $1 || '@x.test', true, $2)`,
    [id, role],
  );
  return id;
}

async function post(authorId: string): Promise<string> {
  const id = randomUUID();
  await rows("insert into post (id, author_id, content) values ($1, $2, 'race')", [id, authorId]);
  return id;
}

async function action(code: string, type: "user" | "post", targetId: string, actorId: string) {
  const id = randomUUID();
  await rows(
    `insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details)
     values ($1, $2, $3, $4, $5, 'r', '{}')`,
    [id, code, actorId, type, targetId],
  );
  return id;
}

async function token(actionId: string, userId: string, nonce: string = randomUUID()) {
  const iat = Math.floor(Date.now() / 1000);
  return signer.sign({ purpose: "appeal", actionId, userId, nonce, iat });
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Run both, letting each go first in turn; every refusal must be a clean answer. */
async function overlap<One, Two>(
  round: number,
  one: () => Promise<One>,
  two: () => Promise<Two>,
): Promise<PromiseSettledResult<One | Two>[]> {
  const order: (() => Promise<One | Two>)[] = round % 2 === 0 ? [one, two] : [two, one];
  const [first, second] = order;
  const running = first();
  await pause(round % 3);
  const results = await Promise.allSettled([running, second()]);
  for (const result of results) {
    if (result.status === "rejected") expect(result.reason).toBeInstanceOf(AppError);
  }
  return round % 2 === 0 ? results : [results[1], results[0]];
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await rows(`create function hold_audit() returns trigger language plpgsql as
    $$ begin perform pg_sleep(0.01); return new; end $$`);
  await rows(`create trigger hold_audit before insert on moderation_action
    for each row execute function hold_audit()`);
});

afterAll(async () => {
  await pgDb.drop();
});

it("never leaves a banned person logged in", async () => {
  const admin = await user("admin");
  for (let round = 0; round < ROUNDS; round += 1) {
    const target = await user();
    const running = banUser(context(), {
      userId: target,
      actorId: admin,
      actorRole: "admin",
      reason: "r",
    });
    await pause(round % 15);
    const login = rows(
      `insert into session (id, token, user_id, expires_at) values ($1, $1, $2, now() + interval '1 day')`,
      [randomUUID(), target],
    );
    await Promise.allSettled([running, login]);
    expect(await rows('select banned from "user" where id = $1', [target])).toEqual([
      { banned: true },
    ]);
    expect(await rows("select 1 from session where user_id = $1", [target])).toEqual([]);
  }
});

it("lets someone log in again once their suspension has ended", async () => {
  const target = await user();
  const login = () =>
    rows(
      `insert into session (id, token, user_id, expires_at) values ($1, $1, $2, now() + interval '1 day')`,
      [randomUUID(), target],
    );
  const suspend = (until: string) =>
    rows(`update "user" set banned = true, ban_expires = now() + $2::interval where id = $1`, [
      target,
      until,
    ]);
  await suspend("1 hour");
  await expect(login()).rejects.toThrow("banned_session");
  await suspend("-1 second");
  await expect(login()).resolves.toEqual([]);
});

it("resolves a post case after its author's account is deleted", async () => {
  const [admin, plain, author, reporter] = [
    await user("admin"),
    await user(),
    await user(),
    await user(),
  ];
  const postId = await post(author);
  await reportContent(db, {
    reporterId: reporter,
    targetType: "post",
    targetId: postId,
    reason: "spam",
  });
  await rows(`delete from "user" where id = $1`, [author]);
  const resolve = (actorId: string) =>
    resolveModerationCase(context(), {
      targetType: "post",
      targetId: postId,
      outcome: "dismissed",
      actorId,
      emailLocale: "en",
    });
  await expect(resolve(plain)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(resolve(admin)).resolves.toMatchObject({ resolved: 1 });
});

it("never lets a moderator act after losing their rank", async () => {
  const admin = await user("admin");
  const ban = (staff: string, target: string) =>
    banUser(context(), { userId: target, actorId: staff, actorRole: "staff", reason: "r" });
  const demote = (staff: string) =>
    setRole(context(), { userId: staff, actorId: admin, actorRole: "admin", role: "user" });
  // In a fixed order a ranked moderator can ban and a demoted one cannot, so the racing
  // rounds below do not depend on either side winning one of them.
  const moderator = await user("staff");
  await ban(moderator, await user());
  await demote(moderator);
  await expect(ban(moderator, await user())).rejects.toBeInstanceOf(AppError);
  for (let round = 0; round < ROUNDS; round += 1) {
    const [staff, target] = [await user("staff"), await user()];
    await overlap(
      round,
      () => ban(staff, target),
      () => demote(staff),
    );
    const [bad] = await rows<{ late: number }>(
      `select count(*) filter (where ban.created_at > demotion.created_at)::int as late
       from moderation_action ban, moderation_action demotion
       where ban.actor_id = $1 and demotion.target_id = $1 and demotion.action = 'role_changed'`,
      [staff],
    );
    expect(bad.late).toBe(0);
  }
});

it("never lets a demoted moderator remove a post or review an appeal", async () => {
  const admin = await user("admin");
  for (let round = 0; round < ROUNDS; round += 1) {
    const cases = {
      remove: async () => {
        const staff = await user("staff");
        const postId = await post(await user());
        return {
          staff,
          act: () =>
            removePost(context(), { postId, actorId: staff, actorRole: "staff", reason: "r" }),
        };
      },
      review: async () => {
        const [staff, target] = [await user("staff"), await user()];
        await rows(`update "user" set banned = true where id = $1`, [target]);
        const id = await action("user_banned", "user", target, admin);
        const { appealId } = await openAppeal(db, {
          token: await token(id, target),
          reason: "please look",
          appealToken: signer,
        });
        return {
          staff,
          act: async () => {
            await reviewAppeal(context(), {
              appealId,
              outcome: round % 2 === 0 ? "upheld" : "overturned",
              actorId: staff,
              actorRole: "staff",
              emailLocale: "en",
            });
          },
        };
      },
    };
    for (const [name, prepare] of Object.entries(cases)) {
      const { staff, act } = await prepare();
      const demote = () =>
        setRole(context(), { userId: staff, actorId: admin, actorRole: "admin", role: "user" });
      await overlap(round, act, demote);
      const late = await rows(
        `select mine.action from moderation_action mine, moderation_action demotion
         where mine.actor_id = $1 and demotion.target_id = $1 and demotion.action = 'role_changed'
           and mine.created_at > demotion.created_at`,
        [staff],
      );
      expect(late, name).toEqual([]);
      await expect(act(), name).rejects.toBeInstanceOf(AppError);
    }
  }
}, 60_000);

it("closes each report once when a case is resolved while the post is removed", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    const [admin, author, reporter] = [await user("admin"), await user(), await user()];
    const postId = await post(author);
    await reportContent(db, {
      reporterId: reporter,
      targetType: "post",
      targetId: postId,
      reason: "spam",
    });
    const [resolved] = await overlap(
      round,
      () =>
        resolveModerationCase(context(), {
          targetType: "post",
          targetId: postId,
          outcome: "dismissed",
          actorId: admin,
          emailLocale: "en",
        }),
      () => removePost(context(), { postId, actorId: admin, actorRole: "admin", reason: "r" }),
    );
    const [report] = await rows<{ resolved_outcome: string | null }>(
      "select resolved_outcome from report where target_id = $1",
      [postId],
    );
    const audits = await rows(
      "select 1 from moderation_action where target_id = $1 and action = 'case_resolved'",
      [postId],
    );
    expect(report.resolved_outcome).toBe(
      resolved.status === "fulfilled" ? "dismissed" : "actioned",
    );
    expect(audits).toHaveLength(resolved.status === "fulfilled" ? 1 : 0);
  }
});

it("never leaves an appeal open on a decision that changed at the same moment", async () => {
  const admin = await user("admin");
  const by = { actorId: admin, actorRole: "admin" };
  const cases = {
    unban: async () => {
      const target = await user();
      await rows(`update "user" set banned = true where id = $1`, [target]);
      const id = await action("user_banned", "user", target, admin);
      return { id, target, change: () => unbanUser(context(), { userId: target, ...by }) };
    },
    newerBan: async () => {
      const target = await user();
      await rows(
        `update "user" set banned = true, ban_expires = now() + interval '1 day' where id = $1`,
        [target],
      );
      const id = await action("user_suspended", "user", target, admin);
      return {
        id,
        target,
        change: () => banUser(context(), { userId: target, ...by, reason: "r" }),
      };
    },
    role: async () => {
      const target = await user("moderator");
      const id = await action("role_changed", "user", target, admin);
      await rows("alter table moderation_action disable trigger user");
      await rows(
        `update moderation_action set details = '{"oldRole":"user","newRole":"moderator"}' where id = $1`,
        [id],
      );
      await rows("alter table moderation_action enable trigger user");
      return {
        id,
        target,
        change: () => setRole(context(), { userId: target, ...by, role: "user" }),
      };
    },
    restore: async () => {
      const target = await user();
      const postId = await post(target);
      await rows(
        "update post set removed_at = now(), removed_by = $2, removed_reason = 'r' where id = $1",
        [postId, admin],
      );
      const id = await action("post_removed", "post", postId, admin);
      return { id, target, change: () => restorePost(context(), { postId, ...by }) };
    },
  };
  const open = async (id: string, target: string) =>
    openAppeal(db, {
      token: await token(id, target),
      reason: "please look again",
      appealToken: signer,
    });
  const openAppeals = (id: string) =>
    rows("select status from appeal where action_id = $1 and status = 'open'", [id]);
  // In a fixed order the intake works, and a changed decision cannot be appealed. That
  // keeps the racing rounds below from passing only because no intake ever succeeds.
  for (const [name, prepare] of Object.entries(cases)) {
    const first = await prepare();
    await expect(open(first.id, first.target), name).resolves.toMatchObject({ status: "open" });
    expect(await openAppeals(first.id), name).toHaveLength(1);
    await first.change();
    expect(await openAppeals(first.id), name).toEqual([]);

    const second = await prepare();
    await second.change();
    await expect(open(second.id, second.target), name).rejects.toBeInstanceOf(AppError);
    expect(await openAppeals(second.id), name).toEqual([]);
  }
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const [name, prepare] of Object.entries(cases)) {
      const { id, target, change } = await prepare();
      const link = await token(id, target);
      await overlap(
        round,
        () => openAppeal(db, { token: link, reason: "please look again", appealToken: signer }),
        change,
      );
      expect(await openAppeals(id), name).toEqual([]);
    }
  }
}, 60_000);

it("answers cleanly when an account is deleted during any moderation write", async () => {
  for (let round = 0; round < ROUNDS; round += 1) {
    for (const gone of ["actor", "target"] as const) {
      const writers: Record<
        string,
        () => Promise<{ actor: string; target: string; run: () => Promise<object | void> }>
      > = {};
      const base = async (role = "user") => ({
        actor: await user("admin"),
        target: await user(role),
      });
      writers.ban = async () => {
        const p = await base();
        return {
          ...p,
          run: () =>
            banUser(context(), {
              userId: p.target,
              actorId: p.actor,
              actorRole: "admin",
              reason: "r",
            }),
        };
      };
      writers.role = async () => {
        const p = await base();
        return {
          ...p,
          run: () =>
            setRole(context(), {
              userId: p.target,
              actorId: p.actor,
              actorRole: "admin",
              role: "moderator",
            }),
        };
      };
      writers.remove = async () => {
        const p = await base();
        const postId = await post(p.target);
        return {
          ...p,
          run: () =>
            removePost(context(), { postId, actorId: p.actor, actorRole: "admin", reason: "r" }),
        };
      };
      writers.resolve = async () => {
        const p = await base();
        await reportContent(db, {
          reporterId: await user(),
          targetType: "user",
          targetId: p.target,
          reason: "spam",
        });
        return {
          ...p,
          run: () =>
            resolveModerationCase(context(), {
              targetType: "user",
              targetId: p.target,
              outcome: "dismissed",
              actorId: p.actor,
              emailLocale: "en",
            }),
        };
      };
      writers.report = async () => {
        const p = await base();
        return {
          ...p,
          run: () =>
            reportContent(db, {
              reporterId: p.actor,
              targetType: "user",
              targetId: p.target,
              reason: "spam",
            }),
        };
      };
      writers.appeal = async () => {
        const p = await base();
        await rows(`update "user" set banned = true where id = $1`, [p.target]);
        const link = await token(await action("user_banned", "user", p.target, p.actor), p.target);
        return {
          ...p,
          run: () => openAppeal(db, { token: link, reason: "please look", appealToken: signer }),
        };
      };
      writers.review = async () => {
        const p = await base();
        await rows(`update "user" set banned = true where id = $1`, [p.target]);
        const id = await action("user_banned", "user", p.target, await user("admin"));
        const { appealId } = await openAppeal(db, {
          token: await token(id, p.target),
          reason: "please look",
          appealToken: signer,
        });
        return {
          ...p,
          run: () =>
            reviewAppeal(context(), {
              appealId,
              outcome: round % 2 === 0 ? "upheld" : "overturned",
              actorId: p.actor,
              actorRole: "admin",
              emailLocale: "en",
            }),
        };
      };
      writers.authorDelete = async () => {
        const p = await base();
        const postId = await post(p.target);
        return { ...p, run: () => deletePost(db, p.target, postId) };
      };
      for (const prepare of Object.values(writers)) {
        const { run, ...people } = await prepare();
        await overlap(round, run, () => rows(`delete from "user" where id = $1`, [people[gone]]));
      }
    }
  }
}, 120_000);

it("keeps a slow sender's late failure from touching the next sender's claim", async () => {
  const [admin, target] = [await user("admin"), await user()];
  const id = await action("user_banned", "user", target, admin);
  await rows(
    `insert into moderation_email (id, source_id, user_id, locale, content, next_attempt_at, expires_at)
     values ($1, $2, $3, 'en', '{"kind":"user_unbanned"}', now(), now() + interval '1 day')`,
    [randomUUID(), id, target],
  );
  const held = (finish: () => void) => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    let begin = () => {};
    const started = new Promise<void>((resolve) => (begin = resolve));
    const send = async () => {
      begin();
      await gate;
      finish();
    };
    const done = deliverModerationEmails({ ...context(), emailSender: { send } }, id);
    return { done, started, release };
  };
  const slow = held(() => {
    throw new Error("the slow sender fails at last");
  });
  await slow.started;
  await rows(
    "update moderation_email set lease_until = now() - interval '1 second' where source_id = $1",
    [id],
  );
  const next = held(() => {});
  await next.started;
  const claim = () =>
    rows("select lease_id, failed_at from moderation_email where source_id = $1", [id]);
  const before = await claim();
  slow.release();
  await slow.done;
  expect(await claim()).toEqual(before);
  next.release();
  expect(await next.done).toMatchObject({ sent: 1 });
  expect(await claim()).toEqual([]);
});

it("refuses a reused link first, and only the latest of two tied decisions can be appealed", async () => {
  const [admin, target] = [await user("admin"), await user()];
  await rows(`update "user" set banned = true where id = $1`, [target]);
  const postId = await post(target);
  await rows(
    "update post set removed_at = now(), removed_by = $2, removed_reason = 'r' where id = $1",
    [postId, admin],
  );
  const ban = await action("user_banned", "user", target, admin);
  const open = (link: string) =>
    openAppeal(db, { token: link, reason: "please look", appealToken: signer });
  const nonce = randomUUID();
  await open(await token(ban, target, nonce));
  const tie = new Date();
  const tied = [randomUUID(), randomUUID()].sort();
  for (const id of tied)
    await rows(
      `insert into moderation_action (id, action, actor_id, target_type, target_id, reason, details, created_at)
       values ($1, 'post_removed', $2, 'post', $3, 'r', '{}', $4)`,
      [id, admin, postId, tie],
    );
  await expect(open(await token(tied[1], target, nonce))).rejects.toThrow("already been used");
  await expect(open(await token(tied[0], target))).rejects.toThrow("newer moderation action");
  await expect(open(await token(tied[1], target))).resolves.toMatchObject({ status: "open" });
  await expect(open(await token(tied[1], target))).rejects.toThrow("already an open appeal");
});

it("keeps the reviewer's note on every kind of overturned decision", async () => {
  const admin = await user("admin");
  const reviewer = await user("admin");
  const suspended = await user();
  await rows(`update "user" set banned = true where id = $1`, [suspended]);
  const promoted = await user("moderator");
  const author = await user();
  const postId = await post(author);
  await rows(
    "update post set removed_at = now(), removed_by = $2, removed_reason = 'r' where id = $1",
    [postId, admin],
  );
  const role = randomUUID();
  await rows(
    `insert into moderation_action (id, action, actor_id, target_type, target_id, details)
     values ($1, 'role_changed', $2, 'user', $3, '{"oldRole":"user","newRole":"moderator"}')`,
    [role, admin, promoted],
  );
  for (const [id, person, targetId] of [
    [await action("user_banned", "user", suspended, admin), suspended, suspended],
    [await action("post_removed", "post", postId, admin), author, postId],
    [role, promoted, promoted],
  ]) {
    const { appealId } = await openAppeal(db, {
      token: await token(id, person),
      reason: "please look",
      appealToken: signer,
    });
    await reviewAppeal(context(), {
      appealId,
      outcome: "overturned",
      note: "my note",
      actorId: reviewer,
      actorRole: "admin",
      emailLocale: "en",
    });
    expect(
      await rows(
        "select action, note from moderation_action where target_id = $1 and actor_id = $2 and note is null",
        [targetId, reviewer],
      ),
    ).toEqual([]);
  }
});
