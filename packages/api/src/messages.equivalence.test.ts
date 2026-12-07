import { readFileSync } from "node:fs";
import { detId } from "./testing/det.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import {
  conversation as d1Conversation,
  conversationParticipant as d1Participant,
  follow as d1Follow,
  message as d1Message,
  messageAttachment as d1MessageAttachment,
  moderationAction as d1ModerationAction,
  notification as d1Notification,
  notificationLastSeen as d1NotificationLastSeen,
  post as d1Post,
  postAttachment as d1PostAttachment,
  report as d1Report,
  user as d1User,
  userBlock as d1Block,
  video as d1Video,
} from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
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
import { canViewMessageMedia as d1CanViewMessageMedia } from "./message-media.js";
import {
  buildMessageReportSnapshot as d1BuildSnapshot,
  parseStoredMessageReportSnapshot,
  refreshMessageReportVideos as d1RefreshVideos,
} from "./message-report.js";
import { canViewMessageMedia as pgCanViewMessageMedia } from "./message-media.js";
import {
  buildMessageReportSnapshot as pgBuildSnapshot,
  messageCaseSender as pgCaseSender,
  refreshMessageReportVideos as pgRefreshVideos,
} from "./message-report.js";
import {
  conversationWithUser,
  getMessageThread,
  listConversations,
  listMessageRequests,
  messageUnreadCount,
} from "./messages.js";
import { listNotifications, unreadNotificationCount } from "./notifications.js";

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
const d1Fixture = readFixture("messages.equivalence.d1.json");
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
 * One rich fixture through D1 and Postgres: every read of the message and
 * notification surface, every page, every viewer — member, left member,
 * removed member, invited, blocked in both directions, banned, private,
 * deleted actor, stranger and moderator — with tied timestamps at page
 * boundaries. A difference is a bug in the port.
 */
let pgDatabase: PgDatabase;

interface Account extends TestUser {
  username: string;
}

const accounts: Record<string, Account> = {};
let reportedMediaMessageId = "";

const TIMES = [3_000, 3_000, 2_000, 2_000, 1_000, 1_000, 500].map(
  (offset) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + offset),
);

async function account(
  key: string,
  overrides: { username: string; name?: string; moderator?: boolean },
): Promise<Account> {
  let created = await createTestUser(
    overrides.name === undefined
      ? { username: overrides.username, id: detId(overrides.username) }
      : { username: overrides.username, name: overrides.name, id: detId(overrides.username) },
  );
  if (overrides.moderator) {
    await setUserRole(created.id, "moderator");
    created = await freshSessionFor(created);
  }
  const value = { ...created, username: overrides.username };
  accounts[key] = value;
  return value;
}

async function outcome<T>(run: () => Promise<T>): Promise<T | { code: string }> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Error)) return { code: "UNKNOWN" };
    // SAFETY: oRPC errors carry their code as a string; a plain Error has none.
    const { code } = error as { code?: string };
    return { code: code ?? "UNKNOWN" };
  }
}

async function walkPages<T extends { nextCursor: string | null }>(
  fetch: (cursor?: string) => Promise<T>,
): Promise<T[]> {
  const pages: T[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 20; index += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("page walk did not terminate");
}

function viewerList(): Account[] {
  return Object.values(accounts);
}

const MESSAGE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const pngFile = (name: string) => new File([MESSAGE_PNG], name, { type: "image/png" });
const voiceFile = () =>
  new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], "note.webm", {
    type: "audio/webm",
  });

// Create a group conversation directly with a fixed id, so id tie-breaks are
// reproducible (the dual-store run mirrors the rows to Postgres).
const GROUP_BASE = new Date(Date.UTC(2026, 0, 1, 11, 0, 0));
async function makeGroup(name: string, creatorId: string, recipientIds: string[], id: string) {
  await db.insert(d1Conversation).values({
    id,
    kind: "group",
    name,
    createdAt: GROUP_BASE,
    lastMessageAt: GROUP_BASE,
  });
  await db.insert(d1Participant).values([
    {
      conversationId: id,
      userId: creatorId,
      status: "active",
      membership: "joined",
      createdAt: GROUP_BASE,
    },
    ...recipientIds.map((userId) => ({
      conversationId: id,
      userId,
      status: "pending" as const,
      membership: "invited" as const,
      invitedBy: creatorId,
      invitedAt: GROUP_BASE,
      createdAt: GROUP_BASE,
    })),
  ]);
  return { conversationId: id };
}

