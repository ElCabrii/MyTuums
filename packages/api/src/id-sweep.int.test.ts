import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { conversation, conversationParticipant, message, post } from "@my-tuums/db/schema";
import { appRouter } from "./router.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";
import { createRateLimiter } from "./rate-limit.js";
import { restRequest } from "./testing/rest.js";
import { createVideoUploads } from "./video-uploads.js";
import type { StreamService } from "./stream.js";

/**
 * Every caller-chosen id, slug, cursor and username, called with a random id,
 * a deleted/private/foreign id, a malformed id and an id of the wrong kind.
 *
 * This file runs against BOTH stores: `integration` on D1 and
 * `integration-pg` on Postgres (via the `on-postgres` plugin). The expected
 * answers in `id-sweep.d1.json` are the LIVE D1 answers, so a Postgres answer
 * that differs fails here. No answer may be a 500 or a raw driver SQLSTATE.
 */

const fixture: unknown = JSON.parse(
  readFileSync(new URL("./id-sweep.d1.json", import.meta.url), "utf8"),
);
// SAFETY: the committed fixture is a JSON object of case name -> answer code,
// generated from the D1 run of this same list.
const expected = fixture as Record<string, string>;

const ctx = (u: Parameters<typeof contextFor>[0]) => contextFor(u, createRateLimiter());

const cases: { key: string; run: () => Promise<object | void> }[] = [];
const results: Record<string, string> = {};

let viewer: Awaited<ReturnType<typeof createTestUser>>;
let other: Awaited<ReturnType<typeof createTestUser>>;
let third: Awaited<ReturnType<typeof createTestUser>>;
let admin: Awaited<ReturnType<typeof createTestUser>>;
let db: ReturnType<typeof contextFor>["db"];
let otherPost: string;
let deletedPost: string;
let privatePost: string;
let thread: string;
let otherThread: string;
let otherMessage: string;
let deletedMessage: string;

const random = () => randomUUID();
const malformed = "not-a-uuid";
// A base62-looking user id, the wrong kind for a post/message id.
const add = (key: string, run: () => Promise<object | void>) => cases.push({ key, run });

/**
 * The REST answer as the sweep records errors: a non-2xx becomes an
 * AppError-shaped throw, so the game routes read like every other case.
 */
async function restAnswer(path: string, init: RequestInit = {}): Promise<void> {
  const response = await restRequest(path, init, viewer);
  if (response.ok) return;
  // SAFETY: every non-2xx from the REST app is the one error body shape.
  const body = (await response.json()) as { error: { code: string; message: string } };
  throw Object.assign(new Error(body.error.message), { code: body.error.code });
}

