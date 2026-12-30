import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PgPoolClient } from "@my-tuums/db";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  appeal,
  conversation,
  conversationParticipant,
  linkCard,
  mediaIntent,
  message,
  messageAttachment,
  moderationAction,
  post,
  postAttachment,
  postEdit,
  postLike,
  postMatchCard,
  pushSubscription,
  report,
  session,
  user,
  userGamingAccount,
  video,
} from "@my-tuums/db/schema";
import { purgeDeletedAccounts } from "./account-deletion.js";
import {
  deleteAbandonedGroups,
  deleteExpiredSessions,
  deleteStaleLinkCards,
  eraseDeletedContent,
  pruneExpiredPostMatchCards,
} from "./content-retention.js";
import { mediaPathFor } from "./image.js";
import { linkCardImageObjectKey } from "./link-card.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { inviteToGroup, joinGroup } from "./message-groups.js";
import { canViewMessageMedia } from "./message-media.js";
import { reportContent } from "./moderation.js";
import { getModerationCase } from "./moderation-queue.js";
import { pruneModerationRecords } from "./moderation-retention.js";
import {
  createTestUser,
  messageReportSnapshot,
  seedPosts,
  setUserRole,
  testStorage,
  testStorageObjects,
  truncateAll,
} from "./testing/harness.js";
import { waitForBlocked } from "./testing/locks.js";
import { closeDb, db, local } from "./testing/runtime.js";

/**
 * Permanent erasure (docs/product.md, "Content people deleted"). Both sides of
 * each limit, and above all what must survive: other people's content, and
 * everything a moderation case still shows.
 */

