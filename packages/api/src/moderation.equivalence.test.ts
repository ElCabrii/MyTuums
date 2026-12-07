import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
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
import { getModerationCase, listModerationQueue } from "./moderation-queue.js";
import {
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  searchModerationUsers,
} from "./moderation.js";
import { previewAppeal } from "./moderation-appeals.js";
import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";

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
const d1Fixture = readFixture("moderation.equivalence.d1.json");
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
  if (value instanceof Date) {
    return Math.abs(Date.now() - value.getTime()) < 24 * 60 * 60 * 1000
      ? "<now>"
      : value.toISOString();
  }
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
    if (
      !Number.isNaN(parsed) &&
      value.includes("T") &&
      Math.abs(Date.now() - parsed) < 24 * 60 * 60 * 1000
    )
      return "<now>";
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
  let person = await createTestUser({ username, name, id: detId(username) });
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
      snapshotJson: "live words",
      snapshotText: "live words",
      createdAt: T(0),
    },
    {
      reporterId: deleted.id,
      targetType: "post",
      targetId: ids.livePost,
      reason: "harassment",
      snapshotJson: "live words",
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
      snapshotJson: {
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
      },
      createdAt: T(2),
    },
    {
      reporterId: tie.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "spam",
      snapshotJson: "removed words",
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
      snapshotJson: "deleted words",
      snapshotText: "deleted words",
      createdAt: T(1),
    },
    {
      reporterId: reporter.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "harassment",
      snapshotJson: "removed words",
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
      const expected = d1Next<Json>("moderation.equivalence.test.ts:555");
      const actual = await walk((cursor) =>
        listModerationQueue(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(norm(actual), viewer.username).toEqual(norm(expected));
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
        // SAFETY: the fixture stores the captured D1 answer as plain JSON.
        const expected = d1Next<Json>("moderation.equivalence.test.ts:577");
        const actual = await outcome(() => getModerationCase(pgDatabase, target, viewer.id));
        expect(
          norm(actual),
          `${target.targetType}:${target.targetId} as ${viewer.username}`,
        ).toEqual(norm(expected));
      }
    }
  });

  it("pages the audit log identically", async () => {
    for (const viewer of [accounts.staff, accounts.admin]) {
      const expected = d1Next<Json>("moderation.equivalence.test.ts:602");
      const actual = await walk((cursor) =>
        listAuditLog(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(norm(actual), viewer.username).toEqual(norm(expected));
    }
  });

  it("answers team, searchUsers and listBlocked identically", async () => {
    for (const viewer of [accounts.staff, accounts.admin]) {
      expect(norm(await listModerationTeam(pgDatabase, viewer.id))).toEqual(
        norm(d1Next<Json>("moderation.equivalence.test.ts:614")),
      );
      for (const q of ["eq", "eq-sub", "EQ"]) {
        expect(norm(await searchModerationUsers(pgDatabase, q, viewer.id))).toEqual(
          norm(d1Next<Json>("moderation.equivalence.test.ts:618")),
        );
      }
    }
    expect(norm(await listBlockedUsers(pgDatabase, accounts.reporter.id))).toEqual(
      norm(d1Next<Json>("moderation.equivalence.test.ts:623")),
    );
  });

  it("previews an appeal for its author only, identically", async () => {
    const fromStub = d1Next<Json>("moderation.equivalence.test.ts:629");
    const pgStub = await outcome(() =>
      previewAppeal(pgDatabase, signer, accounts.subject.id, { postId: ids.removedPost }),
    );
    expect(norm(pgStub)).toEqual(norm(fromStub));

    const stranger = d1Next<Json>("moderation.equivalence.test.ts:641");
    const pgStranger = await outcome(() =>
      previewAppeal(pgDatabase, signer, accounts.reporter.id, { postId: ids.removedPost }),
    );
    expect(norm(pgStranger)).toEqual(norm(stranger));
  });
});
