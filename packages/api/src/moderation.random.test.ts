import { readFileSync } from "node:fs";
import { detId, detSeq } from "./testing/det.js";
import { isFixtureNow } from "./testing/fixture-clock.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import {
  moderationAction as d1Action,
  post as d1Post,
  report as d1Report,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { closeDb, db } from "./testing/runtime.js";
import {
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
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

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertions `expect(pgAnswer).toEqual(d1Answer)` were green; d1Next
// only replays those recorded answers in call order.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
function readFixture(name: string): Record<string, Json[]> {
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), "utf8")) as Record<
    string,
    Json[]
  >;
}
const d1Fixture = readFixture("moderation.random.d1.json");
const d1Queues = new Map<string, Json[]>();
function d1Next<T>(key: string): T {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
  return value as T;
}
// SAFETY: the fixture stores JSON (dates as ISO strings); the live Postgres
// answer carries Date objects, so dates compare as strings. Seeded ids are
// deterministic (testing/det.ts, UUIDv5-shaped) and compare exactly; only
// code-generated ids (random UUIDv4) and fresh wall-clock values normalize.
// SAFETY: norm only re-shapes JSON-compatible values (and Date objects) for
// comparison; the cast is the single place the live answer meets the Json type.
const norm = <T>(value: T): Json => normJson(value as Json);
const normJson = (value: Json): Json => {
  if (value instanceof Date) return isFixtureNow(value.getTime()) ? "<now>" : value.toISOString();
  if (value !== null && value.constructor === String) {
    // JSON documents compare structurally (Postgres jsonb reorders keys).
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    // Media paths embed generated ids; seeded ids are deterministic, so this
    // only ever masks code-generated ones.
    const withIds = value.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>",
    );
    if (withIds !== value) return withIds;
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) return "<id>";
    if (value.length > 40 && /^[A-Za-z0-9+/=_-]+$/.test(value)) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Json;
        return Buffer.from(JSON.stringify(norm(decoded))).toString("base64url");
      } catch {
        return value;
      }
    }
    if (value.length > 2 && (value.startsWith("{") || value.startsWith("["))) {
      try {
        // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
        return norm(JSON.parse(value) as Json);
      } catch {
        // not JSON; fall through
      }
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && value.includes("T") && isFixtureNow(parsed)) return "<now>";
    return value;
  }
  if (Array.isArray(value)) return value.map(norm);
  if (value instanceof Object)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        const normalized = norm(v);
        // The D1 schema stored the report snapshot as a text column; Postgres
        // has jsonb. Compare the same document shape.
        if (k === "snapshotJson")
          return [
            "snapshotContent",
            normalized !== null && normalized.constructor === String
              ? normalized
              : JSON.stringify(normalized),
          ];
        return [k, normalized];
      }),
    );
  return value;
};
// SAFETY: fixture values are plain JSON captured from the green dual-store run;
// each helper's single cast is the only place they meet the row type.
const asAuditRows = <T>(
  input: T,
): {
  action: string;
  targetType: string;
  targetPostId: string | null;
  targetUserId: string | null;
}[] =>
  input as {
    action: string;
    targetType: string;
    targetPostId: string | null;
    targetUserId: string | null;
  }[];
// SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.

