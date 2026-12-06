import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq, inArray, sql } from "drizzle-orm";
import {
  appeal as d1Appeal,
  moderationAction as d1Action,
  post as d1Post,
  report as d1Report,
  user as d1User,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pg from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { createRateLimiter } from "../rate-limit.js";
import { appRouter } from "../router.js";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { UserRole } from "../roles.js";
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
import {
  getModerationCase,
  listModerationQueue,
  resolveModerationCase,
} from "./moderation-queue.js";
import { listAuditLog, listModerationTeam, reportContent } from "./moderation.js";
import { deletePost, editPost } from "./post-mutations.js";

const SEED = 0x5eed_2d;
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let rng = mulberry32(SEED);
const randInt = (max: number) => Math.floor(rng() * max);
const pick = <T>(items: readonly T[]): T => {
  const item = items[randInt(items.length)];
  if (item === undefined) throw new Error("pick: empty list");
  return item;
};
const chance = (p: number) => rng() < p;

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const accounts: (TestUser & { username: string })[] = [];
const appealSubjects: (TestUser & { username: string })[] = [];
let observer: TestUser & { username: string };
let reviewer: TestUser & { username: string };
const postIds: string[] = [];
const signer = createAppealTokenSigner("moderation-random-secret-32-characters");
const sentEmails: string[] = [];
const emailSender: EmailSender = {
  send: (email) => {
    sentEmails.push(email.to);
    return Promise.resolve();
  },
};
const moderationContext = () => ({
  db: pgDatabase,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "random",
});
const d1Context = (person: TestUser) => contextFor(person, createRateLimiter());

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string | undefined };
async function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof Error) {
      // SAFETY: oRPC errors carry their code as a string.
      const { code } = error as { code?: string };
      return { ok: false, code };
    }
    return { ok: false, code: undefined };
  }
}
const successes = new Map<string, number>();
function sameOutcome<T, U>(d1: Outcome<T>, offered: Outcome<U>, label: string) {
  expect(offered.ok, label).toBe(d1.ok);
  if (!d1.ok && !offered.ok) expect(offered.code, label).toBe(d1.code);
  if (d1.ok && offered.ok) {
    const kind = label.split(" ")[2] ?? "unknown";
    successes.set(kind, (successes.get(kind) ?? 0) + 1);
  }
}

async function copyUser(person: TestUser) {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, person.id));
  await pgDatabase.insert(pg.user).values({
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
    dateOfBirth: row.dateOfBirth,
    bio: row.bio,
    bannerImage: row.bannerImage,
    imageOriginal: row.imageOriginal,
    bannerImageOriginal: row.bannerImageOriginal,
    themePreference: row.themePreference,
    localePreference: row.localePreference,
    legalAcceptedAt: row.legalAcceptedAt,
    legalVersion: row.legalVersion,
    isPrivate: row.isPrivate,
  });
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  const ranks = [
    "admin",
    "staff",
    "moderator",
    "moderator",
    "user",
    "user",
    "user",
    "user",
    "user",
    "user",
  ];
  for (let index = 0; index < ranks.length; index += 1) {
    let person = await createTestUser({
      username: `modrand-${index}`,
      name: `Mod Rand ${index}`,
    });
    if (ranks[index] !== "user") {
      // SAFETY: the fixture's rank list contains only USER_ROLES names.
      await setUserRole(person.id, ranks[index] as UserRole);
      person = await freshSessionFor(person);
    }
    accounts.push({ ...person, username: `modrand-${index}` });
    await copyUser(person);
  }
  const admin = await createTestUser({ username: "modrand-observer", name: "Observer" });
  await setUserRole(admin.id, "admin");
  observer = { ...(await freshSessionFor(admin)), username: "modrand-observer" };
  await copyUser(observer);
  const staff = await createTestUser({ username: "modrand-reviewer", name: "Reviewer" });
  await setUserRole(staff.id, "staff");
  reviewer = { ...(await freshSessionFor(staff)), username: "modrand-reviewer" };
  await copyUser(reviewer);
  for (let index = 0; index < 4; index += 1) {
    const person = await createTestUser({
      username: `modrand-appeal-${index}`,
      name: `Appeal Subject ${index}`,
    });
    appealSubjects.push({ ...person, username: `modrand-appeal-${index}` });
    await copyUser(person);
  }
  for (let index = 0; index < 24; index += 1) {
    const author = pick(accounts);
    const id = randomUUID();
    await db.insert(d1Post).values({
      id,
      authorId: author.id,
      content: `random post ${index}`,
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, 0, index)),
    });
    await pgDatabase.insert(pg.post).values({
      id,
      authorId: author.id,
      content: `random post ${index}`,
      createdAt: new Date(Date.UTC(2026, 6, 1, 0, 0, index)),
    });
    postIds.push(id);
  }
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

