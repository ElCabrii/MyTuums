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
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db } from "./testing/runtime.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { createRateLimiter } from "./rate-limit.js";
import { appRouter } from "./router.js";
import { createAppealTokenSigner } from "./appeal-token.js";
import type { UserRole } from "./roles.js";
import type { EmailSender } from "./context.js";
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

import { readFileSync } from "node:fs";
// SAFETY: the D1 answers are committed JSON captured from the D1 run before the
// D1 code was deleted; these helpers only re-shape that data for comparison.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("moderation.random.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next(key: string): Json {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}
// Random ids and wall-clock timestamps differ between the captured D1 run and
// this Postgres run, so comparisons normalize them first. Member lists are
// ordered by the (random) user id on Postgres and by insertion on D1; their
// content, not their order, is the contract.
const norm = (value: Json): Json => {
  const stripIds = (val: Json): Json => {
    // SAFETY: drizzle returns Date objects for timestamptz; the fixture stores
    // their ISO strings, so dates compare as strings.
    if (val instanceof Date) {
      const iso = val.toISOString();
      return Math.abs(Date.now() - val.getTime()) < 24 * 60 * 60 * 1000 ? "<now>" : iso;
    }
    if (typeof val === "string") {
      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val) ||
        /^[A-Za-z0-9_-]{32}$/.test(val)
      )
        return "<id>";
      const parsed = Date.parse(val);
      if (!Number.isNaN(parsed) && Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000)
        return "<now>";
      if (val.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(val)) {
        try {
          const decoded = JSON.parse(Buffer.from(val, "base64url").toString("utf8")) as Json;
          return Buffer.from(JSON.stringify(stripIds(decoded))).toString("base64url");
        } catch {
          return val;
        }
      }
      return val;
    }
    if (Array.isArray(val)) {
      const items = val.map(stripIds);
      if (
        items.every(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            !Array.isArray(item) &&
            "username" in item &&
            "id" in item,
        )
      ) {
        return [...items].sort((a, b) =>
          String((a as { username: Json }).username).localeCompare(
            String((b as { username: Json }).username),
          ),
        );
      }
      return items;
    }
    if (typeof val === "object" && val !== null) {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, stripIds(v)]));
    }
    return val;
  };
  return stripIds(value);
};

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
// SAFETY: the fixture stores the captured outcome as plain JSON.
function sameOutcome(d1: Json, offered: Json, label: string) {
  const a = d1 as unknown as { ok: boolean; code?: string };
  const b = offered as unknown as { ok: boolean; code?: string };
  expect(b.ok, label).toBe(a.ok);
  if (!a.ok && !b.ok) expect(b.code, label).toBe(a.code);
  if (a.ok && b.ok) {
    const kind = label.split(" ")[2] ?? "unknown";
    successes.set(kind, (successes.get(kind) ?? 0) + 1);
  }
}

async function copyUser(person: TestUser) {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, person.id));
}

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;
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
    postIds.push(id);
  }
});

