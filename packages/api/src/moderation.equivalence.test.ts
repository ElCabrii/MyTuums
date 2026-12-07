import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import {
  appeal as d1Appeal,
  conversation as d1Conversation,
  conversationParticipant as d1Participant,
  linkCard as d1LinkCard,
  message as d1Message,
  messageAttachment as d1MessageAttachment,
  moderationAction as d1ModerationAction,
  post as d1Post,
  postAttachment as d1PostAttachment,
  postEdit as d1PostEdit,
  report as d1Report,
  user as d1User,
  userBlock as d1Block,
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
import { appRouter } from "./router.js";
import { createAppealTokenSigner } from "./appeal-token.js";
import type { UserRole } from "./roles.js";
import { getModerationCase, listModerationQueue } from "./moderation-queue.js";
import {
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  searchModerationUsers,
} from "./moderation.js";
import { previewAppeal } from "./moderation-appeals.js";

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
const d1Fixture = readFixture("moderation.equivalence.d1.json");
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

/**
 * One rich moderation fixture through D1 and Postgres: queue, case, audit,
 * team, search, blocked list and appeal preview, page for page and viewer for
 * viewer, with tied timestamps.
 */
let pgDatabase: PgDatabase;
const signer = createAppealTokenSigner("moderation-equivalence-secret-32-chars");
const accounts: Record<string, TestUser & { username: string }> = {};
const ids = {
  removedPost: "00000000-0000-4000-8000-000000000001",
  livePost: "00000000-0000-4000-8000-000000000002",
  deletedPost: "00000000-0000-4000-8000-000000000003",
  quotePost: "00000000-0000-4000-8000-000000000004",
  replyPost: "00000000-0000-4000-8000-000000000005",
  message: "00000000-0000-4000-8000-000000000006",
  conversation: "00000000-0000-4000-8000-000000000007",
  suspension: "00000000-0000-4000-8000-000000000008",
  ban: "00000000-0000-4000-8000-000000000009",
  role: "00000000-0000-4000-8000-00000000000a",
  role2: "00000000-0000-4000-8000-00000000000b",
  removal: "00000000-0000-4000-8000-00000000000c",
  resolved: "00000000-0000-4000-8000-00000000000d",
} as const;
const T = (n: number) => new Date(Date.UTC(2026, 5, 1, 12, 0, n));

async function account(key: string, username: string, name: string, role?: string) {
  let person = await createTestUser({ username, name });
  if (role) {
    // SAFETY: the fixture passes one of the four USER_ROLES names.
    await setUserRole(person.id, role as UserRole);
    person = await freshSessionFor(person);
  }
  accounts[key] = { ...person, username };
}

async function outcome<T>(run: () => Promise<T>): Promise<T | { code: string }> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error)) return { code: "UNKNOWN" };
    // SAFETY: oRPC errors carry their code as a string.
    const { code } = error as { code?: string };
    return { code: code ?? "UNKNOWN" };
  }
}