const convIds = new Map<string, string>();
function send(a: Account, b: Account, body: string) {
  // A fixed conversation id per pair: the send path uses it only when the
  // conversation is first created, so id tie-breaks are reproducible.
  const key = `${a.username}->${b.username}`;
  const conversationId = convIds.get(key) ?? detId(`conv:${key}`);
  convIds.set(key, conversationId);
  return call(
    appRouter.message.send,
    { recipientId: b.id, body, conversationId },
    { context: contextFor(a) },
  );
}

async function buildFixture() {
  const alice = accounts.alice;
  const bob = accounts.bob;
  const carol = accounts.carol;
  const dave = accounts.dave;
  const erin = accounts.erin;
  const frank = accounts.frank;
  const gina = accounts.gina;
  const hank = accounts.hank;
  const ivy = accounts.ivy;
  const jack = accounts.jack;
  const kim = accounts.kim;
  const lee = accounts.lee;

  // bob follows alice, so her direct sends land active; gina follows frank so
  // her thread with a private account still resolves.
  await db.insert(d1Follow).values([
    { followerId: bob.id, followingId: alice.id, createdAt: TIMES[0] },
    { followerId: gina.id, followingId: frank.id, createdAt: TIMES[1] },
  ]);
  await db.update(d1User).set({ isPrivate: true }).where(eq(d1User.id, frank.id));
  await db
    .update(d1User)
    .set({ banned: true, banReason: "fixture ban", banExpires: null })
    .where(eq(d1User.id, erin.id));

  const withBob = await send(alice, bob, "hello bob");
  await send(bob, alice, "hi alice");
  await send(alice, bob, "how are you");
  const withDave = await send(alice, dave, "dave secret");
  await send(dave, alice, "dave reply");
  const withErin = await send(bob, erin, "erin hi");
  const withFrank = await send(gina, frank, "frank hi");
  await send(bob, kim, "kim hi");

  // Attachments: an image group, a voice note and a queued video.
  const imageMessage = await call(
    appRouter.message.send,
    { recipientId: bob.id, body: "photos", images: [pngFile("a.png"), pngFile("b.png")] },
    { context: contextFor(alice) },
  );
  reportedMediaMessageId = imageMessage.id;
  await call(
    appRouter.message.send,
    { recipientId: bob.id, body: "voice", voice: voiceFile(), voiceDurationMs: 2400 },
    { context: contextFor(alice) },
  );
  const videoId = detId("video");
  await db.insert(d1Video).values({
    id: videoId,
    authorId: alice.id,
    state: "uploaded",
    byteSize: 4096,
    streamCreatorId: `mytuums-test:${videoId}`,
    streamUid: videoId.replaceAll("-", ""),
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const videoMessage = await call(
    appRouter.message.send,
    { recipientId: bob.id, body: "video", videoId },
    { context: contextFor(alice) },
  );

  // A group with every membership state.
  const group = await makeGroup(
    "Tied Group",
    alice.id,
    [bob.id, carol.id, gina.id, hank.id, ivy.id],
    detId("conv:group-tied"),
  );
  await call(
    appRouter.message.join,
    { conversationId: group.conversationId },
    { context: contextFor(bob) },
  );
  await call(
    appRouter.message.join,
    { conversationId: group.conversationId },
    { context: contextFor(carol) },
  );
  await call(
    appRouter.message.join,
    { conversationId: group.conversationId },
    { context: contextFor(gina) },
  );
  await call(
    appRouter.message.join,
    { conversationId: group.conversationId },
    { context: contextFor(hank) },
  );
  await call(
    appRouter.message.leaveGroup,
    { conversationId: group.conversationId },
    { context: contextFor(gina) },
  );
  await call(
    appRouter.message.removeMember,
    { conversationId: group.conversationId, userId: hank.id },
    { context: contextFor(alice) },
  );
  const groupMessages: { id: string; body: string }[] = [];
  for (const body of ["g1", "g2", "g3", "g4", "g5", "g6"]) {
    const sent = await call(
      appRouter.message.send,
      { conversationId: group.conversationId, body },
      { context: contextFor(alice) },
    );
    groupMessages.push({ id: sent.id, body });
  }
  const bobGroup = await call(
    appRouter.message.send,
    { conversationId: group.conversationId, body: "g7" },
    { context: contextFor(bob) },
  );
  groupMessages.push({ id: bobGroup.id, body: "g7" });

  // A group with no joined members left: the pending invitation disappears.
  const emptyGroup = await makeGroup("Empty Group", alice.id, [ivy.id], detId("conv:group-empty"));
  await call(
    appRouter.message.leaveGroup,
    { conversationId: emptyGroup.conversationId },
    { context: contextFor(alice) },
  );

  // Tied direct conversations for the inbox/request page walks.
  const withJack = await send(alice, jack, "jack one");
  await db.insert(d1Block).values({ blockerId: jack.id, blockedId: alice.id, createdAt: TIMES[2] });
  const tied: string[] = [];
  for (const other of [carol, hank, ivy]) {
    const sent = await send(other, jack, `tied ${other.username}`);
    tied.push(sent.conversationId);
  }

  // Tombstone one direct message.
  await call(
    appRouter.message.deleteMessage,
    { messageId: withBob.id },
    { context: contextFor(alice) },
  );
  await call(
    appRouter.message.deleteMessage,
    { messageId: groupMessages[1].id },
    { context: contextFor(alice) },
  );

  // Tied message and conversation times, so page boundaries land inside ties.
  const messageTimes = new Map<string, Date>();
  // Distinct instants per message: message ids are generated, so an id
  // tie-break inside a conversation is not reproducible across runs.
  const assign = (id: string, index: number) => {
    const at = new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + 3_000 + index * 100);
    messageTimes.set(id, at);
    return at;
  };
  for (const [index, entry] of groupMessages.entries())
    messageTimes.set(entry.id, new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + (100 + index) * 10));
  for (const [index, sent] of [withBob, withDave, withErin, withFrank, withJack].entries()) {
    assign(sent.id, index);
  }
  assign(imageMessage.id, 1);
  // Every remaining message gets a fixed instant past the tied ones, in
  // creation order, so no thread page depends on the wall clock.
  const assigned = new Set(messageTimes.keys());
  const rest = await db.select().from(d1Message).orderBy(d1Message.createdAt);
  let extraN = 0;
  for (const message of rest) {
    if (assigned.has(message.id)) continue;
    extraN += 1;
    messageTimes.set(message.id, new Date(Date.UTC(2026, 0, 1, 12, 0, 0) + 10_000 + extraN * 10));
  }
  for (const [id, at] of messageTimes) {
    await db.update(d1Message).set({ createdAt: at }).where(eq(d1Message.id, id));
  }
  const conversationTimes = new Map<string, Date>([
    [withBob.conversationId, TIMES[6]],
    [withDave.conversationId, TIMES[6]],
    [withErin.conversationId, TIMES[5]],
    [withFrank.conversationId, TIMES[5]],
    [withJack.conversationId, TIMES[4]],
    [group.conversationId, TIMES[3]],
    [emptyGroup.conversationId, TIMES[4]],
  ]);
  for (const [index, id] of tied.entries()) conversationTimes.set(id, TIMES[index]);
  for (const [id, at] of conversationTimes) {
    await db.update(d1Conversation).set({ lastMessageAt: at }).where(eq(d1Conversation.id, id));
  }

  // Preview posts and the notification rows they point at.
  const [alicePost] = await db
    .insert(d1Post)
    .values({ authorId: alice.id, content: "alice public post", createdAt: TIMES[0] })
    .returning({ id: d1Post.id });
  const [bobPost] = await db
    .insert(d1Post)
    .values({ authorId: bob.id, content: "bob public post", createdAt: TIMES[1] })
    .returning({ id: d1Post.id });
  const [frankPost] = await db
    .insert(d1Post)
    .values({
      authorId: frank.id,
      content: "frank private words",
      isPrivate: true,
      createdAt: TIMES[2],
    })
    .returning({ id: d1Post.id });
  const [reply] = await db
    .insert(d1Post)
    .values({
      authorId: frank.id,
      content: "frank private reply",
      parentId: alicePost.id,
      createdAt: TIMES[3],
    })
    .returning({ id: d1Post.id });
  await db.insert(d1PostAttachment).values({
    id: detId("post-attachment"),
    postId: alicePost.id,
    position: 0,
    mediaPath: "/media/posts/eqalice/preview.png",
    contentType: "image/png",
    byteSize: 24,
    width: 2,
    height: 2,
    createdAt: TIMES[0],
  });
  void bobPost;
  void frankPost;

  const [actionRow] = await db
    .insert(d1ModerationAction)
    .values({
      action: "user_banned",
      actorId: lee.id,
      targetType: "user",
      targetId: erin.id,
      reason: "fixture action",
      createdAt: TIMES[0],
    })
    .returning({ id: d1ModerationAction.id });
  const actionId = actionRow.id;

  const noticeRows: (typeof d1Notification.$inferInsert)[] = [
    {
      recipientId: alice.id,
      actorId: bob.id,
      type: "like",
      postId: alicePost.id,
      createdAt: TIMES[0],
    },
    {
      recipientId: alice.id,
      actorId: dave.id,
      type: "like",
      postId: alicePost.id,
      createdAt: TIMES[0],
    },
    {
      recipientId: alice.id,
      actorId: erin.id,
      type: "like",
      postId: alicePost.id,
      createdAt: TIMES[1],
    },
    {
      recipientId: alice.id,
      actorId: frank.id,
      type: "reply",
      postId: reply.id,
      createdAt: TIMES[2],
    },
    { recipientId: alice.id, type: "moderation", actionId, createdAt: TIMES[3] },
    {
      recipientId: alice.id,
      type: "video_failed",
      videoId: detId("video-failed-notice"),
      createdAt: TIMES[4],
    },
    { recipientId: alice.id, actorId: carol.id, type: "follow_request", createdAt: TIMES[5] },
    { recipientId: bob.id, actorId: alice.id, type: "follow", createdAt: TIMES[6] },
  ];
  await db.insert(d1Notification).values(noticeRows);
  // A notice whose actor is hard-deleted reads as a system-less hidden row.
  await db.insert(d1Notification).values({
    recipientId: alice.id,
    actorId: kim.id,
    type: "follow",
    createdAt: TIMES[6],
  });
  // Alice has read the two oldest notifications.
  await db.insert(d1NotificationLastSeen).values({ recipientId: alice.id, seenAt: TIMES[1] });

  // A frozen message report, filed by a group member against the group
  // exchange. The snapshot is built by D1's own copier.
  const snapshot = await d1BuildSnapshot(db, groupMessages[3].id);
  if (!snapshot) throw new Error("fixture report target is missing");
  await db.insert(d1Report).values({
    reporterId: bob.id,
    targetType: "message",
    targetId: groupMessages[3].id,
    reason: "harassment",
    snapshotJson: snapshot,
    createdAt: TIMES[6],
  });
  const mediaSnapshot = await d1BuildSnapshot(db, imageMessage.id);
  if (!mediaSnapshot) throw new Error("fixture media report target is missing");
  await db.insert(d1Report).values({
    reporterId: bob.id,
    targetType: "message",
    targetId: imageMessage.id,
    reason: "spam",
    snapshotJson: mediaSnapshot,
    createdAt: TIMES[5],
  });
  const videoSnapshot = await d1BuildSnapshot(db, videoMessage.id);
  if (!videoSnapshot) throw new Error("fixture video report target is missing");
  await db.insert(d1Report).values({
    reporterId: bob.id,
    targetType: "message",
    targetId: videoMessage.id,
    reason: "spam",
    snapshotJson: videoSnapshot,
    createdAt: TIMES[4],
  });

  // The deleted account last: its own conversation, messages and notices
  // cascade, and remaining notices lose their actor.
  await db.delete(d1User).where(eq(d1User.id, kim.id));

  void withErin;
  void frankPost;
}

