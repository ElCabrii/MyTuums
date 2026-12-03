import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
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
import { canViewMessageMedia as d1CanViewMessageMedia } from "../message-media.js";
import {
  buildMessageReportSnapshot as d1BuildSnapshot,
  messageCaseSender as d1CaseSender,
  parseMessageReportSnapshot,
  refreshMessageReportVideos as d1RefreshVideos,
} from "../message-report.js";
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

/**
 * One rich fixture through D1 and Postgres: every read of the message and
 * notification surface, every page, every viewer — member, left member,
 * removed member, invited, blocked in both directions, banned, private,
 * deleted actor, stranger and moderator — with tied timestamps at page
 * boundaries. A difference is a bug in the port.
 */

let pgDb: PgTestDatabase;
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
      ? { username: overrides.username }
      : { username: overrides.username, name: overrides.name },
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

/** Copy one D1 user row to Postgres, column for column. */
async function copyUsers(ids: string[]) {
  const rows = await db.select().from(d1User).where(inArray(d1User.id, ids));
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

/** Mirror every messaging, notification, report and preview row D1 holds. */
async function copyFixture() {
  await copyUsers(Object.values(accounts).map((person) => person.id));

  const follows = await db.select().from(d1Follow);
  if (follows.length > 0) await pgDatabase.insert(pg.follow).values(follows);
  const blocks = await db.select().from(d1Block);
  if (blocks.length > 0) await pgDatabase.insert(pg.userBlock).values(blocks);

  const posts = await db.select().from(d1Post);
  if (posts.length > 0) await pgDatabase.insert(pg.post).values(posts);
  const postAttachments = await db.select().from(d1PostAttachment);
  if (postAttachments.length > 0) {
    await pgDatabase.insert(pg.postAttachment).values(postAttachments);
  }

  const videos = await db.select().from(d1Video);
  for (const row of videos) {
    await pgDatabase.insert(pg.video).values({
      id: row.id,
      authorId: row.authorId,
      postId: row.postId,
      state: row.state,
      byteSize: row.byteSize,
      streamCreatorId: row.streamCreatorId,
      streamUid: row.streamUid,
      uploadUrl: row.uploadUrl,
      playbackWidth: row.playback?.width ?? null,
      playbackHeight: row.playback?.height ?? null,
      playbackDurationSeconds: row.playback?.duration ?? null,
      playbackCaptionLanguage: row.playback?.captionLanguage ?? null,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    });
  }

  const conversations = await db.select().from(d1Conversation);
  if (conversations.length > 0) await pgDatabase.insert(pg.conversation).values(conversations);
  const participants = await db.select().from(d1Participant);
  if (participants.length > 0) {
    await pgDatabase.insert(pg.conversationParticipant).values(participants);
  }
  const messages = await db.select().from(d1Message);
  if (messages.length > 0) await pgDatabase.insert(pg.message).values(messages);
  const attachments = await db.select().from(d1MessageAttachment);
  if (attachments.length > 0) {
    await pgDatabase.insert(pg.messageAttachment).values(attachments);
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
      // SAFETY: the D1 details column is the same action-specific JSON object
      // this table's ModerationActionDetails describes.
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

  const notices = await db.select().from(d1Notification);
  if (notices.length > 0) await pgDatabase.insert(pg.notification).values(notices);
  const seen = await db.select().from(d1NotificationLastSeen);
  if (seen.length > 0) await pgDatabase.insert(pg.notificationLastSeen).values(seen);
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

function send(a: Account, b: Account, body: string) {
  return call(appRouter.message.send, { recipientId: b.id, body }, { context: contextFor(a) });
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
  const videoId = randomUUID();
  await db.insert(d1Video).values({
    id: videoId,
    authorId: alice.id,
    state: "uploaded",
    byteSize: 4096,
    streamCreatorId: `mytuums-test:${videoId}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const videoMessage = await call(
    appRouter.message.send,
    { recipientId: bob.id, body: "video", videoId },
    { context: contextFor(alice) },
  );

  // A group with every membership state.
  const group = await call(
    appRouter.message.createGroup,
    { name: "Tied Group", recipientIds: [bob.id, carol.id, gina.id, hank.id, ivy.id] },
    { context: contextFor(alice) },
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
  const emptyGroup = await call(
    appRouter.message.createGroup,
    { name: "Empty Group", recipientIds: [ivy.id] },
    { context: contextFor(alice) },
  );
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
  const assign = (id: string, index: number) => {
    const at = TIMES[index % TIMES.length];
    messageTimes.set(id, at);
    return at;
  };
  for (const [index, entry] of groupMessages.entries()) assign(entry.id, index);
  for (const sent of [withBob, withDave, withErin, withFrank, withJack]) {
    assign(sent.id, 0);
  }
  assign(imageMessage.id, 1);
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
    id: randomUUID(),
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

  const actionId = randomUUID();
  await db.insert(d1ModerationAction).values({
    id: actionId,
    action: "user_banned",
    actorId: lee.id,
    targetType: "user",
    targetUserId: erin.id,
    reason: "fixture action",
    createdAt: TIMES[0],
  });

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
    { recipientId: alice.id, type: "video_failed", videoId: randomUUID(), createdAt: TIMES[4] },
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
    snapshotContent: JSON.stringify(snapshot),
    createdAt: TIMES[6],
  });
  const mediaSnapshot = await d1BuildSnapshot(db, imageMessage.id);
  if (!mediaSnapshot) throw new Error("fixture media report target is missing");
  await db.insert(d1Report).values({
    reporterId: bob.id,
    targetType: "message",
    targetId: imageMessage.id,
    reason: "spam",
    snapshotContent: JSON.stringify(mediaSnapshot),
    createdAt: TIMES[5],
  });
  const videoSnapshot = await d1BuildSnapshot(db, videoMessage.id);
  if (!videoSnapshot) throw new Error("fixture video report target is missing");
  await db.insert(d1Report).values({
    reporterId: bob.id,
    targetType: "message",
    targetId: videoMessage.id,
    reason: "spam",
    snapshotContent: JSON.stringify(videoSnapshot),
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
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);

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
  await copyFixture();
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

describe("the same fixture through both implementations", () => {
  it("lists every viewer's inbox page for page", async () => {
    for (const viewer of viewerList()) {
      const expected = await outcome(() =>
        walkPages((cursor) =>
          call(
            appRouter.message.conversations,
            { cursor, limit: 2 },
            { context: contextFor(viewer) },
          ),
        ),
      );
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listConversations(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(actual, `inbox as ${viewer.username}`).toEqual(expected);
    }
  });

  it("lists every viewer's message requests page for page", async () => {
    for (const viewer of viewerList()) {
      const expected = await outcome(() =>
        walkPages((cursor) =>
          call(appRouter.message.requests, { cursor, limit: 2 }, { context: contextFor(viewer) }),
        ),
      );
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listMessageRequests(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(actual, `requests as ${viewer.username}`).toEqual(expected);
    }
  });

  it("answers the unread badge and request count identically", async () => {
    for (const viewer of viewerList()) {
      const expected = await outcome(() =>
        call(appRouter.message.unreadCount, {}, { context: contextFor(viewer) }),
      );
      const actual = await outcome(() => messageUnreadCount(pgDatabase, viewer.id));
      expect(actual, `badge as ${viewer.username}`).toEqual(expected);
    }
  });

  it("resolves the conversation with every user identically", async () => {
    for (const viewer of viewerList()) {
      for (const other of viewerList()) {
        const expected = await outcome(() =>
          call(
            appRouter.message.conversationWith,
            { userId: other.id },
            { context: contextFor(viewer) },
          ),
        );
        const actual = await outcome(() => conversationWithUser(pgDatabase, viewer.id, other.id));
        expect(actual, `${viewer.username} -> ${other.username}`).toEqual(expected);
      }
    }
  });

  it("serves every thread page for every viewer identically", async () => {
    const conversations = await db.select({ id: d1Conversation.id }).from(d1Conversation);
    for (const viewer of viewerList()) {
      for (const conversation of conversations) {
        const expected = await outcome(() =>
          walkPages((cursor) =>
            call(
              appRouter.message.thread,
              { conversationId: conversation.id, cursor, limit: 2 },
              { context: contextFor(viewer) },
            ),
          ),
        );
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
        expect(actual, `thread ${conversation.id} as ${viewer.username}`).toEqual(expected);
      }
    }
  });

  it("pages every viewer's notifications identically", async () => {
    for (const viewer of viewerList()) {
      const expected = await outcome(() =>
        walkPages((cursor) =>
          call(appRouter.notification.list, { cursor, limit: 2 }, { context: contextFor(viewer) }),
        ),
      );
      const actual = await outcome(() =>
        walkPages((cursor) =>
          listNotifications(pgDatabase, { viewerId: viewer.id, cursor, limit: 2 }),
        ),
      );
      expect(actual, `notifications as ${viewer.username}`).toEqual(expected);
    }
  });

  it("counts every viewer's notification badge identically", async () => {
    for (const viewer of viewerList()) {
      const expected = await outcome(() =>
        call(appRouter.notification.unreadCount, {}, { context: contextFor(viewer) }),
      );
      const actual = await outcome(() => unreadNotificationCount(pgDatabase, viewer.id));
      expect(actual, `badge as ${viewer.username}`).toEqual(expected);
    }
  });

  it("authorizes every message attachment key identically for every viewer", async () => {
    const attachments = await db
      .select({ mediaPath: d1MessageAttachment.mediaPath })
      .from(d1MessageAttachment);
    const viewers: (Account | null)[] = [...viewerList(), null];
    for (const attachment of attachments) {
      const key = attachment.mediaPath.replace(/^\/media\//, "");
      for (const viewer of viewers) {
        const expected = await d1CanViewMessageMedia(db, key, viewer?.id ?? null);
        const actual = await pgCanViewMessageMedia(pgDatabase, key, viewer?.id ?? null);
        expect(actual, `${key} as ${viewer?.username ?? "anon"}`).toBe(expected);
      }
    }
  });

  it("never carries another account's email in a message or notification projection", async () => {
    const emails = viewerList().map((person) => person.session.user.email);
    const conversations = await db.select({ id: d1Conversation.id }).from(d1Conversation);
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
      const snapshot = parseMessageReportSnapshot(report.snapshotContent);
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
      .where(eq(d1Report.targetType, "message"));
    const choice = reports.find((report) => report.targetId !== reportedMediaMessageId);
    if (!choice) throw new Error("fixture has no second message report");
    const target = choice.targetId;
    await db.delete(d1Message).where(eq(d1Message.id, target));
    await pgDatabase.delete(pg.message).where(eq(pg.message.id, target));
    expect(await pgCaseSender(pgDatabase, target)).toBe(await d1CaseSender(db, target));
    expect(await pgCaseSender(pgDatabase, target)).not.toBeNull();
  });

  it("closes a tombstoned message's media to members but keeps the reported evidence for moderators", async () => {
    const tombstone = new Date();
    await db
      .update(d1Message)
      .set({ deletedAt: tombstone })
      .where(eq(d1Message.id, reportedMediaMessageId));
    await pgDatabase
      .update(pg.message)
      .set({ deletedAt: tombstone })
      .where(eq(pg.message.id, reportedMediaMessageId));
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
    const messages = await db.select({ id: d1Message.id }).from(d1Message);
    for (const row of messages) {
      expect(await pgBuildSnapshot(pgDatabase, row.id), row.id).toEqual(
        await d1BuildSnapshot(db, row.id),
      );
      expect(await pgCaseSender(pgDatabase, row.id), row.id).toBe(await d1CaseSender(db, row.id));
    }
  });
});