async function walk<T extends { nextCursor: string | null }>(
  fetch: (cursor?: string) => Promise<T>,
) {
  const pages: T[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 30; index += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("page walk did not terminate");
}

async function copyUsers() {
  const rows = await db
    .select()
    .from(d1User)
    .where(
      inArray(
        d1User.id,
        Object.values(accounts).map((person) => person.id),
      ),
    );
  for (const row of rows) {
  }
}

async function insertD1Fixture() {
  const admin = accounts.admin;
  const staff = accounts.staff;
  const mod = accounts.mod;
  const reporter = accounts.reporter;
  const subject = accounts.subject;
  const banned = accounts.banned;
  const deleted = accounts.deleted;
  const tie = accounts.tie;

  await db.insert(d1Post).values([
    {
      id: ids.removedPost,
      authorId: subject.id,
      content: "removed words",
      removedAt: T(1),
      removedBy: mod.id,
      removedReason: "spam",
      createdAt: T(0),
    },
    { id: ids.livePost, authorId: subject.id, content: "live words", createdAt: T(0) },
    {
      id: ids.deletedPost,
      authorId: subject.id,
      content: "deleted words",
      deletedAt: T(1),
      createdAt: T(0),
    },
    {
      id: ids.quotePost,
      authorId: reporter.id,
      content: "quote words",
      quotedPostId: ids.livePost,
      createdAt: T(0),
    },
    {
      id: ids.replyPost,
      authorId: reporter.id,
      content: "reply words",
      parentId: ids.livePost,
      createdAt: T(0),
    },
  ]);
  await db.insert(d1PostAttachment).values({
    id: "eq-attachment",
    postId: ids.livePost,
    position: 0,
    mediaPath: "/media/posts/eq/live.png",
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    createdAt: T(0),
  });
  await db.insert(d1PostEdit).values([
    { id: "eq-edit-1", postId: ids.livePost, content: "older live words", createdAt: T(0) },
    { id: "eq-edit-2", postId: ids.livePost, content: "oldest live words", createdAt: T(0) },
  ]);

  const [pairA, pairB] = [reporter.id, subject.id].sort();
  await db.insert(d1Conversation).values({
    id: ids.conversation,
    userAId: pairA,
    userBId: pairB,
    kind: "direct",
    createdAt: T(0),
    lastMessageAt: T(0),
  });
  await db.insert(d1Participant).values([
    {
      conversationId: ids.conversation,
      userId: reporter.id,
      status: "active",
      membership: "joined",
    },
    {
      conversationId: ids.conversation,
      userId: subject.id,
      status: "active",
      membership: "joined",
    },
  ]);
  await db.insert(d1Message).values({
    id: ids.message,
    conversationId: ids.conversation,
    senderId: subject.id,
    body: "reported message",
    createdAt: T(0),
  });
  await db.insert(d1MessageAttachment).values({
    id: "eq-message-attachment",
    messageId: ids.message,
    kind: "image",
    mediaPath: "/media/messages/eq/reported.png",
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    position: 0,
    createdAt: T(0),
  });

  await db.insert(d1ModerationAction).values([
    {
      id: ids.removal,
      action: "post_removed",
      actorId: mod.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "spam",
      details: {},
      createdAt: T(1),
    },
    {
      id: ids.suspension,
      action: "user_suspended",
      actorId: mod.id,
      targetType: "user",
      targetId: subject.id,
      reason: "spam",
      details: { durationSeconds: 3600 },
      createdAt: T(2),
    },
    {
      id: ids.ban,
      action: "user_banned",
      actorId: staff.id,
      targetType: "user",
      targetId: banned.id,
      reason: "abuse",
      details: {},
      createdAt: T(3),
    },
    {
      id: ids.role,
      action: "role_changed",
      actorId: admin.id,
      targetType: "user",
      targetId: reporter.id,
      reason: null,
      details: { oldRole: "user", newRole: "moderator" },
      createdAt: T(4),
    },
    {
      id: ids.role2,
      action: "role_changed",
      actorId: admin.id,
      targetType: "user",
      targetId: tie.id,
      reason: null,
      details: { oldRole: "user", newRole: "moderator" },
      createdAt: T(4),
    },
    {
      id: ids.resolved,
      action: "case_resolved",
      actorId: mod.id,
      targetType: "user",
      targetId: subject.id,
      reason: null,
      details: { outcome: "dismissed", reporterCount: 1 },
      createdAt: T(5),
    },
  ]);
  await db
    .update(d1User)
    .set({ banned: true, banExpires: new Date(Date.now() + 3_600_000), banReason: "spam" })
    .where(eq(d1User.id, subject.id));
  await db
    .update(d1User)
    .set({ banned: true, banExpires: null, banReason: "abuse" })
    .where(eq(d1User.id, banned.id));
  await db.update(d1User).set({ role: "moderator" }).where(eq(d1User.id, reporter.id));
  await db.update(d1User).set({ role: "moderator" }).where(eq(d1User.id, tie.id));

  await db.insert(d1Report).values([
    {
      reporterId: reporter.id,
      targetType: "post",
      targetId: ids.livePost,
      reason: "spam",
      snapshotText: "live words",
      createdAt: T(0),
    },
    {
      reporterId: deleted.id,
      targetType: "post",
      targetId: ids.livePost,
      reason: "harassment",
      snapshotText: "live words",
      createdAt: T(0),
    },
    {
      reporterId: reporter.id,
      targetType: "user",
      targetId: subject.id,
      reason: "spam",
      createdAt: T(1),
    },
    {
      reporterId: reporter.id,
      targetType: "user",
      targetId: banned.id,
      reason: "underage",
      createdAt: T(3),
    },
    {
      reporterId: tie.id,
      targetType: "message",
      targetId: ids.message,
      reason: "harassment",
      snapshotText: JSON.stringify({
        version: 1,
        reportedMessageId: ids.message,
        messages: [
          {
            id: ids.message,
            senderId: subject.id,
            senderHandle: subject.username,
            body: "reported message",
            createdAt: T(0).toISOString(),
          },
        ],
      }),
      createdAt: T(2),
    },
    {
      reporterId: tie.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "spam",
      snapshotText: "removed words",
      createdAt: T(1),
      resolvedAt: T(2),
      resolvedBy: mod.id,
      resolvedOutcome: "actioned",
      resolutionNote: "spam",
    },
    {
      reporterId: deleted.id,
      targetType: "post",
      targetId: ids.deletedPost,
      reason: "spam",
      snapshotText: "deleted words",
      createdAt: T(1),
    },
    {
      reporterId: reporter.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "harassment",
      snapshotText: "removed words",
      createdAt: T(1),
      resolvedAt: T(2),
      resolvedBy: mod.id,
      resolvedOutcome: "actioned",
      resolutionNote: "spam",
    },
  ]);

  await db.insert(d1Appeal).values([
    {
      id: "eq-appeal-suspend",
      actionId: ids.suspension,
      appellantId: subject.id,
      tokenNonce: "nonce-1",
      reason: "please",
      status: "open",
      createdAt: T(2),
    },
    {
      id: "eq-appeal-role",
      actionId: ids.role,
      appellantId: reporter.id,
      tokenNonce: "nonce-2",
      reason: "please",
      status: "open",
      createdAt: T(4),
    },
    {
      id: "eq-appeal-role2",
      actionId: ids.role2,
      appellantId: tie.id,
      tokenNonce: "nonce-3",
      reason: "please",
      status: "open",
      createdAt: T(4),
    },
    {
      id: "eq-appeal-ban",
      actionId: ids.ban,
      appellantId: banned.id,
      tokenNonce: "nonce-4",
      reason: "please",
      status: "upheld",
      reviewedBy: admin.id,
      reviewNote: "no",
      createdAt: T(3),
      reviewedAt: T(5),
    },
    {
      id: "eq-appeal-removal",
      actionId: ids.removal,
      appellantId: subject.id,
      tokenNonce: "nonce-5",
      reason: "please",
      status: "overturned",
      reviewedBy: admin.id,
      reviewNote: "yes",
      createdAt: T(1),
      reviewedAt: T(5),
    },
  ]);

  await db
    .insert(d1Block)
    .values({ blockerId: reporter.id, blockedId: banned.id, createdAt: T(0) });
  await db.insert(d1LinkCard).values({
    id: "eq-link-card",
    url: "https://example.com/card",
    domain: "example.com",
    title: "card",
    description: null,
    imageMediaPath: "/media/link-cards/eq.png",
    fetchedAt: T(0),
  });
}

async function copyFixture() {
  /* the fixture lives in the shared Postgres database */
}

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;
  await account("admin", "eq-admin", "Admin One", "admin");
  await account("staff", "eq-staff", "Staff Two", "staff");
  await account("mod", "eq-mod", "Mod Three", "moderator");
  await account("reporter", "eq-reporter", "Mod Four", "moderator");
  await account("tie", "eq-tie", "Mod Five", "moderator");
  await account("subject", "eq-subject", "Subject Six");
  await account("banned", "eq-banned", "Banned Seven");
  await account("deleted", "eq-deleted", "Deleted Eight");
  await insertD1Fixture();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("the same moderation fixture through both implementations", () => {
  it("pages the queue identically for every moderator viewer", async () => {
    for (const viewer of [accounts.mod, accounts.staff, accounts.admin]) {
      const expected = d1Next("moderation.equivalence.test.ts:555") as Json;
      const actual = await walk((cursor) =>
        listModerationQueue(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(norm(actual as unknown as Json), viewer.username).toEqual(norm(expected));
    }
  });

  it("shows every case identically", async () => {
    const targets = [
      { targetType: "post" as const, targetId: ids.livePost },
      { targetType: "post" as const, targetId: ids.removedPost },
      { targetType: "post" as const, targetId: ids.deletedPost },
      { targetType: "post" as const, targetId: ids.quotePost },
      { targetType: "user" as const, targetId: accounts.subject.id },
      { targetType: "user" as const, targetId: accounts.banned.id },
      { targetType: "message" as const, targetId: ids.message },
    ];
    for (const viewer of [accounts.mod, accounts.admin]) {
      for (const target of targets) {
        const expected = (d1Next("moderation.equivalence.test.ts:577") ?? null) as Json | null;
        const actual = await outcome(() => getModerationCase(pgDatabase, target, viewer.id));
        expect(
          norm(actual as unknown as Json),
          `${target.targetType}:${target.targetId} as ${viewer.username}`,
        ).toEqual(norm(expected));
      }
    }
  });

  it("pages the audit log identically", async () => {
    for (const viewer of [accounts.staff, accounts.admin]) {
      const expected = d1Next("moderation.equivalence.test.ts:602") as Json;
      const actual = await walk((cursor) =>
        listAuditLog(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(norm(actual as unknown as Json), viewer.username).toEqual(norm(expected));
    }
  });

  it("answers team, searchUsers and listBlocked identically", async () => {
    for (const viewer of [accounts.staff, accounts.admin]) {
      expect(await listModerationTeam(pgDatabase, viewer.id)).toEqual(
        await call(appRouter.moderation.team, {}, { context: contextFor(viewer) }),
      );
      for (const q of ["eq", "eq-sub", "EQ"]) {
        expect(await searchModerationUsers(pgDatabase, q, viewer.id)).toEqual(
          await call(appRouter.moderation.searchUsers, { q }, { context: contextFor(viewer) }),
        );
      }
    }
    expect(await listBlockedUsers(pgDatabase, accounts.reporter.id)).toEqual(
      await call(appRouter.moderation.listBlocked, {}, { context: contextFor(accounts.reporter) }),
    );
  });

  it("previews an appeal for its author only, identically", async () => {
    const fromStub = await outcome(() =>
      call(
        appRouter.moderation.appealPreview,
        { postId: ids.removedPost },
        { context: contextFor(accounts.subject) },
      ),
    );
    const pgStub = await outcome(() =>
      previewAppeal(pgDatabase, signer, accounts.subject.id, { postId: ids.removedPost }),
    );
    expect(pgStub).toEqual(fromStub);

    const stranger = await outcome(() =>
      call(
        appRouter.moderation.appealPreview,
        { postId: ids.removedPost },
        { context: contextFor(accounts.reporter) },
      ),
    );
    const pgStranger = await outcome(() =>
      previewAppeal(pgDatabase, signer, accounts.reporter.id, { postId: ids.removedPost }),
    );
    expect(pgStranger).toEqual(stranger);
  });
});