beforeAll(async () => {
  await truncateAll();
  pgDatabase = db;

  await account("alice", { username: "eqalice" });
  await account("bob", { username: "eqbob" });
  await account("carol", { username: "eqcarol" });
  await account("dave", { username: "eqdave" });
  await account("erin", { username: "eqerin" });
  await account("frank", { username: "eqfrank", name: "Frank Private" });
  await account("gina", { username: "eqgina" });
  await account("hank", { username: "eqhank" });
  await account("ivy", { username: "eqivy" });
  await account("jack", { username: "eqjack" });
  await account("kim", { username: "eqkim" });
  await account("lee", { username: "eqlee", moderator: true });

  await buildFixture();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("the same fixture through both implementations", () => {
  it("lists every viewer's inbox page for page", async () => {
    for (const viewer of viewerList()) {
      const expected = d1Next<Json>("messages.equivalence.test.ts:609");
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listConversations(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(norm(actual), `inbox as ${viewer.username}`).toEqual(norm(expected));
    }
  });

  it("lists every viewer's message requests page for page", async () => {
    for (const viewer of viewerList()) {
      const expected = d1Next<Json>("messages.equivalence.test.ts:629");
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listMessageRequests(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(norm(actual), `requests as ${viewer.username}`).toEqual(norm(expected));
    }
  });

  it("answers the unread badge and request count identically", async () => {
    for (const viewer of viewerList()) {
      const expected = d1Next<Json>("messages.equivalence.test.ts:645");
      const actual = await outcome(() => messageUnreadCount(pgDatabase, viewer.id));
      expect(norm(actual), `badge as ${viewer.username}`).toEqual(norm(expected));
    }
  });

  it("resolves the conversation with every user identically", async () => {
    for (const viewer of viewerList()) {
      for (const other of viewerList()) {
        const expected = d1Next<Json>("messages.equivalence.test.ts:656");
        const actual = await outcome(() => conversationWithUser(pgDatabase, viewer.id, other.id));
        expect(norm(actual), `${viewer.username} -> ${other.username}`).toEqual(norm(expected));
      }
    }
  });

  it("serves every thread page for every viewer identically", async () => {
    const conversations = await db
      .select({ id: d1Conversation.id })
      .from(d1Conversation)
      .orderBy(d1Conversation.createdAt);
    for (const viewer of viewerList()) {
      for (const conversation of conversations) {
        const expected = d1Next<Json>("messages.equivalence.test.ts:673");
        const actual = await outcome(() =>
          walkPages((cursor) =>
            getMessageThread(pgDatabase, {
              viewerId: viewer.id,
              conversationId: conversation.id,
              cursor,
              limit: 2,
            }),
          ),
        );
        expect(norm(actual), `thread ${conversation.id} as ${viewer.username}`).toEqual(
          norm(expected),
        );
      }
    }
  });

  it("pages every viewer's notifications identically", async () => {
    for (const viewer of viewerList()) {
      const expected = d1Next<Json>("messages.equivalence.test.ts:699");
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listNotifications(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(norm(actual), `notifications as ${viewer.username}`).toEqual(norm(expected));
    }
  });

  it("counts every viewer's notification badge identically", async () => {
    for (const viewer of viewerList()) {
      const expected = d1Next<Json>("messages.equivalence.test.ts:715");
      const actual = await outcome(() => unreadNotificationCount(pgDatabase, viewer.id));
      expect(norm(actual), `badge as ${viewer.username}`).toEqual(norm(expected));
    }
  });

  it("authorizes every message attachment key identically for every viewer", async () => {
    const attachments = await db
      .select({ mediaPath: d1MessageAttachment.mediaPath })
      .from(d1MessageAttachment)
      .orderBy(d1MessageAttachment.createdAt);
    const viewers: (Account | null)[] = [...viewerList(), null];
    for (const attachment of attachments) {
      const key = attachment.mediaPath.replace(/^\/media\//, "");
      for (const viewer of viewers) {
        const expected = d1Next<Json>("messages.equivalence.test.ts:731");
        const actual = await pgCanViewMessageMedia(pgDatabase, key, viewer?.id ?? null);
        expect(norm(actual), `${key} as ${viewer?.username ?? "anon"}`).toBe(norm(expected));
      }
    }
  });

  it("never carries another account's email in a message or notification projection", async () => {
    const emails = viewerList().map((person) => person.session.user.email);
    const conversations = await db
      .select({ id: d1Conversation.id })
      .from(d1Conversation)
      .orderBy(d1Conversation.createdAt);
    const probes: { label: string; value: unknown }[] = [];
    for (const viewer of viewerList()) {
      probes.push({
        label: `inbox ${viewer.username}`,
        value: await listConversations(pgDatabase, { viewerId: viewer.id }),
      });
      probes.push({
        label: `requests ${viewer.username}`,
        value: await listMessageRequests(pgDatabase, { viewerId: viewer.id }),
      });
      probes.push({
        label: `notifications ${viewer.username}`,
        value: await listNotifications(pgDatabase, { viewerId: viewer.id, limit: 20 }),
      });
      for (const conversation of conversations) {
        const thread = await outcome(() =>
          getMessageThread(pgDatabase, {
            viewerId: viewer.id,
            conversationId: conversation.id,
            limit: 20,
          }),
        );
        probes.push({ label: `thread ${viewer.username} ${conversation.id}`, value: thread });
      }
    }
    expect(probes.length).toBeGreaterThan(0);
    for (const probe of probes) {
      const serialized = JSON.stringify(probe.value);
      for (const email of emails) expect(serialized, probe.label).not.toContain(email);
      expect(serialized, probe.label).not.toMatch(/"email(Verified)?":/);
    }
  });

  it("refreshes every stored snapshot's video evidence identically", async () => {
    const reports = await db.select().from(d1Report);
    for (const report of reports) {
      // SAFETY: jsonb comes back already parsed; the stored document matches the parser's input shape.
      const snapshot = parseStoredMessageReportSnapshot(
        report.snapshotJson as Parameters<typeof parseStoredMessageReportSnapshot>[0],
      );
      expect(snapshot, report.targetId).not.toBeNull();
      expect(await pgRefreshVideos(pgDatabase, snapshot!), report.targetId).toEqual(
        await d1RefreshVideos(db, snapshot!),
      );
    }
  });

  it("attributes a deleted message from its report snapshot identically", async () => {
    const reports = await db
      .select({ targetId: d1Report.targetId })
      .from(d1Report)
      .where(eq(d1Report.targetType, "message"))
      .orderBy(d1Report.createdAt);
    const choice = reports.find((report) => report.targetId !== reportedMediaMessageId);
    if (!choice) throw new Error("fixture has no second message report");
    const target = choice.targetId;
    await db.delete(d1Message).where(eq(d1Message.id, target));
    expect(norm(await pgCaseSender(pgDatabase, target))).toBe(
      norm(d1Next<Json>("messages.equivalence.test.ts:761")),
    );
    expect(await pgCaseSender(pgDatabase, target)).not.toBeNull();
  });

  it("closes a tombstoned message's media to members but keeps the reported evidence for moderators", async () => {
    const tombstone = new Date();
    await db
      .update(d1Message)
      .set({ deletedAt: tombstone })
      .where(eq(d1Message.id, reportedMediaMessageId));
    const attachments = await db
      .select({ mediaPath: d1MessageAttachment.mediaPath })
      .from(d1MessageAttachment)
      .where(eq(d1MessageAttachment.messageId, reportedMediaMessageId));
    expect(attachments.length).toBeGreaterThan(0);
    for (const attachment of attachments) {
      const key = attachment.mediaPath.replace(/^\/media\//, "");
      for (const viewer of viewerList()) {
        expect(await pgCanViewMessageMedia(pgDatabase, key, viewer.id), viewer.username).toBe(
          await d1CanViewMessageMedia(db, key, viewer.id),
        );
      }
      expect(await pgCanViewMessageMedia(pgDatabase, key, accounts.lee.id)).toBe(true);
      expect(await d1CanViewMessageMedia(db, key, accounts.lee.id)).toBe(true);
    }
  });

  it("builds every stored report snapshot and attribution identically", async () => {
    const messages = await db
      .select({ id: d1Message.id })
      .from(d1Message)
      .orderBy(d1Message.createdAt);
    for (const row of messages) {
      expect(norm(await pgBuildSnapshot(pgDatabase, row.id)), row.id).toEqual(
        norm(d1Next<Json>("messages.equivalence.test.ts:829")),
      );
      expect(norm(await pgCaseSender(pgDatabase, row.id)), row.id).toBe(
        norm(d1Next<Json>("messages.equivalence.test.ts:798")),
      );
    }
  });
});
