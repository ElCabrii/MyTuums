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
import { appRouter } from "../router.js";
import { createAppealTokenSigner } from "../appeal-token.js";
import type { UserRole } from "../roles.js";
import { getModerationCase, listModerationQueue } from "./moderation-queue.js";
import {
  listAuditLog,
  listBlockedUsers,
  listModerationTeam,
  searchModerationUsers,
} from "./moderation.js";
import { previewAppeal } from "./moderation-appeals.js";

/**
 * One rich moderation fixture through D1 and Postgres: queue, case, audit,
 * team, search, blocked list and appeal preview, page for page and viewer for
 * viewer, with tied timestamps.
 */

let pgDb: PgTestDatabase;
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
      targetPostId: ids.removedPost,
      reason: "spam",
      details: {},
      createdAt: T(1),
    },
    {
      id: ids.suspension,
      action: "user_suspended",
      actorId: mod.id,
      targetType: "user",
      targetUserId: subject.id,
      reason: "spam",
      details: { durationSeconds: 3600 },
      createdAt: T(2),
    },
    {
      id: ids.ban,
      action: "user_banned",
      actorId: staff.id,
      targetType: "user",
      targetUserId: banned.id,
      reason: "abuse",
      details: {},
      createdAt: T(3),
    },
    {
      id: ids.role,
      action: "role_changed",
      actorId: admin.id,
      targetType: "user",
      targetUserId: reporter.id,
      reason: null,
      details: { oldRole: "user", newRole: "moderator" },
      createdAt: T(4),
    },
    {
      id: ids.role2,
      action: "role_changed",
      actorId: admin.id,
      targetType: "user",
      targetUserId: tie.id,
      reason: null,
      details: { oldRole: "user", newRole: "moderator" },
      createdAt: T(4),
    },
    {
      id: ids.resolved,
      action: "case_resolved",
      actorId: mod.id,
      targetType: "user",
      targetUserId: subject.id,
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
      snapshotContent: "live words",
      createdAt: T(0),
    },
    {
      reporterId: deleted.id,
      targetType: "post",
      targetId: ids.livePost,
      reason: "harassment",
      snapshotContent: "live words",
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
      snapshotContent: JSON.stringify({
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
      snapshotContent: "removed words",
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
      snapshotContent: "deleted words",
      createdAt: T(1),
    },
    {
      reporterId: reporter.id,
      targetType: "post",
      targetId: ids.removedPost,
      reason: "harassment",
      snapshotContent: "removed words",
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
  await copyUsers();
  for (const table of [
    { d1: d1Post, pg: pg.post },
    { d1: d1PostAttachment, pg: pg.postAttachment },
    { d1: d1PostEdit, pg: pg.postEdit },
    { d1: d1Conversation, pg: pg.conversation },
    { d1: d1Participant, pg: pg.conversationParticipant },
    { d1: d1Message, pg: pg.message },
    { d1: d1MessageAttachment, pg: pg.messageAttachment },
    { d1: d1Block, pg: pg.userBlock },
    { d1: d1LinkCard, pg: pg.linkCard },
  ] as const) {
    const rows = await db.select().from(table.d1);
    if (rows.length > 0) {
      await pgDatabase.insert(table.pg).values(rows);
    }
  }

  const actions = await db.select().from(d1ModerationAction);
  for (const row of actions) {
    const values: typeof pg.moderationAction.$inferInsert = {
      id: row.id,
      action: row.action,
      actorId: row.actorId,
      targetType: row.targetType,
      targetId: row.targetPostId ?? row.targetUserId ?? "",
      reason: row.reason,
      note: row.note,
      // SAFETY: the D1 details column is the same action-specific JSON object.
      details: row.details as pg.ModerationActionDetails,
      createdAt: row.createdAt,
    };
    await pgDatabase.insert(pg.moderationAction).values(values);
  }

  const reports = await db.select().from(d1Report);
  for (const row of reports) {
    const isMessage = row.targetType === "message";
    await pgDatabase.insert(pg.report).values({
      reporterId: row.reporterId,
      targetType: row.targetType,
      targetId: row.targetId,
      reason: row.reason,
      snapshotText: isMessage ? null : row.snapshotContent,
      snapshotJson: isMessage && row.snapshotContent ? JSON.parse(row.snapshotContent) : null,
      createdAt: row.createdAt,
      resolvedAt: row.resolvedAt,
      resolvedBy: row.resolvedBy,
      resolvedOutcome: row.resolvedOutcome,
      resolutionNote: row.resolutionNote,
    });
  }

  const appeals = await db.select().from(d1Appeal);
  await pgDatabase.insert(pg.appeal).values(appeals);
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  await account("admin", "eq-admin", "Admin One", "admin");
  await account("staff", "eq-staff", "Staff Two", "staff");
  await account("mod", "eq-mod", "Mod Three", "moderator");
  await account("reporter", "eq-reporter", "Mod Four", "moderator");
  await account("tie", "eq-tie", "Mod Five", "moderator");
  await account("subject", "eq-subject", "Subject Six");
  await account("banned", "eq-banned", "Banned Seven");
  await account("deleted", "eq-deleted", "Deleted Eight");
  await insertD1Fixture();
  await copyFixture();
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

describe("the same moderation fixture through both implementations", () => {
  it("pages the queue identically for every moderator viewer", async () => {
    for (const viewer of [accounts.mod, accounts.staff, accounts.admin]) {
      const expected = await walk((cursor) =>
        call(appRouter.moderation.queue, { cursor, limit: 2 }, { context: contextFor(viewer) }),
      );
      const actual = await walk((cursor) =>
        listModerationQueue(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(actual, viewer.username).toEqual(expected);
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
        const expected = await outcome(() =>
          call(appRouter.moderation.case, target, { context: contextFor(viewer) }),
        );
        const actual = await outcome(() => getModerationCase(pgDatabase, target, viewer.id));
        if ("reports" in actual && "reports" in expected) {
          const normalize = <R extends { snapshotContent: string | null }>(reports: R[]) =>
            reports.map((report) => ({
              ...report,
              snapshotContent: report.snapshotContent?.startsWith("{")
                ? "message-snapshot"
                : report.snapshotContent,
            }));
          expect(
            { ...actual, reports: normalize(actual.reports) },
            `${target.targetType}:${target.targetId} as ${viewer.username}`,
          ).toEqual({ ...expected, reports: normalize(expected.reports) });
        } else {
          expect(actual).toEqual(expected);
        }
      }
    }
  });

  it("pages the audit log identically", async () => {
    for (const viewer of [accounts.staff, accounts.admin]) {
      const expected = await walk((cursor) =>
        call(appRouter.moderation.auditLog, { cursor, limit: 2 }, { context: contextFor(viewer) }),
      );
      const actual = await walk((cursor) =>
        listAuditLog(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
      );
      expect(actual, viewer.username).toEqual(expected);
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