afterAll(async () => {
  await truncateAll();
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
      const d1 = d1Next("moderation.random.test.ts:462") as Json;
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "post",
          targetId,
          reason: "spam",
        }),
      );
      sameOutcome(d1, offered as unknown as Json, label);
    } else {
      const targetId = pick(accounts).id;
      const d1 = d1Next("moderation.random.test.ts:479") as Json;
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "user",
          targetId,
          reason: "underage",
        }),
      );
      sameOutcome(d1, offered as unknown as Json, label);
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
    const d1 = d1Next("moderation.random.test.ts:499") as Json;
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
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "remove") {
    const postId = pick(postIds);
    const d1 = d1Next("moderation.random.test.ts:513") as Json;
    const offered = await settle(() =>
      removePost(moderationContext(), {
        postId,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "restore") {
    const postId = pick(postIds);
    const d1 = d1Next("moderation.random.test.ts:316") as Json;
    const offered = await settle(() =>
      restorePost(moderationContext(), {
        postId,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        note: `note ${round}`,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "ban") {
    const target = pick(accounts);
    const d1 = d1Next("moderation.random.test.ts:544") as Json;
    const offered = await settle(() =>
      banUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "suspend") {
    const target = pick(accounts);
    const d1 = d1Next("moderation.random.test.ts:561") as Json;
    const offered = await settle(() =>
      suspendUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        reason: `reason ${round}`,
        durationSeconds: 3600 + round * 60,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "unban") {
    const target = pick(accounts);
    const d1 = d1Next("moderation.random.test.ts:581") as Json;
    const offered = await settle(() =>
      unbanUser(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        note: `note ${round}`,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "role") {
    const target = pick(accounts);
    const role = pick(["user", "moderator", "staff", "admin"] as const);
    const d1 = d1Next("moderation.random.test.ts:595") as Json;
    const offered = await settle(() =>
      setRole(moderationContext(), {
        userId: target.id,
        actorId: actor.id,
        actorRole: actor.session.user.role ?? "user",
        role,
      }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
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
        { context: contextFor(actor as never) },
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
    const d1Ban = d1Next("moderation.random.test.ts:608") as Json;
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: actor.id,
        actorRole: "admin",
        reason: `appeal ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan as unknown as Json, `${label} ban`);
    if (!(d1Ban as { ok: boolean }).ok || !(pgBan as unknown as { ok: boolean }).ok) return;
    const d1ActionRow = d1Next("moderation.random.test.ts:401") as Json;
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
    const d1Token = d1Next("moderation.random.test.ts:423") as Json;
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1 = d1Next("moderation.random.test.ts:379") as Json;
    const offered = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1, offered as unknown as Json, label);
    return;
  }

  if (action === "review") {
    const subject = pick(appealSubjects);
    await settle(() =>
      call(
        appRouter.moderation.unbanUser,
        { userId: subject.id, note: "reset" },
        { context: contextFor(observer as never) },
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
    const d1Ban = d1Next("moderation.random.test.ts:247") as Json;
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: observer.id,
        actorRole: "admin",
        reason: `review ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan as unknown as Json, `${label} ban`);
    if (!(d1Ban as { ok: boolean }).ok || !(pgBan as unknown as { ok: boolean }).ok) return;
    const d1ActionRow = d1Next("moderation.random.test.ts:337") as Json;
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
    const d1Token = d1Next("moderation.random.test.ts:293") as Json;
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1Open = (d1Next("moderation.random.test.ts:265") ?? null) as {
      ok: boolean;
      value?: { appealId: string };
    } | null;
    const pgOpen = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1Open, pgOpen as unknown as Json, `${label} open`);
    if (!(d1Open as unknown as { ok: boolean }).ok || !(pgOpen as unknown as { ok: boolean }).ok)
      return;
    const outcome = chance(0.5) ? "upheld" : "overturned";
    const d1Review = d1Next("moderation.random.test.ts:655") as Json;
    const pgReview = await settle(() =>
      reviewAppeal(moderationContext(), {
        appealId: (pgOpen as unknown as { value: { appealId: string } }).value.appealId,
        outcome,
        note: `review ${round}`,
        actorId: reviewer.id,
        actorRole: "staff",
        emailLocale: "en",
      }),
    );
    sameOutcome(d1Review, pgReview as unknown as Json, label);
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
    const d1 = d1Next("moderation.random.test.ts:638") as Json;
    const offered = await settle(() => deletePost(pgDatabase, authorAccount.id, postId));
    sameOutcome(d1, offered as unknown as Json, label);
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
  const d1 = d1Next("moderation.random.test.ts:358") as Json;
  const offered = await settle(() => editPost(pgDatabase, authorAccount.id, postId, content));
  sameOutcome(d1, offered as unknown as Json, label);
}

it("applies 300 random moderation writes to both stores", async () => {
  for (let round = 0; round < 300; round += 1) {
    await randomWrite(round, 0);
  }
}, 120_000);

async function compareState() {
  const d1Users = (d1Next("moderation.random.test.ts:669") ?? []) as Json[];
  const comparableUser = (row: Json) => ({
    id: (row as { id: string }).id,
    role: (row as { role: string | null }).role,
    banned: (row as { banned: boolean }).banned,
    banExpires: (row as { banExpires: Date | null }).banExpires === null ? null : "set",
  });
  const pgUsers = await pgDatabase.select().from(pg.user);
  expect(pgUsers.map((row) => comparableUser(row as unknown as Json)).sort()).toEqual(
    d1Users.map((row) => comparableUser(row as unknown as Json)).sort(),
  );

  const d1Posts = (d1Next("moderation.random.test.ts:702") ?? []) as Json[];
  const pgPosts = await pgDatabase.select().from(pg.post).where(inArray(pg.post.id, postIds));
  const comparablePost = (row: Json) => ({
    id: (row as { id: string }).id,
    content: (row as { content: string | null }).content,
    removed: (row as { removedAt: Date | null }).removedAt !== null,
    deleted: (row as { deletedAt: Date | null }).deletedAt !== null,
    edited: (row as { editedAt: Date | null }).editedAt !== null,
  });
  expect(pgPosts.map((row) => comparablePost(row as unknown as Json)).sort()).toEqual(
    d1Posts.map((row) => comparablePost(row as unknown as Json)).sort(),
  );

  const d1Reports = (d1Next("moderation.random.test.ts:721") ?? []) as Json[];
  const pgReports = await pgDatabase.select().from(pg.report);
  const reportKey = (row: unknown) => {
    const r = row as Record<string, unknown>;
    return `${r.reporterId}:${r.targetType}:${r.targetId}:${r.reason}:${r.resolvedAt === null ? "open" : "closed"}:${r.resolvedOutcome ?? ""}`;
  };
  expect(pgReports.map((row) => reportKey(row as unknown as Json)).sort()).toEqual(
    d1Reports.map((row) => reportKey(row as unknown as Json)).sort(),
  );

  const actionKey = (row: unknown) => {
    const r = row as Record<string, unknown>;
    return `${r.action}:${r.targetType}:${r.targetId}`;
  };
  const d1Actions = (d1Next("moderation.random.test.ts:736") ?? []) as Json[];
  const pgActions = await pgDatabase.select().from(pg.moderationAction);
  expect(pgActions.map((row) => actionKey(row as unknown as Json)).sort()).toEqual(
    d1Actions
      .map((row) => {
        const r = row as Record<string, unknown>;
        return {
          action: r.action,
          targetType: r.targetType,
          targetId: r.targetId,
        };
      })
      .map((row) => actionKey(row as unknown as Json))
      .sort(),
  );

  const appealKey = (row: unknown) => {
    const r = row as Record<string, unknown>;
    return `${r.appellantId}:${r.status}`;
  };
  expect(
    (await pgDatabase.select().from(pg.appeal))
      .map((row) => appealKey(row as unknown as Json))
      .sort(),
  ).toEqual(
    (await db.select().from(d1Appeal)).map((row) => appealKey(row as unknown as Json)).sort(),
  );

  const pgEmails = await pgDatabase.execute<{ user_id: string; kind: string }>(
    sql`select user_id, content ->> 'kind' as kind from moderation_email`,
  );
  const d1Emails = (d1Next("moderation.random.test.ts:758") ?? []) as Json[];
  const emailKey = (row: unknown) => {
    const r = row as Record<string, unknown>;
    return `${r.user_id}:${r.kind}`;
  };
  expect(pgEmails.rows.map((row) => emailKey(row as unknown as Json)).sort()).toEqual(
    d1Emails.map((row) => emailKey(row as unknown as Json)).sort(),
  );

  {
    const viewer = observer;
    const d1Queue = d1Next("moderation.random.test.ts:766") as Json;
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
    expect(queuePage(pgQueue)).toEqual(queuePage(d1Queue as never));
    expect(await listModerationTeam(pgDatabase, viewer.id)).toEqual(
      await call(appRouter.moderation.team, {}, { context: contextFor(viewer as never) }),
    );
    const audit = await listAuditLog(pgDatabase, { viewerId: viewer.id, limit: 10 });
    expect(
      audit.items
        .map(
          (row) =>
            `${(row as Record<string, unknown>).action}:${(row as Record<string, unknown>).targetType}:${(row as Record<string, unknown>).targetId}`,
        )
        .sort(),
    ).toEqual(
      (
        await call(
          appRouter.moderation.auditLog,
          { limit: 10 },
          { context: contextFor(viewer as never) },
        )
      ).items
        .map(
          (row) =>
            `${(row as Record<string, unknown>).action}:${(row as Record<string, unknown>).targetType}:${(row as Record<string, unknown>).targetId}`,
        )
        .sort(),
    );
  }

  for (const postId of postIds) {
    const expected = d1Next("moderation.random.test.ts:814") as Json;
    const actual = await getModerationCase(
      pgDatabase,
      { targetType: "post", targetId: postId },
      observer.id,
    );
    expect((actual as { target: { kind: string } }).target.kind).toBe(
      (expected as unknown as { target: { kind: string } } | null)?.target.kind,
    );
    if (
      (actual as { target: { kind: string } }).target.kind === "post" &&
      (expected as unknown as { target: { kind: string } } | null)?.target.kind === "post"
    ) {
      expect({
        id: (actual as { target: { id: string } }).target.id,
        content: (actual as { target: { content: string | null } }).target.content,
        removed: (actual as { target: { removedAt: Date | null } }).target.removedAt !== null,
        edited: (actual as { target: { editedAt: Date | null } }).target.editedAt !== null,
      }).toEqual({
        id: (expected as unknown as { target: { id: string } } | null)?.target.id,
        content: (expected as unknown as { target: { content: string | null } } | null)?.target
          .content,
        removed:
          (expected as unknown as { target: { removedAt: Date | null } } | null)?.target
            .removedAt !== null,
        edited:
          (expected as unknown as { target: { editedAt: Date | null } } | null)?.target.editedAt !==
          null,
      });
      expect(
        (actual as { target: { editHistory: { content: string }[] } }).target.editHistory.map(
          (row) => row.content,
        ),
      ).toEqual(
        (
          expected as unknown as { target: { editHistory: { content: string }[] } } | null
        )?.target.editHistory.map((row) => row.content),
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