const seq = detSeq("modrand");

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
function sameOutcome(d1: Json, offered: Outcome<unknown>, label: string) {
  // SAFETY: the fixture stores the captured outcome as plain JSON.
  const a = d1 as { ok: boolean; code?: string };
  expect(offered.ok, label).toBe(a.ok);
  if (!a.ok && !offered.ok) expect(offered.code, label).toBe(a.code);
  if (a.ok && offered.ok) {
    const kind = label.split(" ")[2] ?? "unknown";
    successes.set(kind, (successes.get(kind) ?? 0) + 1);
  }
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
      id: detId(`modrand-${index}`),
    });
    if (ranks[index] !== "user") {
      // SAFETY: the fixture's rank list contains only USER_ROLES names.
      await setUserRole(person.id, ranks[index] as UserRole);
      person = await freshSessionFor(person);
    }
    accounts.push({ ...person, username: `modrand-${index}` });
  }
  const admin = await createTestUser({
    username: "modrand-observer",
    name: "Observer",
    id: detId("modrand-observer"),
  });
  await setUserRole(admin.id, "admin");
  observer = { ...(await freshSessionFor(admin)), username: "modrand-observer" };
  const staff = await createTestUser({
    username: "modrand-reviewer",
    name: "Reviewer",
    id: detId("modrand-reviewer"),
  });
  await setUserRole(staff.id, "staff");
  reviewer = { ...(await freshSessionFor(staff)), username: "modrand-reviewer" };
  for (let index = 0; index < 4; index += 1) {
    const person = await createTestUser({
      username: `modrand-appeal-${index}`,
      name: `Appeal Subject ${index}`,
      id: detId(`modrand-appeal-${index}`),
    });
    appealSubjects.push({ ...person, username: `modrand-appeal-${index}` });
  }
  for (let index = 0; index < 24; index += 1) {
    const author = pick(accounts);
    const id = seq();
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
  // SQLite's GROUP BY sorted by the grouped columns; pin the same order so
  // Postgres's HashAggregate never changes which open report `pick()` chooses.
  return db
    .select({ targetType: d1Report.targetType, targetId: d1Report.targetId })
    .from(d1Report)
    .where(sql`${d1Report.resolvedAt} is null`)
    .groupBy(d1Report.targetType, d1Report.targetId)
    .orderBy(d1Report.targetType, d1Report.targetId);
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
      const d1 = d1Next<Json>("moderation.random.test.ts:247");
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "post",
          targetId,
          reason: "spam",
        }),
      );
      // Pin the report to a round-deterministic instant so queue order never
      // depends on the clock.
      await db
        .update(d1Report)
        .set({ createdAt: new Date(Date.UTC(2026, 0, 1) + round * 60_000) })
        .where(eq(d1Report.targetId, targetId));
      sameOutcome(d1, offered, label);
    } else {
      const targetId = pick(accounts).id;
      const d1 = d1Next<Json>("moderation.random.test.ts:265");
      const offered = await settle(() =>
        reportContent(pgDatabase, {
          reporterId: reportActor.id,
          targetType: "user",
          targetId,
          reason: "underage",
        }),
      );
      // Pin the report to a round-deterministic instant so queue order never
      // depends on the clock.
      await db
        .update(d1Report)
        .set({ createdAt: new Date(Date.UTC(2026, 0, 1) + round * 60_000) })
        .where(eq(d1Report.targetId, targetId));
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
    const d1 = d1Next<Json>("moderation.random.test.ts:293");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:316");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:337");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:358");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:379");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:401");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:423");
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
      unbanUser(moderationContext(), {
        userId: subject.id,
        actorId: actor.id,
        actorRole: "admin",
        note: "reset",
      }),
    );
    const d1Ban = d1Next<Json>("moderation.random.test.ts:462");
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: actor.id,
        actorRole: "admin",
        reason: `appeal ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan, `${label} ban`);
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    if (!(d1Ban as { ok: boolean } | null)?.ok || !pgBan.ok) return;
    const d1ActionRow = (
      await db
        .select()
        .from(d1Action)
        .where(sql`${d1Action.targetId} = ${subject.id} and ${d1Action.action} = 'user_banned'`)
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
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: seq(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1 = d1Next<Json>("moderation.random.test.ts:513");
    const offered = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1, offered, label);
    return;
  }

  if (action === "review") {
    const subject = pick(appealSubjects);
    await settle(() =>
      unbanUser(moderationContext(), {
        userId: subject.id,
        actorId: observer.id,
        actorRole: "admin",
        note: "reset",
      }),
    );
    const d1Ban = d1Next<Json>("moderation.random.test.ts:544");
    const pgBan = await settle(() =>
      banUser(moderationContext(), {
        userId: subject.id,
        actorId: observer.id,
        actorRole: "admin",
        reason: `review ban ${round}`,
      }),
    );
    sameOutcome(d1Ban, pgBan, `${label} ban`);
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    if (!(d1Ban as { ok: boolean } | null)?.ok || !pgBan.ok) return;
    const d1ActionRow = (
      await db
        .select()
        .from(d1Action)
        .where(sql`${d1Action.targetId} = ${subject.id} and ${d1Action.action} = 'user_banned'`)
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
    const pgToken = await signer.sign({
      purpose: "appeal",
      actionId: pgActionRow.id,
      userId: subject.id,
      nonce: seq(),
      iat: Math.floor(Date.now() / 1000),
    });
    const d1Open = d1Next<Json>("moderation.random.test.ts:595");
    const pgOpen = await settle(() =>
      openAppeal(pgDatabase, { token: pgToken, reason, appealToken: signer }),
    );
    sameOutcome(d1Open, pgOpen, `${label} open`);
    // SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
    if (!(d1Open as { ok: boolean } | null)?.ok || !pgOpen.ok) return;
    const outcome = chance(0.5) ? "upheld" : "overturned";
    const d1Review = d1Next<Json>("moderation.random.test.ts:608");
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
    const d1 = d1Next<Json>("moderation.random.test.ts:638");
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
  const d1 = d1Next<Json>("moderation.random.test.ts:655");
  const offered = await settle(() => editPost(pgDatabase, authorAccount.id, postId, content));
  sameOutcome(d1, offered, label);
}

it("applies 300 random moderation writes to both stores", async () => {
  for (let round = 0; round < 300; round += 1) {
    await randomWrite(round, 0);
  }
}, 120_000);

async function compareState() {
  // SAFETY: the D1 rows were captured in the green dual-store run.
  const d1Users = d1Next<typeof pgUsers>("moderation.random.test.ts:669");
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

  const d1Posts = d1Next<typeof pgPosts>("moderation.random.test.ts:702");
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

  const d1Reports = d1Next<
    (Omit<(typeof pgReports)[number], "targetId"> & {
      targetId?: string;
      targetPostId?: string | null;
      targetUserId?: string | null;
    })[]
  >("moderation.random.test.ts:721");
  const pgReports = await pgDatabase.select().from(pg.report);
  // SAFETY: fixture rows keep the D1 column names (targetPostId/targetUserId).
  const reportKey = (row: {
    reporterId: string;
    targetType: string;
    targetId?: string;
    targetPostId?: string | null;
    targetUserId?: string | null;
    reason: string;
    resolvedAt: Date | null;
    resolvedOutcome: string | null;
  }) =>
    `${row.reporterId}:${row.targetType}:${row.targetId ?? row.targetPostId ?? row.targetUserId ?? ""}:${row.reason}:${row.resolvedAt === null ? "open" : "closed"}:${row.resolvedOutcome ?? ""}`;
  expect(pgReports.map(reportKey).sort()).toEqual(d1Reports.map(reportKey).sort());

  const actionKey = (row: { action: string; targetType: string; targetId: string }) =>
    `${row.action}:${row.targetType}:${row.targetId}`;
  const d1Actions = d1Next<
    ((typeof pgActions)[number] & { targetPostId?: string | null; targetUserId?: string | null })[]
  >("moderation.random.test.ts:736");
  const pgActions = await pgDatabase.select().from(pg.moderationAction);
  expect(pgActions.map(actionKey).sort()).toEqual(
    d1Actions
      .map((row) => ({
        action: row.action,
        targetType: row.targetType,
        // SAFETY: the fixture rows keep the D1 column names.
        targetId: row.targetPostId ?? row.targetUserId ?? row.targetId,
      }))
      .map(actionKey)
      .sort(),
  );

  // SAFETY: fixture rows keep the D1 column name (userId) for the appellant.
  const appealKey = (row: { appellantId?: string; userId?: string; status: string }) =>
    `${row.appellantId ?? row.userId}:${row.status}`;
  expect((await pgDatabase.select().from(pg.appeal)).map(appealKey).sort()).toEqual(
    // SAFETY: the fixture stores the already-mapped "appellant:status" keys.
    d1Next<string[]>("moderation.random.test.ts:752").sort(),
  );

  const pgEmails = await pgDatabase.execute<{ user_id: string; kind: string }>(
    sql`select user_id, content ->> 'kind' as kind from moderation_email`,
  );
  const d1Emails = d1Next<{ user_id: string; kind: string }[]>("moderation.random.test.ts:758");
  const emailKey = (row: Json) => {
    // SAFETY: both sides produce the same { user_id, kind } rows.
    const r = row as { user_id: string; kind: string };
    return `${r.user_id}:${r.kind}`;
  };
  expect(pgEmails.rows.map(emailKey).sort()).toEqual(d1Emails.map(emailKey).sort());

  {
    const viewer = observer;
    const d1Queue = d1Next<Json>("moderation.random.test.ts:766");
    const pgQueue = await listModerationQueue(pgDatabase, { viewerId: viewer.id, limit: 5 });
    const queuePage = <T>(page: T) => {
      // SAFETY: both sides carry the same queue page shape.
      const p = page as {
        items: {
          targetType: string;
          targetId: string;
          reportCount: number;
          reasons: string[];
          appeals: unknown[];
          preview: unknown;
        }[];
        nextCursor: string | null;
      };
      return {
        items: p.items.map((item) => ({
          targetType: item.targetType,
          targetId: item.targetId,
          reportCount: item.reportCount,
          reasons: item.reasons,
          appealCount: item.appeals.length,
        })),
      };
    };
    expect(queuePage(pgQueue)).toEqual(queuePage(d1Queue));
    expect(norm(await listModerationTeam(pgDatabase, viewer.id))).toEqual(
      norm(d1Next<Json>("moderation.random.test.ts:792")),
    );
    const audit = await listAuditLog(pgDatabase, { viewerId: viewer.id, limit: 10 });
    const d1Audit = d1Next<Json[]>("moderation.random.test.ts:795");
    const d1Keys = asAuditRows(d1Audit)
      .map((row) => `${row.action}:${row.targetType}:${row.targetPostId ?? row.targetUserId ?? ""}`)
      .sort();
    expect(
      audit.items
        .map(
          (row) => `${row.action}:${row.targetType}:${row.targetPostId ?? row.targetUserId ?? ""}`,
        )
        .sort(),
    ).toEqual(d1Keys);
  }

  for (const postId of postIds) {
    const expected = d1Next<{
      target: {
        kind: string;
        id: string;
        content: string | null;
        removedAt: Date | null;
        editedAt: Date | null;
        editHistory: { content: string }[];
      };
    }>("moderation.random.test.ts:814");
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