beforeEach(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

// SAFETY: drizzle's node-postgres handle keeps its pool on `$client`; the
// schema-derived type omits it (as in `runClientSql`).
const pool = (
  db as typeof db & { $client: Pick<PgPoolClient, "query"> & { connect(): Promise<PgPoolClient> } }
).$client;

type Query = (config: { text: string }, params?: never[]) => Promise<object>;

/** Runs `hook` just before the next transaction sends the statement `match` names. */
function justBefore(match: RegExp, hook: () => Promise<void>) {
  const connect = pool.connect.bind(pool);
  const spy = vi.spyOn(pool, "connect").mockImplementationOnce(async () => {
    const client = await connect();
    const original: typeof client.query = client.query.bind(client);
    // SAFETY: of pg's `query` overloads, drizzle only calls this one.
    const query = original as Query;
    const hooked: Query = async (config, params) => {
      if (match.test(config.text)) {
        client.query = original;
        await hook();
      }
      return query(config, params);
    };
    // SAFETY: as above; the original goes back once the statement was seen.
    client.query = hooked as typeof original;
    return client;
  });
  return () => spy.mockRestore();
}

const contentOf = async (id: string) =>
  (await db.select({ content: post.content }).from(post).where(eq(post.id, id)))[0]?.content;
const bodyOf = async (id: string) =>
  (await db.select({ body: message.body }).from(message).where(eq(message.id, id)))[0]?.body;
const editsOf = (id: string) => db.select().from(postEdit).where(eq(postEdit.postId, id));
const filesOf = (messageId: string) =>
  db.select().from(messageAttachment).where(eq(messageAttachment.messageId, messageId));
const cleanups = async () =>
  (await db.select({ paths: mediaIntent.paths }).from(mediaIntent)).flatMap((row) => row.paths);

/** An edited post, deleted by its author `deletedDaysAgo` days ago (null: still live). */
async function editedPost(authorId: string, deletedDaysAgo: number | null) {
  const [row] = await seedPosts(authorId, 1);
  await db.insert(postEdit).values({ postId: row.id, content: "first version" });
  await db
    .update(post)
    .set({ editedAt: ago(40), deletedAt: deletedDaysAgo === null ? null : ago(deletedDaysAgo) })
    .where(eq(post.id, row.id));
  return row.id;
}

async function chat(
  kind: "direct" | "group",
  members: {
    id: string;
    membership?: "joined" | "left" | "invited" | "declined";
    daysAgo?: number;
  }[],
  lastMessageDaysAgo = 60,
) {
  const id = randomUUID();
  const [a, b] = members.map((member) => member.id).sort();
  await db.insert(conversation).values({
    id,
    kind,
    ...(kind === "direct" ? { userAId: a, userBId: b } : { name: "Raid" }),
    createdAt: ago(90),
    lastMessageAt: ago(lastMessageDaysAgo),
  });
  await db.insert(conversationParticipant).values(
    members.map(({ id: userId, membership = "joined", daysAgo }) => ({
      conversationId: id,
      userId,
      membership,
      status: membership === "joined" ? ("active" as const) : ("hidden" as const),
      departedAt: membership === "left" || membership === "declined" ? ago(daysAgo ?? 31) : null,
      invitedAt: membership === "invited" ? ago(daysAgo ?? 60) : null,
    })),
  );
  return id;
}

/** A message with a photo, `minute` minutes into its conversation. */
async function photo(
  conversationId: string,
  senderId: string,
  minute: number,
  deletedDaysAgo: number | null,
) {
  const id = randomUUID();
  const key = `messages/${id}/${randomUUID()}.png`;
  await db.insert(message).values({
    id,
    conversationId,
    senderId,
    body: `words ${minute}`,
    createdAt: new Date(ago(60).getTime() + minute * 60_000),
    deletedAt: deletedDaysAgo === null ? null : ago(deletedDaysAgo),
  });
  await db.insert(messageAttachment).values({
    messageId: id,
    kind: "image",
    mediaPath: `/media/${key}`,
    contentType: "image/png",
    byteSize: 24,
  });
  return { id, key, path: `/media/${key}` };
}

const resolveReports = (daysAgo: number) =>
  db.update(report).set({ resolvedAt: ago(daysAgo), resolvedOutcome: "dismissed" });

describe("posts their author deleted", () => {
  it("erases text and edit history after 30 days, and nothing around them", async () => {
    const [author, other] = [await createTestUser(), await createTestUser()];
    const due = await editedPost(author.id, 31);
    const early = await editedPost(author.id, 29);
    const live = await editedPost(author.id, null);
    const removed = await editedPost(author.id, null);
    await db
      .update(post)
      .set({ removedAt: ago(100), removedReason: "spam" })
      .where(eq(post.id, removed));
    const [reply] = await seedPosts(other.id, 1, { parentId: due });
    const [quote] = await seedPosts(other.id, 1);
    await db.update(post).set({ quotedPostId: due }).where(eq(post.id, quote.id));
    await db.insert(postLike).values({ postId: due, userId: other.id });
    const [before] = await db.select().from(post).where(eq(post.id, due));

    expect(await eraseDeletedContent(db)).toEqual({ erased: 2, hasMore: false });

    // The tombstone is the same row, only without its words.
    expect(await db.select().from(post).where(eq(post.id, due))).toEqual([
      { ...before, content: "", editedAt: null },
    ]);
    expect(await editsOf(due)).toEqual([]);
    for (const kept of [early, live, removed]) {
      expect(await contentOf(kept)).toContain("seed post");
      expect(await editsOf(kept)).toHaveLength(1);
    }
    expect(await contentOf(reply.id)).toContain("seed post");
    expect(await contentOf(quote.id)).toContain("seed post");
    expect(await db.select().from(postLike)).toHaveLength(1);
    expect(await eraseDeletedContent(db)).toEqual({ erased: 0, hasMore: false });
  });

  it("keeps what an open case shows: its post, the post that one quotes, an appealed post", async () => {
    const [author, other, mod] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    await setUserRole(mod.id, "moderator");
    const reported = await editedPost(author.id, 31);
    const quoted = await editedPost(author.id, 31);
    const appealed = await editedPost(author.id, 31);
    const [quoting] = await seedPosts(other.id, 1);
    await db.update(post).set({ quotedPostId: quoted }).where(eq(post.id, quoting.id));
    for (const targetId of [reported, quoting.id]) {
      await reportContent(db, { reporterId: mod.id, targetType: "post", targetId, reason: "spam" });
    }
    await db.insert(moderationAction).values({
      id: "removal",
      action: "post_removed",
      targetType: "post",
      targetId: appealed,
    });
    await db.insert(appeal).values({
      actionId: "removal",
      appellantId: author.id,
      tokenNonce: "n",
      reason: "please",
    });

    expect(await eraseDeletedContent(db)).toEqual({ erased: 0, hasMore: false });
    const shown = await getModerationCase(db, { targetType: "post", targetId: quoting.id }, mod.id);
    expect(shown.target).toMatchObject({
      quoted: { id: quoted, editHistory: [{ content: "first version" }] },
    });

    await resolveReports(0);
    await db.update(appeal).set({ status: "upheld", reviewedAt: ago(0) });
    expect(await eraseDeletedContent(db)).toEqual({ erased: 6, hasMore: false });
    for (const id of [reported, quoted, appealed]) expect(await contentOf(id)).toBe("");
    // The report's own copy follows the moderation retention instead.
    const [kept] = await db
      .select({ text: report.snapshotText })
      .from(report)
      .where(eq(report.targetId, reported));
    expect(kept.text).toContain("seed post");
  });

  it("releases the media a removed post kept when its author deleted it", async () => {
    const author = await createTestUser();
    const [pictured, filmed] = [await editedPost(author.id, 31), await editedPost(author.id, 31)];
    await db.update(post).set({ removedAt: ago(50) });
    const videoId = randomUUID();
    await db.insert(video).values({
      id: videoId,
      authorId: author.id,
      postId: filmed,
      state: "failed",
      byteSize: 1,
      streamCreatorId: `test:${videoId}`,
      expiresAt: ago(0),
    });
    const file = { position: 0, byteSize: 1, width: 1, height: 1 };
    await db.insert(postAttachment).values([
      { ...file, postId: pictured, mediaPath: "/media/posts/a.png", contentType: "image/png" },
      {
        ...file,
        postId: filmed,
        videoId,
        mediaPath: `/media/videos/${videoId}/master.m3u8`,
        contentType: "application/vnd.apple.mpegurl",
      },
    ]);

    await eraseDeletedContent(db);

    expect(await db.select().from(postAttachment)).toEqual([]);
    expect(await cleanups()).toEqual(["/media/posts/a.png"]);
    expect((await db.select().from(video))[0]?.state).toBe("deleted");
  });
});

describe("messages their sender deleted", () => {
  it("erases text and files after 30 days, in bounded steps", async () => {
    const [a, b] = [await createTestUser(), await createTestUser()];
    const id = await chat("direct", [a, b]);
    const due = [await photo(id, a.id, 0, 31), await photo(id, b.id, 1, 31)];
    const early = await photo(id, a.id, 2, 29);
    const live = await photo(id, a.id, 3, null);

    expect(await eraseDeletedContent(db, 1)).toEqual({ erased: 2, hasMore: true });
    expect(await eraseDeletedContent(db, 1)).toEqual({ erased: 2, hasMore: true });
    expect(await eraseDeletedContent(db, 1)).toEqual({ erased: 0, hasMore: false });

    for (const gone of due) {
      expect(await bodyOf(gone.id)).toBe("");
      expect(await filesOf(gone.id)).toEqual([]);
    }
    for (const kept of [early, live]) {
      expect(await bodyOf(kept.id)).toContain("words");
      expect(await filesOf(kept.id)).toHaveLength(1);
    }
    expect((await cleanups()).sort()).toEqual(due.map((gone) => gone.path).sort());
  });

  it("keeps a reported message while its case is open, and its evidence files while the report exists", async () => {
    const [a, b, mod] = await Promise.all([createTestUser(), createTestUser(), createTestUser()]);
    await setUserRole(mod.id, "moderator");
    const id = await chat("direct", [a, b]);
    const unrelated = await photo(id, a.id, 0, 31);
    // Pushes the first message out of the ten the report copies as context.
    for (let minute = 1; minute < 10; minute += 1) await photo(id, b.id, minute, null);
    const context = await photo(id, a.id, 10, 31);
    const reported = await photo(id, a.id, 11, 31);
    await reportContent(db, {
      reporterId: b.id,
      targetType: "message",
      targetId: reported.id,
      reason: "spam",
    });

    await eraseDeletedContent(db);
    expect(await bodyOf(unrelated.id)).toBe("");
    expect(await filesOf(unrelated.id)).toEqual([]);
    // The report has its own copy of the context's words, but only points at its file.
    expect(await bodyOf(context.id)).toBe("");
    expect(await bodyOf(reported.id)).toBe("words 11");
    const evidenceOpens = () =>
      Promise.all([context, reported].map(({ key }) => canViewMessageMedia(db, key, mod.id)));
    expect(await filesOf(context.id)).toHaveLength(1);
    expect(await evidenceOpens()).toEqual([true, true]);

    await resolveReports(1);
    await eraseDeletedContent(db);
    expect(await bodyOf(reported.id)).toBe("");
    expect(await filesOf(reported.id)).toHaveLength(1);
    expect(await filesOf(context.id)).toHaveLength(1);

    // A second report must not swap the kept copy for the erased message.
    await reportContent(db, {
      reporterId: b.id,
      targetType: "message",
      targetId: reported.id,
      reason: "spam",
    });
    const copy = await messageReportSnapshot(db, reported.id);
    expect(copy?.messages.slice(-2).map((row) => row.body)).toEqual(["words 10", "words 11"]);

    await resolveReports(400);
    await pruneModerationRecords(db);
    await eraseDeletedContent(db);
    expect(await filesOf(reported.id)).toEqual([]);
    expect(await filesOf(context.id)).toEqual([]);
  });

  it("keeps an old-format copy when the erased message is reported again", async () => {
    const [a, b] = [await createTestUser(), await createTestUser()];
    const { id: targetId } = await photo(await chat("direct", [a, b]), a.id, 0, 31);
    const again = () =>
      reportContent(db, { reporterId: b.id, targetType: "message", targetId, reason: "spam" });
    await again();
    // Copies made before messages had files are version 1.
    await db
      .update(report)
      .set({ snapshotJson: sql`jsonb_set(${report.snapshotJson}, '{version}', '1')` });
    await resolveReports(1);
    await eraseDeletedContent(db);
    expect(await bodyOf(targetId)).toBe("");
    await again();
    expect((await messageReportSnapshot(db, targetId))?.messages[0]?.body).toBe("words 0");
  });

  it("waits for a report being written, so its evidence files survive", async () => {
    const [a, b] = [await createTestUser(), await createTestUser()];
    const id = await chat("direct", [a, b]);
    const context = await photo(id, a.id, 0, 31);
    const reported = await photo(id, a.id, 1, null);
    let erasure: Promise<unknown> | undefined;
    const restore = justBefore(/^insert into "report"/, async () => {
      erasure = eraseDeletedContent(db);
      await waitForBlocked(local.pool);
    });
    try {
      await reportContent(db, {
        reporterId: b.id,
        targetType: "message",
        targetId: reported.id,
        reason: "spam",
      });
      await erasure;
    } finally {
      restore();
    }
    expect(erasure).toBeDefined();
    const copy = await messageReportSnapshot(db, reported.id);
    expect(copy).toMatchObject({ messages: [{ attachments: [{ url: context.path }] }, {}] });
    expect(await filesOf(context.id)).toHaveLength(1);
  });

  it("keeps a post report's copy when the same person reports the erased post again", async () => {
    const [author, reporter] = [await createTestUser(), await createTestUser()];
    const targetId = await editedPost(author.id, 31);
    const again = () =>
      reportContent(db, { reporterId: reporter.id, targetType: "post", targetId, reason: "spam" });
    await again();
    await resolveReports(1);
    await eraseDeletedContent(db);
    expect(await contentOf(targetId)).toBe("");
    await again();
    const [kept] = await db.select({ text: report.snapshotText }).from(report);
    expect(kept.text).toContain("seed post");
  });
});

describe("groups nobody is in", () => {
  const groupIds = async () =>
    (await db.select({ id: conversation.id }).from(conversation)).map((row) => row.id).sort();

  it("deletes a group with its messages and files 30 days after the last member left", async () => {
    const [a, b, c, d] = await Promise.all([
      createTestUser(),
      createTestUser(),
      createTestUser(),
      createTestUser(),
    ]);
    const left = (daysAgo: number) => ({ membership: "left" as const, daysAgo });
    const due = await chat("group", [
      { id: a.id, ...left(45) },
      { id: b.id, ...left(31) },
      { id: c.id, membership: "invited" },
      // Declining is nobody leaving: it does not start the 30 days again.
      { id: d.id, membership: "declined", daysAgo: 1 },
    ]);
    const file = await photo(due, a.id, 0, null);
    await photo(due, b.id, 1, null);
    const early = await chat("group", [
      { id: a.id, ...left(45) },
      { id: b.id, ...left(29) },
    ]);
    const occupied = await chat("group", [{ id: a.id, ...left(45) }, { id: b.id }]);
    // Only groups: a direct chat is never judged on who is in it.
    const direct = await chat("direct", [
      { id: a.id, ...left(45) },
      { id: b.id, ...left(45) },
    ]);
    for (const id of [early, occupied, direct]) await photo(id, a.id, 0, null);

    // Nobody can get in, or bring anyone in, once it is empty.
    await expect(joinGroup(db, { conversationId: due, userId: c.id })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      inviteToGroup(db, { conversationId: due, actorId: a.id, userId: c.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    expect(await deleteAbandonedGroups(db, 1)).toEqual({ messages: 1, groups: 0, hasMore: true });
    expect(await deleteAbandonedGroups(db)).toEqual({ messages: 1, groups: 1, hasMore: false });

    expect(await groupIds()).toEqual([early, occupied, direct].sort());
    expect(await db.select().from(message)).toHaveLength(3);
    expect(await cleanups()).toContain(file.path);
    expect(await deleteAbandonedGroups(db)).toEqual({ messages: 0, groups: 0, hasMore: false });
  });

  it("counts the deletion of the last member's account, once no one else left recently", async () => {
    const [last, other] = [await createTestUser(), await createTestUser()];
    const quiet = await chat("group", [{ id: last.id }]);
    const recent = await chat("group", [
      { id: last.id },
      { id: other.id, membership: "left", daysAgo: 5 },
    ]);
    await db
      .update(user)
      .set({ deletionRequestedAt: ago(30), deletionScheduledFor: ago(0) })
      .where(eq(user.id, last.id));
    // Closed but not purged: signing in still brings the account and its groups back.
    await deleteAbandonedGroups(db);
    expect(await groupIds()).toEqual([quiet, recent].sort());

    expect(await purgeDeletedAccounts(db)).toMatchObject({ purged: 1 });
    await deleteAbandonedGroups(db);
    expect(await groupIds()).toEqual([recent]);
  });

  it("keeps a reported message and its evidence files until the report is deleted", async () => {
    const [a, b] = [await createTestUser(), await createTestUser()];
    const id = await chat("group", [{ id: a.id }, { id: b.id }]);
    const before = await photo(id, a.id, 0, null);
    const reported = await photo(id, a.id, 1, null);
    const after = await photo(id, a.id, 2, null);
    // Words only: the report alone must hold it, not its file.
    await db.delete(messageAttachment).where(eq(messageAttachment.messageId, reported.id));
    await db.delete(mediaIntent);
    await reportContent(db, {
      reporterId: b.id,
      targetType: "message",
      targetId: reported.id,
      reason: "spam",
    });
    await db
      .update(conversationParticipant)
      .set({ membership: "left", status: "hidden", departedAt: ago(31) });
    const left = async () => (await db.select({ id: message.id }).from(message)).map((m) => m.id);

    for (const resolvedDaysAgo of [null, 1]) {
      if (resolvedDaysAgo !== null) await resolveReports(resolvedDaysAgo);
      await deleteAbandonedGroups(db);
      expect((await left()).sort()).toEqual([before.id, reported.id].sort());
      expect(await cleanups()).toEqual([after.path]);
    }

    await resolveReports(400);
    await pruneModerationRecords(db);
    expect(await deleteAbandonedGroups(db)).toEqual({ messages: 2, groups: 1, hasMore: false });
  });

  it("keeps a group someone joins at the same moment", async () => {
    const [a, joining] = [await createTestUser(), await createTestUser()];
    const id = await chat("group", [
      { id: a.id, membership: "left" },
      { id: joining.id, membership: "invited" },
    ]);
    await photo(id, a.id, 0, null);
    const silent = await chat("group", [
      { id: a.id, membership: "left" },
      { id: joining.id, membership: "invited" },
    ]);
    const join = "update conversation_participant set membership = 'joined' where user_id = $1";

    // The join holds the group's row and has not committed: the group is skipped.
    const other = await pool.connect();
    try {
      await other.query("begin");
      await other.query("select 1 from conversation for no key update");
      await other.query(join, [joining.id]);
      expect(await deleteAbandonedGroups(db)).toEqual({ messages: 0, groups: 0, hasMore: false });
      await other.query("rollback");
    } finally {
      other.release();
    }

    // It commits after the group was picked: the deletes check again.
    const restore = justBefore(/delete from message/, async () => {
      await pool.query(join, [joining.id]);
    });
    try {
      expect(await deleteAbandonedGroups(db)).toEqual({ messages: 0, groups: 0, hasMore: false });
    } finally {
      restore();
    }
    expect(await groupIds()).toEqual([id, silent].sort());
    expect(await db.select().from(message)).toHaveLength(1);
  });
});

it("deletes logins twelve months after they expired, with the browser alerts bound to them", async () => {
  const viewer = await createTestUser();
  const login = (id: string, expiredDaysAgo: number) => ({
    id,
    token: id,
    userId: viewer.id,
    ipAddress: "192.0.2.1",
    expiresAt: ago(expiredDaysAgo),
  });
  await db.insert(session).values([login("old", 367), login("older", 700), login("recent", 364)]);
  await db.insert(pushSubscription).values({
    id: "sub",
    userId: viewer.id,
    sessionId: "old",
    endpoint: "https://fcm.googleapis.com/fcm/send/old",
    applicationServerKey: "key",
  });

  expect(await deleteExpiredSessions(db, 1)).toEqual({ deleted: 1, hasMore: true });
  expect(await deleteExpiredSessions(db)).toEqual({ deleted: 1, hasMore: false });

  expect(
    await db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.userId, viewer.id), inArray(session.id, ["old", "older", "recent"]))),
  ).toEqual([{ id: "recent" }]);
  // The login in use is untouched.
  expect(
    await db
      .select()
      .from(session)
      .where(sql`expires_at > now()`),
  ).toHaveLength(1);
  expect(await db.select().from(pushSubscription)).toEqual([]);
});

it("deletes a match card 13 months after the match, however new, in bounded steps", async () => {
  const author = await createTestUser();
  const linkId = "AbCdEfGh01234567";
  await db.insert(userGamingAccount).values({
    linkId,
    userId: author.id,
    provider: "riot",
    displayName: "Player",
    consentedAt: new Date(),
    consentVersion: "test",
  });
  const posts = await seedPosts(author.id, 4);
  const limit = sql`now() - interval '13 months'`;
  // Every card was posted today: only the date of the match counts.
  const started = [
    sql`${limit} - interval '1 year'`,
    sql`${limit} - interval '1 minute'`,
    sql`${limit} + interval '1 minute'`,
    sql`now()`,
  ];
  await db.insert(postMatchCard).values(
    started.map((matchStartedAt, index) => ({
      postId: posts[index].id,
      linkId,
      // Riot's and FACEIT's alike.
      ...(index % 2 === 0
        ? { version: 1, game: "tft" as const }
        : { version: 2, game: "cs2" as const }),
      matchId: `EUW1_${index}`,
      matchStartedAt,
      card: {},
    })),
  );
  const left = async () => {
    const cards = await db.select({ matchId: postMatchCard.matchId }).from(postMatchCard);
    return cards.map(({ matchId }) => matchId).sort();
  };
  // Oldest match first.
  expect(await pruneExpiredPostMatchCards(db, 1)).toEqual({ deleted: 1, hasMore: true });
  expect(await left()).toEqual(["EUW1_1", "EUW1_2", "EUW1_3"]);
  expect(await pruneExpiredPostMatchCards(db)).toEqual({ deleted: 1, hasMore: false });
  expect(await left()).toEqual(["EUW1_2", "EUW1_3"]);
  expect(await db.$count(post)).toBe(4);
});

it("deletes link cards 90 days after their last fetch, with their images, but never a purged one", async () => {
  const moderator = await createTestUser();
  const card = (name: string, fetchedDaysAgo: number, imageMediaPath: string | null = null) => ({
    url: `https://example.com/${name}`,
    domain: "example.com",
    title: name,
    imageMediaPath,
    fetchedAt: ago(fetchedDaysAgo),
  });
  const staleImage = linkCardImageObjectKey(randomUUID(), "image/webp");
  const freshImage = linkCardImageObjectKey(randomUUID(), "image/webp");
  for (const key of [staleImage, freshImage])
    await testStorage.put(key, new Uint8Array([1]), "image/webp");
  await db.insert(linkCard).values([
    card("stale", 91, mediaPathFor(staleImage)),
    card("stale-without-image", 91),
    // A page that had no preview is remembered as an empty card.
    { url: "https://example.com/stale-empty", fetchedAt: ago(400) },
    card("fresh", 89, mediaPathFor(freshImage)),
    {
      url: "https://example.com/purged",
      fetchedAt: ago(400),
      purgedAt: ago(399),
      purgedBy: moderator.id,
      purgedReason: "phishing",
    },
  ]);

  expect(await deleteStaleLinkCards(db, 2)).toEqual({ deleted: 2, hasMore: true });
  expect(await deleteStaleLinkCards(db, 2)).toEqual({ deleted: 1, hasMore: false });
  expect(await deleteStaleLinkCards(db, 2)).toEqual({ deleted: 0, hasMore: false });

  expect(
    await db
      .select({ url: linkCard.url, purgedReason: linkCard.purgedReason })
      .from(linkCard)
      .orderBy(linkCard.url),
  ).toEqual([
    { url: "https://example.com/fresh", purgedReason: null },
    { url: "https://example.com/purged", purgedReason: "phishing" },
  ]);
  // The queued cleanup removes the deleted card's image from storage, and only that one.
  expect(await cleanupMediaIntents(db, testStorage)).toEqual({ completed: 1, failed: 0 });
  expect([...testStorageObjects.keys()]).toEqual([freshImage]);
});