beforeAll(async () => {
  await truncateAll();
  [viewer, other, third, admin] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  await setUserRole(admin.id, "admin");
  admin = await freshSessionFor(admin);
  db = ctx(viewer).db;

  const insertPost = async (authorId: string, extra: Partial<typeof post.$inferInsert> = {}) => {
    const id = random();
    await db.insert(post).values({ id, authorId, content: "probe", ...extra });
    return id;
  };
  otherPost = await insertPost(other.id);
  deletedPost = await insertPost(other.id, { deletedAt: new Date() });
  privatePost = await insertPost(other.id, { isPrivate: true });

  const pair = [viewer.id, other.id].sort();
  thread = random();
  await db.insert(conversation).values({
    id: thread,
    kind: "direct",
    userAId: pair[0],
    userBId: pair[1],
  });
  await db.insert(conversationParticipant).values([
    { conversationId: thread, userId: viewer.id, status: "active", membership: "joined" },
    { conversationId: thread, userId: other.id, status: "active", membership: "joined" },
  ]);
  otherMessage = random();
  await db.insert(message).values({
    id: otherMessage,
    conversationId: thread,
    senderId: other.id,
    body: "probe message",
  });
  deletedMessage = random();
  await db.insert(message).values({
    id: deletedMessage,
    conversationId: thread,
    senderId: other.id,
    body: "gone",
    deletedAt: new Date(),
  });
  const pair2 = [other.id, third.id].sort();
  otherThread = random();
  await db.insert(conversation).values({
    id: otherThread,
    kind: "direct",
    userAId: pair2[0],
    userBId: pair2[1],
  });
  await db.insert(conversationParticipant).values([
    { conversationId: otherThread, userId: other.id, status: "active", membership: "joined" },
    { conversationId: otherThread, userId: third.id, status: "active", membership: "joined" },
  ]);

  const p = (path: string) => path;
  add(`${p("post.thread")} random`, () =>
    call(appRouter.post.thread, { postId: random() }, { context: ctx(viewer) }),
  );
  add(`${p("post.thread")} deleted`, () =>
    call(appRouter.post.thread, { postId: deletedPost }, { context: ctx(viewer) }),
  );
  add(`${p("post.thread")} private`, () =>
    call(appRouter.post.thread, { postId: privatePost }, { context: ctx(viewer) }),
  );
  add(`${p("post.thread")} malformed`, () =>
    call(appRouter.post.thread, { postId: malformed }, { context: ctx(viewer) }),
  );
  add(`${p("post.thread")} wrongkind`, () =>
    call(appRouter.post.thread, { postId: viewer.id }, { context: ctx(viewer) }),
  );

  for (const [label, id] of [
    ["random", random()],
    ["deleted", deletedPost],
    ["private", privatePost],
    ["malformed", malformed],
    ["wrongkind", viewer.id],
  ] as const) {
    add(`post.like ${label}`, () =>
      call(appRouter.post.like, { postId: id }, { context: ctx(viewer) }),
    );
    add(`post.repost ${label}`, () =>
      call(appRouter.post.repost, { postId: id }, { context: ctx(viewer) }),
    );
    add(`post.bookmark ${label}`, () =>
      call(appRouter.post.bookmark, { postId: id }, { context: ctx(viewer) }),
    );
    add(`post.unbookmark ${label}`, () =>
      call(appRouter.post.unbookmark, { postId: id }, { context: ctx(viewer) }),
    );
    add(`post.edit ${label}`, () =>
      call(appRouter.post.edit, { postId: id, content: "edit" }, { context: ctx(viewer) }),
    );
    add(`post.delete ${label}`, () =>
      call(appRouter.post.delete, { postId: id }, { context: ctx(viewer) }),
    );
  }
  add("post.edit other", () =>
    call(appRouter.post.edit, { postId: otherPost, content: "x" }, { context: ctx(viewer) }),
  );
  add("post.delete other", () =>
    call(appRouter.post.delete, { postId: otherPost }, { context: ctx(viewer) }),
  );
  add("post.create parent random", () =>
    call(appRouter.post.create, { content: "x", parentId: random() }, { context: ctx(viewer) }),
  );
  add("post.create parent malformed", () =>
    call(appRouter.post.create, { content: "x", parentId: malformed }, { context: ctx(viewer) }),
  );
  add("post.create parent wrongkind", () =>
    call(appRouter.post.create, { content: "x", parentId: viewer.id }, { context: ctx(viewer) }),
  );
  add("post.create quote random", () =>
    call(appRouter.post.create, { content: "x", quotedPostId: random() }, { context: ctx(viewer) }),
  );
  add("post.list cursor malformed", () =>
    call(appRouter.post.list, { cursor: "!!!not-base64!!!" }, { context: ctx(viewer) }),
  );
  add("post.list parent random", () =>
    call(appRouter.post.list, { parentId: random() }, { context: ctx(viewer) }),
  );
  add("post.list snapshot random", () =>
    call(appRouter.post.list, { ranked: true, snapshotId: random() }, { context: ctx(viewer) }),
  );
  add("post.list gameSlug random", () =>
    call(
      appRouter.post.list,
      { gameSlug: randomUUID().replaceAll("-", "") },
      {
        context: ctx(viewer),
      },
    ),
  );

  add("user.byUsername random", () =>
    call(appRouter.user.byUsername, { username: "no_such_handle_9x" }, { context: ctx(viewer) }),
  );
  add("user.byUsername malformed", () =>
    call(appRouter.user.byUsername, { username: "!!!" }, { context: ctx(viewer) }),
  );
  for (const [label, id] of [
    ["random", random()],
    ["malformed", malformed],
    ["wrongkind", otherPost],
  ] as const) {
    add(`user.follow ${label}`, () =>
      call(appRouter.user.follow, { userId: id }, { context: ctx(viewer) }),
    );
    add(`user.unfollow ${label}`, () =>
      call(appRouter.user.unfollow, { userId: id }, { context: ctx(viewer) }),
    );
    add(`moderation.block ${label}`, () =>
      call(appRouter.moderation.block, { userId: id }, { context: ctx(viewer) }),
    );
    add(`moderation.unblock ${label}`, () =>
      call(appRouter.moderation.unblock, { userId: id }, { context: ctx(viewer) }),
    );
  }
  add("user.followers random", () =>
    call(appRouter.user.followers, { username: "no_such_handle_9x" }, { context: ctx(viewer) }),
  );
  add("user.followers cursor malformed", () =>
    call(
      appRouter.user.followers,
      { username: other.session.user.username ?? "", cursor: "!!!" },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("user.following random", () =>
    call(appRouter.user.following, { username: "no_such_handle_9x" }, { context: ctx(viewer) }),
  );
  add("user.followRequest.list cursor malformed", () =>
    call(appRouter.user.followRequest.list, { cursor: "!!!" }, { context: ctx(viewer) }),
  );
  add("user.followRequest.accept random", () =>
    call(appRouter.user.followRequest.accept, { requesterId: random() }, { context: ctx(viewer) }),
  );
  add("user.followRequest.reject random", () =>
    call(appRouter.user.followRequest.reject, { requesterId: random() }, { context: ctx(viewer) }),
  );
  add("user.followRequest.cancel random", () =>
    call(appRouter.user.followRequest.cancel, { targetId: random() }, { context: ctx(viewer) }),
  );

  // The game directory moved to REST (plan 004 step 7); the same ids, slugs
  // and cursors now answer through `/api/v1` with the same codes.
  add("game.bySlug random", () => restAnswer("/api/v1/games/no-such-game-9x"));
  add("game.favorite random", () =>
    restAnswer("/api/v1/me/favorite-games/no-such-game-9x", { method: "PUT" }),
  );
  add("game.unfavorite random", () =>
    restAnswer("/api/v1/me/favorite-games/no-such-game-9x", { method: "DELETE" }),
  );
  add("game.list cursor malformed", () => restAnswer("/api/v1/games?cursor=!!!"));
  add("game.favorites random", () => restAnswer("/api/v1/users/no_such_handle_9x/favorite-games"));

  // Search moved to REST (plan 005); the same cursors and NUL query answer
  // through `/api/v1` with the same codes.
  add("search.users cursor malformed", () => restAnswer("/api/v1/search/users?q=x&cursor=!!!"));
  add("search.posts cursor malformed", () => restAnswer("/api/v1/search/posts?q=x&cursor=!!!"));
  add("search.users q nul", () => restAnswer("/api/v1/search/users?q=a%00b"));

  add("message.conversations cursor malformed", () =>
    call(appRouter.message.conversations, { cursor: "!!!" }, { context: ctx(viewer) }),
  );
  add("message.requests cursor malformed", () =>
    call(appRouter.message.requests, { cursor: "!!!" }, { context: ctx(viewer) }),
  );
  add("message.thread random", () =>
    call(appRouter.message.thread, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.thread malformed", () =>
    call(appRouter.message.thread, { conversationId: malformed }, { context: ctx(viewer) }),
  );
  add("message.thread foreign", () =>
    call(appRouter.message.thread, { conversationId: otherThread }, { context: ctx(viewer) }),
  );
  add("message.thread cursor malformed", () =>
    call(
      appRouter.message.thread,
      { conversationId: thread, cursor: "!!!" },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.send recipient random", () =>
    call(appRouter.message.send, { recipientId: random(), body: "x" }, { context: ctx(viewer) }),
  );
  add("message.send recipient malformed", () =>
    call(appRouter.message.send, { recipientId: malformed, body: "x" }, { context: ctx(viewer) }),
  );
  add("message.send conversation random", () =>
    call(appRouter.message.send, { conversationId: random(), body: "x" }, { context: ctx(viewer) }),
  );
  add("message.send conversation malformed", () =>
    call(
      appRouter.message.send,
      { conversationId: malformed, body: "x" },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.send video random", () =>
    call(
      appRouter.message.send,
      { recipientId: other.id, videoId: random() },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.send video malformed", () =>
    call(
      appRouter.message.send,
      { recipientId: other.id, videoId: malformed },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.conversationWith random", () =>
    call(appRouter.message.conversationWith, { userId: random() }, { context: ctx(viewer) }),
  );
  add("message.markRead random", () =>
    call(
      appRouter.message.markRead,
      { conversationId: random(), lastSeenMessageId: random() },
      { context: ctx(viewer) },
    ),
  );
  add("message.markRead foreign message", () =>
    call(
      appRouter.message.markRead,
      { conversationId: thread, lastSeenMessageId: random() },
      { context: ctx(viewer) },
    ),
  );
  add("message.deleteMessage random", () =>
    call(appRouter.message.deleteMessage, { messageId: random() }, { context: ctx(viewer) }),
  );
  add("message.deleteMessage other", () =>
    call(appRouter.message.deleteMessage, { messageId: otherMessage }, { context: ctx(viewer) }),
  );
  add("message.deleteMessage deleted", () =>
    call(appRouter.message.deleteMessage, { messageId: deletedMessage }, { context: ctx(viewer) }),
  );
  add("message.accept random", () =>
    call(appRouter.message.accept, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.decline random", () =>
    call(appRouter.message.decline, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.hide random", () =>
    call(appRouter.message.hide, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.join random", () =>
    call(appRouter.message.join, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.leave random", () =>
    call(appRouter.message.leaveGroup, { conversationId: random() }, { context: ctx(viewer) }),
  );
  add("message.invite random user", () =>
    call(
      appRouter.message.invite,
      { conversationId: thread, userId: random() },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.removeMember random user", () =>
    call(
      appRouter.message.removeMember,
      { conversationId: thread, userId: random() },
      {
        context: ctx(viewer),
      },
    ),
  );
  add("message.renameGroup random", () =>
    call(
      appRouter.message.renameGroup,
      { conversationId: random(), name: "x" },
      {
        context: ctx(viewer),
      },
    ),
  );

  // Notifications moved to REST (plan 005); the same cursors and ids answer
  // through `/api/v1` with the same codes.
  add("notification.list cursor malformed", () => restAnswer("/api/v1/notifications?cursor=!!!"));
  add("notification.delete random", () =>
    restAnswer(`/api/v1/notifications/${random()}`, { method: "DELETE" }),
  );
  add("notification.delete malformed", () =>
    restAnswer(`/api/v1/notifications/${malformed}`, { method: "DELETE" }),
  );

  for (const type of ["post", "user", "message"] as const) {
    const id = type === "user" ? random() : random();
    add(`moderation.report ${type} random`, () =>
      call(
        appRouter.moderation.report,
        { targetType: type, targetId: id, reason: type === "user" ? "spam" : "spam" },
        { context: ctx(viewer) },
      ),
    );
    add(`moderation.case ${type} random`, () =>
      call(appRouter.moderation.case, { targetType: type, targetId: id }, { context: ctx(admin) }),
    );
    add(`moderation.resolve ${type} random`, () =>
      call(
        appRouter.moderation.resolve,
        { targetType: type, targetId: id, outcome: "dismissed", note: "n" },
        { context: ctx(admin) },
      ),
    );
  }
  add("moderation.report post malformed", () =>
    call(
      appRouter.moderation.report,
      { targetType: "post", targetId: malformed, reason: "spam" },
      { context: ctx(viewer) },
    ),
  );
  add("moderation.report message foreign", () =>
    call(
      appRouter.moderation.report,
      { targetType: "message", targetId: otherMessage, reason: "spam" },
      { context: ctx(third) },
    ),
  );
  for (const [label, id] of [
    ["random", random()],
    ["malformed", malformed],
  ] as const) {
    add(`moderation.removePost ${label}`, () =>
      call(appRouter.moderation.removePost, { postId: id, reason: "r" }, { context: ctx(admin) }),
    );
    add(`moderation.restorePost ${label}`, () =>
      call(appRouter.moderation.restorePost, { postId: id }, { context: ctx(admin) }),
    );
    add(`moderation.banUser ${label}`, () =>
      call(appRouter.moderation.banUser, { userId: id, reason: "r" }, { context: ctx(admin) }),
    );
    add(`moderation.setRole ${label}`, () =>
      call(appRouter.moderation.setRole, { userId: id, role: "user" }, { context: ctx(admin) }),
    );
  }
  add("moderation.appealPreview random", () =>
    call(appRouter.moderation.appealPreview, { postId: random() }, { context: ctx(viewer) }),
  );
  add("moderation.appealReview random", () =>
    call(
      appRouter.moderation.appealReview,
      { appealId: random(), outcome: "upheld" },
      { context: ctx(admin) },
    ),
  );
  add("moderation.queue cursor malformed", () =>
    call(appRouter.moderation.queue, { cursor: "!!!" }, { context: ctx(admin) }),
  );
  add("moderation.auditLog cursor malformed", () =>
    call(appRouter.moderation.auditLog, { cursor: "!!!" }, { context: ctx(admin) }),
  );
  add("moderation.suspendUser random", () =>
    call(
      appRouter.moderation.suspendUser,
      { userId: random(), reason: "r", durationSeconds: 3600 },
      { context: ctx(admin) },
    ),
  );
  add("moderation.unbanUser random", () =>
    call(appRouter.moderation.unbanUser, { userId: random() }, { context: ctx(admin) }),
  );

  const stream: StreamService = {
    creatorId: (id) => `probe:${id}`,
    createUpload: (id) =>
      Promise.resolve({
        uid: id.replaceAll("-", "").padEnd(32, "0").slice(0, 32),
        uploadUrl: "https://upload.test",
      }),
    status: () => Promise.resolve(null),
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.resolve("https://stream.test"),
    readCaptions: () => Promise.resolve(""),
    remove: () => Promise.resolve(),
    findUploads: () => Promise.resolve([]),
  };
  const videoContext = {
    ...ctx(viewer),
    videoUploads: createVideoUploads(ctx(viewer).db, stream, {
      dispatch: () => Promise.resolve(true),
    }),
  };
  add("video.status random", () =>
    call(appRouter.video.status, { videoId: random() }, { context: videoContext }),
  );
  add("video.status malformed", () =>
    call(appRouter.video.status, { videoId: malformed }, { context: videoContext }),
  );
  add("video.finish random", () =>
    call(appRouter.video.finish, { videoId: random() }, { context: videoContext }),
  );
  add("video.finish malformed", () =>
    call(appRouter.video.finish, { videoId: malformed }, { context: videoContext }),
  );
  add("video.cancel random", () =>
    call(appRouter.video.cancel, { videoId: random() }, { context: videoContext }),
  );
  add("video.cancel malformed", () =>
    call(appRouter.video.cancel, { videoId: malformed }, { context: videoContext }),
  );
});

afterAll(async () => {
  await truncateAll();
});

it("answers every caller-chosen id exactly as D1 does, with no raw database error", async () => {
  const leaks =
    /\b(23503|23505|23514|22P02|22021)\b|violates .* constraint|duplicate key value|invalid input syntax/i;
  for (const { key, run } of cases) {
    let answer = "OK";
    try {
      await run();
    } catch (error) {
      // SAFETY: every refusal on this surface is an ORPCError, whose `code` is
      // a domain string and whose `message` is a string.
      const { code, message } = error as { code?: string; message?: string };
      answer = code ?? "UNKNOWN";
      expect(answer, `${key}: a raw 500 escaped`).not.toBe("INTERNAL_SERVER_ERROR");
      expect(message ?? "", `${key}: leaked a database error`).not.toMatch(leaks);
    }
    results[key] = answer;
    expect(answer, key).toBe(expected[key]);
  }
  // The fixture must describe every case, so a new case cannot be silently
  // unchecked and a removed case cannot leave a stale expectation.
  expect(Object.keys(results).sort()).toEqual(Object.keys(expected).sort());
});