async function openReports() {
  return db
    .select({ targetType: d1Report.targetType, targetId: d1Report.targetId })
    .from(d1Report)
    .where(sql`${d1Report.resolvedAt} is null`)
    .groupBy(d1Report.targetType, d1Report.targetId);
}

async function randomWrite(round: number, seed = 0) {
  rng = mulberry32(SEED + seed * 104729 + round * 7919);
  const action = pick([
    "report",
    "report",
    "resolve",
    "remove",
    "remove",
    "restore",
    "ban",
    "suspend",
    "suspend",
    "unban",
    "role",
    "appeal",
    "review",
    "deletePost",
    "editPost",
  ] as const);
  const reportActor = pick(accounts);
  const actor = observer;
  const label = `round ${round} ${action} as ${actor.username}`;

  if (action === "report") {
    if (chance(0.5)) {
      const targetId = pick(postIds);
      const d1 = await settle(() =>
        call(
          appRouter.moderation.report,
          { targetType: "post", targetId, reason: "spam" },
          { context: d1Context(reportActor) },
        ),
      );
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "post",
          targetId,
          reason: "spam",
        }),
      );
      sameOutcome(d1, offered, label);
    } else {
      const targetId = pick(accounts).id;
      const d1 = await settle(() =>
        call(
          appRouter.moderation.report,
          { targetType: "user", targetId, reason: "underage" },
          { context: d1Context(reportActor) },
        ),
      );
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "user",
          targetId,
          reason: "underage",
        }),
      );
      sameOutcome(d1, offered, label);
    }
    return;
  }

  if (action === "resolve") {
    const targets = await openReports();
    if (targets.length === 0) return;
    const target = pick(targets);
    // SAFETY: report.target_type's check constraint allows only these three.
    const targetType = target.targetType as "post" | "user" | "message";
    const outcome = chance(0.5) ? "dismissed" : "actioned";
    const note = `note ${round}`;
    const d1 = await settle(() =>
      call(
        appRouter.moderation.resolve,
        { targetType, targetId: target.targetId, outcome, note },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      resolveModerationCase(moderationContext(), {
        targetType,
        targetId: target.targetId,
        outcome,
        note,
        actorId: actor.id,
        emailLocale: "en",
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "remove") {
    const postId = pick(postIds);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.removePost,
        { postId, reason: `reason ${round}` },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      removePost(moderationContext(), {
        postId,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "restore") {
    const postId = pick(postIds);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.restorePost,
        { postId, note: `note ${round}` },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      restorePost(moderationContext(), {
        postId,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        note: `note ${round}`,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "ban") {
    const target = pick(accounts);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.banUser,
        { userId: target.id, reason: `reason ${round}` },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      banUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "suspend") {
    const target = pick(accounts);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.suspendUser,
        { userId: target.id, reason: `reason ${round}`, durationSeconds: 3600 + round * 60 },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      suspendUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
        durationSeconds: 3600 + round * 60,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "unban") {
    const target = pick(accounts);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.unbanUser,
        { userId: target.id, note: `note ${round}` },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      unbanUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        note: `note ${round}`,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "role") {
    const target = pick(accounts);
    const role = pick(["user", "moderator", "staff", "admin"] as const);
    const d1 = await settle(() =>
      call(
        appRouter.moderation.setRole,
        { userId: target.id, role },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      setRole(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        role,
      }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "appeal") {
    // A fresh sentence on a dedicated subject keeps both stores on the same
    // action: action ids differ between stores, so a historical one would not
    // compare the same appeal at all.
    const subject = pick(appealSubjects);
    await settle(() =>
      call(
        appRouter.moderation.unbanUser,
        { userId: subject.id, note: "reset" },
        { context: d1Context(actor) },
      ),
    );
    await settle(() =>
      unbanUser(moderationContext(), {
        userId: subject.id,
        actorId: actor.id,
        actorRole: "admin",
        note: "reset",
      }),
    );
    const d1Ban = await settle(() =>
      call(
        appRouter.moderation.banUser,
        { userId: subject.id, reason: `appeal ban ${round}` },
        { context: d1Context(actor) },
      ),
    );
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: actor.id,
        actorRole: "admin",
        reason: `appeal ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan, `${label} ban`);
    if (!d1Ban.ok || !pgBan.ok) return;
    const d1ActionRow = (
      await db
        .select()
        .from(d1Action)
        .where(sql`${d1Action.targetUserId} = ${subject.id} and ${d1Action.action} = 'user_banned'`)
        .orderBy(sql`${d1Action.createdAt} desc, ${d1Action.id} desc`)
        .limit(1)
    )[0];
    const pgActionRow = (
      await pgDatabase
        .select()
        .from(pg.moderationAction)
        .where(
          sql`${pg.moderationAction.targetId} = ${subject.id} and ${pg.moderationAction.action} = 'user_banned'`,
        )
        .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
        .limit(1)
    )[0];
    if (!d1ActionRow || !pgActionRow) return;
    const reason = `appeal reason ${round} please`;
    const d1Token = await d1Context(actor).appealToken.sign({
      purpose: "appeal",
      actionId: d1ActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1 = await settle(() =>
      call(
        appRouter.moderation.appealOpen,
        { token: d1Token, reason },
        { context: d1Context(actor) },
      ),
    );
    const offered = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "review") {
    const subject = pick(appealSubjects);
    await settle(() =>
      call(
        appRouter.moderation.unbanUser,
        { userId: subject.id, note: "reset" },
        { context: d1Context(observer) },
      ),
    );
    await settle(() =>
      unbanUser(moderationContext(), {
        userId: subject.id,
        actorId: observer.id,
        actorRole: "admin",
        note: "reset",
      }),
    );
    const d1Ban = await settle(() =>
      call(
        appRouter.moderation.banUser,
        { userId: subject.id, reason: `review ban ${round}` },
        { context: d1Context(observer) },
      ),
    );
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: observer.id,
        actorRole: "admin",
        reason: `review ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan, `${label} ban`);
    if (!d1Ban.ok || !pgBan.ok) return;
    const d1ActionRow = (
      await db
        .select()
        .from(d1Action)
        .where(sql`${d1Action.targetUserId} = ${subject.id} and ${d1Action.action} = 'user_banned'`)
        .orderBy(sql`${d1Action.createdAt} desc, ${d1Action.id} desc`)
        .limit(1)
    )[0];
    const pgActionRow = (
      await pgDatabase
        .select()
        .from(pg.moderationAction)
        .where(
          sql`${pg.moderationAction.targetId} = ${subject.id} and ${pg.moderationAction.action} = 'user_banned'`,
        )
        .orderBy(sql`${pg.moderationAction.createdAt} desc, ${pg.moderationAction.id} desc`)
        .limit(1)
    )[0];
    if (!d1ActionRow || !pgActionRow) return;
    const reason = `review appeal ${round} please`;
    const d1Token = await d1Context(subject).appealToken.sign({
      purpose: "appeal",
      actionId: d1ActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1Open = await settle(() =>
      call(
        appRouter.moderation.appealOpen,
        { token: d1Token, reason },
        { context: d1Context(subject) },
      ),
    );
    const pgOpen = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1Open, pgOpen, `${label} open`);
    if (!d1Open.ok || !pgOpen.ok) return;
    const outcome = chance(0.5) ? "upheld" : "overturned";
    const d1Review = await settle(() =>
      call(
        appRouter.moderation.appealReview,
        { appealId: d1Open.value.appealId, outcome, note: `review ${round}` },
        { context: d1Context(reviewer) },
      ),
    );
    const pgReview = await settle(() =>
      reviewAppeal(moderationContext(), {
        appealId: pgOpen.value.appealId,
        outcome,
        note: `review ${round}`,
        actorId: reviewer.id,
        actorRole: "staff",
        emailLocale: "en",
      }),
    );
    sameOutcome(d1Review, pgReview, label);
    return;
  }

  if (action === "deletePost") {
    const postId = pick(postIds);
    const author = await db
      .select({ authorId: d1Post.authorId })
      .from(d1Post)
      .where(eq(d1Post.id, postId))
      .limit(1);
    const authorAccount = accounts.find((person) => person.id === author[0]?.authorId);
    if (!authorAccount) return;
    const d1 = await settle(() =>
      call(appRouter.post.delete, { postId }, { context: d1Context(authorAccount) }),
    );
    const offered = await settle(() => deletePost(pgDatabase, authorAccount.id, postId));
    sameOutcome(d1, offered, label);
    return;
  }

  const postId = pick(postIds);
  const author = await db
    .select({ authorId: d1Post.authorId })
    .from(d1Post)
    .where(eq(d1Post.id, postId))
    .limit(1);
  const authorAccount = accounts.find((person) => person.id === author[0]?.authorId);
  if (!authorAccount) return;
  const content = `edited ${round}`;
  const d1 = await settle(() =>
    call(appRouter.post.edit, { postId, content }, { context: d1Context(authorAccount) }),
  );
  const offered = await settle(() => editPost(pgDatabase, authorAccount.id, postId, content));
  sameOutcome(d1, offered, label);
}

it("applies 300 random moderation writes to both stores", async () => {
  for (let round = 0; round < 300; round += 1) {
    await randomWrite(round, 0);
  }
}, 120_000);

async function compareState() {
  const d1Users = await db
    .select()
    .from(d1User)
    .where(
      inArray(
        d1User.id,
        accounts.map((a) => a.id),
      ),
    );
  const pgUsers = await pgDatabase
    .select()
    .from(pg.user)
    .where(
      inArray(
        pg.user.id,
        accounts.map((a) => a.id),
      ),
    );
  const comparableUser = (row: {
    id: string;
    role: string | null;
    banned: boolean | null;
    banExpires: Date | null;
  }) => ({
    id: row.id,
    role: row.role,
    banned: row.banned,
    banExpires: row.banExpires === null ? null : "set",
  });
  expect(pgUsers.map(comparableUser).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
    d1Users.map(comparableUser).sort((a, b) => a.id.localeCompare(b.id)),
  );

  const d1Posts = await db.select().from(d1Post).where(inArray(d1Post.id, postIds));
  const pgPosts = await pgDatabase.select().from(pg.post).where(inArray(pg.post.id, postIds));
  const comparablePost = (row: {
    id: string;
    content: string;
    removedAt: Date | null;
    deletedAt: Date | null;
    editedAt: Date | null;
  }) => ({
    id: row.id,
    content: row.content,
    removed: row.removedAt !== null,
    deleted: row.deletedAt !== null,
    edited: row.editedAt !== null,
  });
  expect(pgPosts.map(comparablePost).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
    d1Posts.map(comparablePost).sort((a, b) => a.id.localeCompare(b.id)),
  );

  const d1Reports = await db.select().from(d1Report);
  const pgReports = await pgDatabase.select().from(pg.report);
  const reportKey = (row: {
    reporterId: string;
    targetType: string;
    targetId: string;
    reason: string;
    resolvedAt: Date | null;
    resolvedOutcome: string | null;
  }) =>
    `${row.reporterId}:${row.targetType}:${row.targetId}:${row.reason}:${row.resolvedAt === null ? "open" : "closed"}:${row.resolvedOutcome ?? ""}`;
  expect(pgReports.map(reportKey).sort()).toEqual(d1Reports.map(reportKey).sort());

  const actionKey = (row: { action: string; targetType: string; targetId: string }) =>
    `${row.action}:${row.targetType}:${row.targetId}`;
  const d1Actions = await db.select().from(d1Action);
  const pgActions = await pgDatabase.select().from(pg.moderationAction);
  expect(pgActions.map(actionKey).sort()).toEqual(
    d1Actions
      .map((row) => ({
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetPostId ?? row.targetUserId ?? "",
      }))
      .map(actionKey)
      .sort(),
  );

  const appealKey = (row: { appellantId: string; status: string }) =>
    `${row.appellantId}:${row.status}`;
  expect((await pgDatabase.select().from(pg.appeal)).map(appealKey).sort()).toEqual(
    (await db.select().from(d1Appeal)).map(appealKey).sort(),
  );

  const pgEmails = await pgDatabase.execute<{ user_id: string; kind: string }>(
    sql`select user_id, content ->> 'kind' as kind from moderation_email`,
  );
  const d1Emails = await db.all<{ user_id: string; kind: string }>(
    sql`select user_id, json_extract(content, '$.kind') as kind from moderation_email`,
  );
  const emailKey = (row: { user_id: string; kind: string }) => `${row.user_id}:${row.kind}`;
  expect(pgEmails.rows.map(emailKey).sort()).toEqual(d1Emails.map(emailKey).sort());

  {
    const viewer = observer;
    const d1Queue = await call(
      appRouter.moderation.queue,
      { limit: 5 },
      { context: d1Context(viewer) },
    );
    const pgQueue = await listModerationQueue(pgDatabase, { viewerId: viewer.id, limit: 5 });
    const queuePage = (page: {
      items: {
        targetType: string;
        targetId: string;
        reportCount: number;
        reasons: string[];
        appeals: unknown[];
        preview: unknown;
      }[];
      nextCursor: string | null;
    }) => ({
      items: page.items.map((item) => ({
        targetType: item.targetType,
        targetId: item.targetId,
        reportCount: item.reportCount,
        reasons: item.reasons,
        appealCount: item.appeals.length,
      })),
    });
    expect(queuePage(pgQueue)).toEqual(queuePage(d1Queue));
    expect(await listModerationTeam(pgDatabase, viewer.id)).toEqual(
      await call(appRouter.moderation.team, {}, { context: d1Context(viewer) }),
    );
    const audit = await listAuditLog(pgDatabase, { viewerId: viewer.id, limit: 10 });
    expect(
      audit.items
        .map(
          (row) => `${row.action}:${row.targetType}:${row.targetPostId ?? row.targetUserId ?? ""}`,
        )
        .sort(),
    ).toEqual(
      (
        await call(appRouter.moderation.auditLog, { limit: 10 }, { context: d1Context(viewer) })
      ).items
        .map(
          (row) => `${row.action}:${row.targetType}:${row.targetPostId ?? row.targetUserId ?? ""}`,
        )
        .sort(),
    );
  }

  for (const postId of postIds) {
    const expected = await call(
      appRouter.moderation.case,
      { targetType: "post", targetId: postId },
      { context: d1Context(observer) },
    );
    const actual = await getModerationCase(
      pgDatabase,
      { targetType: "post", targetId: postId },
      observer.id,
    );
    expect(actual.target.kind).toBe(expected.target.kind);
    if (actual.target.kind === "post" && expected.target.kind === "post") {
      expect({
        id: actual.target.id,
        content: actual.target.content,
        removed: actual.target.removedAt !== null,
        edited: actual.target.editedAt !== null,
      }).toEqual({
        id: expected.target.id,
        content: expected.target.content,
        removed: expected.target.removedAt !== null,
        edited: expected.target.editedAt !== null,
      });
      expect(actual.target.editHistory.map((row) => row.content)).toEqual(
        expected.target.editHistory.map((row) => row.content),
      );
    }
  }
}

it("keeps the same final state and reads", compareState, 120_000);

it("repeats under five more seeds", async () => {
  for (let seed = 1; seed <= 5; seed += 1) {
    for (let round = 0; round < 40; round += 1) {
      await randomWrite(round, seed);
    }
    await compareState();
  }
  console.log("random write successes:", JSON.stringify(Object.fromEntries(successes)));
  for (const kind of [
    "report",
    "resolve",
    "remove",
    "restore",
    "ban",
    "suspend",
    "unban",
    "role",
    "appeal",
    "review",
    "deletePost",
    "editPost",
  ]) {
    expect(successes.get(kind) ?? 0, kind).toBeGreaterThanOrEqual(10);
  }
}, 180_000);
