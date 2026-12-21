import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { conversation, conversationParticipant, message, post } from "@my-tuums/db/schema";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { createRateLimiter } from "./testing/rate-limiter.js";
import { formRequest, jsonRequest, restRequest } from "./testing/rest.js";
import { createVideoUploads } from "./video-uploads.js";
import type { StreamService } from "./stream.js";

/**
 * Every caller-chosen id, slug, cursor and username, called with a random id,
 * a deleted/private/foreign id, a malformed id and an id of the wrong kind.
 *
 * Each case pins its public outcome; no answer may leak a database error.
 */

const expected = new Map(
  Object.entries({
    "game.bySlug random": "NOT_FOUND",
    "game.favorite random": "NOT_FOUND",
    "game.favorites random": "NOT_FOUND",
    "game.list cursor malformed": "BAD_REQUEST",
    "game.unfavorite random": "NOT_FOUND",
    "message.accept random": "NOT_FOUND",
    "message.conversationWith random": "OK",
    "message.conversations cursor malformed": "BAD_REQUEST",
    "message.decline random": "NOT_FOUND",
    "message.deleteMessage deleted": "NOT_FOUND",
    "message.deleteMessage other": "NOT_FOUND",
    "message.deleteMessage random": "NOT_FOUND",
    "message.hide random": "NOT_FOUND",
    "message.invite random user": "NOT_FOUND",
    "message.join random": "CONFLICT",
    "message.leave random": "NOT_FOUND",
    "message.markRead foreign message": "NOT_FOUND",
    "message.markRead random": "NOT_FOUND",
    "message.removeMember random user": "NOT_FOUND",
    "message.renameGroup random": "NOT_FOUND",
    "message.requests cursor malformed": "BAD_REQUEST",
    "message.send conversation malformed": "BAD_REQUEST",
    "message.send conversation random": "NOT_FOUND",
    "message.send recipient malformed": "NOT_FOUND",
    "message.send recipient random": "NOT_FOUND",
    "message.send video malformed": "BAD_REQUEST",
    "message.send video random": "BAD_REQUEST",
    "message.thread cursor malformed": "BAD_REQUEST",
    "message.thread foreign": "NOT_FOUND",
    "message.thread malformed": "BAD_REQUEST",
    "message.thread random": "NOT_FOUND",
    "moderation.appealPreview random": "NOT_FOUND",
    "moderation.appealReview random": "NOT_FOUND",
    "moderation.auditLog cursor malformed": "BAD_REQUEST",
    "moderation.banUser malformed": "NOT_FOUND",
    "moderation.banUser random": "NOT_FOUND",
    "moderation.block malformed": "NOT_FOUND",
    "moderation.block random": "NOT_FOUND",
    "moderation.block wrongkind": "NOT_FOUND",
    "moderation.case message random": "NOT_FOUND",
    "moderation.case post random": "NOT_FOUND",
    "moderation.case user random": "NOT_FOUND",
    "moderation.queue cursor malformed": "BAD_REQUEST",
    "moderation.removePost malformed": "BAD_REQUEST",
    "moderation.removePost random": "NOT_FOUND",
    "moderation.report message foreign": "NOT_FOUND",
    "moderation.report message random": "NOT_FOUND",
    "moderation.report post malformed": "BAD_REQUEST",
    "moderation.report post random": "NOT_FOUND",
    "moderation.report user random": "NOT_FOUND",
    "moderation.resolve message random": "NOT_FOUND",
    "moderation.resolve post random": "BAD_REQUEST",
    "moderation.resolve user random": "BAD_REQUEST",
    "moderation.restorePost malformed": "BAD_REQUEST",
    "moderation.restorePost random": "NOT_FOUND",
    "moderation.setRole malformed": "NOT_FOUND",
    "moderation.setRole random": "NOT_FOUND",
    "moderation.suspendUser random": "NOT_FOUND",
    "moderation.unbanUser random": "NOT_FOUND",
    "moderation.unblock malformed": "NOT_FOUND",
    "moderation.unblock random": "NOT_FOUND",
    "moderation.unblock wrongkind": "NOT_FOUND",
    "notification.delete malformed": "BAD_REQUEST",
    "notification.delete random": "NOT_FOUND",
    "notification.list cursor malformed": "BAD_REQUEST",
    "post.bookmark deleted": "OK",
    "post.bookmark malformed": "BAD_REQUEST",
    "post.bookmark private": "NOT_FOUND",
    "post.bookmark random": "NOT_FOUND",
    "post.bookmark wrongkind": "BAD_REQUEST",
    "post.create parent malformed": "BAD_REQUEST",
    "post.create parent random": "NOT_FOUND",
    "post.create parent wrongkind": "BAD_REQUEST",
    "post.create quote random": "NOT_FOUND",
    "post.delete deleted": "FORBIDDEN",
    "post.delete malformed": "BAD_REQUEST",
    "post.delete other": "FORBIDDEN",
    "post.delete private": "FORBIDDEN",
    "post.delete random": "NOT_FOUND",
    "post.delete wrongkind": "BAD_REQUEST",
    "post.edit deleted": "FORBIDDEN",
    "post.edit malformed": "BAD_REQUEST",
    "post.edit other": "FORBIDDEN",
    "post.edit private": "FORBIDDEN",
    "post.edit random": "NOT_FOUND",
    "post.edit wrongkind": "BAD_REQUEST",
    "post.like deleted": "OK",
    "post.like malformed": "BAD_REQUEST",
    "post.like private": "NOT_FOUND",
    "post.like random": "NOT_FOUND",
    "post.like wrongkind": "BAD_REQUEST",
    "post.list cursor malformed": "BAD_REQUEST",
    "post.list gameSlug random": "OK",
    "post.list parent random": "OK",
    "post.list snapshot random": "BAD_REQUEST",
    "post.repost deleted": "OK",
    "post.repost malformed": "BAD_REQUEST",
    "post.repost private": "NOT_FOUND",
    "post.repost random": "NOT_FOUND",
    "post.repost wrongkind": "BAD_REQUEST",
    "post.thread deleted": "OK",
    "post.thread malformed": "BAD_REQUEST",
    "post.thread private": "NOT_FOUND",
    "post.thread random": "NOT_FOUND",
    "post.thread wrongkind": "BAD_REQUEST",
    "post.unbookmark deleted": "OK",
    "post.unbookmark malformed": "BAD_REQUEST",
    "post.unbookmark private": "OK",
    "post.unbookmark random": "OK",
    "post.unbookmark wrongkind": "BAD_REQUEST",
    "search.posts cursor malformed": "BAD_REQUEST",
    "search.users cursor malformed": "BAD_REQUEST",
    "search.users q nul": "OK",
    "user.byUsername malformed": "NOT_FOUND",
    "user.byUsername random": "NOT_FOUND",
    "user.follow malformed": "NOT_FOUND",
    "user.follow random": "NOT_FOUND",
    "user.follow wrongkind": "NOT_FOUND",
    "user.followRequest.accept random": "NOT_FOUND",
    "user.followRequest.cancel random": "OK",
    "user.followRequest.list cursor malformed": "BAD_REQUEST",
    "user.followRequest.reject random": "OK",
    "user.followers cursor malformed": "BAD_REQUEST",
    "user.followers random": "NOT_FOUND",
    "user.following random": "NOT_FOUND",
    "user.unfollow malformed": "NOT_FOUND",
    "user.unfollow random": "NOT_FOUND",
    "user.unfollow wrongkind": "NOT_FOUND",
    "video.cancel malformed": "BAD_REQUEST",
    "video.cancel random": "NOT_FOUND",
    "video.finish malformed": "BAD_REQUEST",
    "video.finish random": "NOT_FOUND",
    "video.status malformed": "BAD_REQUEST",
    "video.status random": "NOT_FOUND",
  }),
);

const ctx = (u: Parameters<typeof contextFor>[0]) => contextFor(u, createRateLimiter());

const cases: { key: string; run: () => Promise<object | void> }[] = [];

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
async function restAnswer(
  path: string,
  init: RequestInit = {},
  caller: TestUser = viewer,
  services: Parameters<typeof restRequest>[3] = {},
): Promise<void> {
  const response = await restRequest(path, init, caller, services);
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
  add(`${p("post.thread")} random`, () => restAnswer(`/api/v1/posts/${random()}`));
  add(`${p("post.thread")} deleted`, () => restAnswer(`/api/v1/posts/${deletedPost}`));
  add(`${p("post.thread")} private`, () => restAnswer(`/api/v1/posts/${privatePost}`));
  add(`${p("post.thread")} malformed`, () => restAnswer(`/api/v1/posts/${malformed}`));
  add(`${p("post.thread")} wrongkind`, () => restAnswer(`/api/v1/posts/${viewer.id}`));

  for (const [label, id] of [
    ["random", random()],
    ["deleted", deletedPost],
    ["private", privatePost],
    ["malformed", malformed],
    ["wrongkind", viewer.id],
  ] as const) {
    add(`post.like ${label}`, () => restAnswer(`/api/v1/posts/${id}/likes`, { method: "PUT" }));
    add(`post.repost ${label}`, () => restAnswer(`/api/v1/posts/${id}/reposts`, { method: "PUT" }));
    add(`post.bookmark ${label}`, () =>
      restAnswer(`/api/v1/posts/${id}/bookmarks`, { method: "PUT" }),
    );
    add(`post.unbookmark ${label}`, () =>
      restAnswer(`/api/v1/posts/${id}/bookmarks`, { method: "DELETE" }),
    );
    add(`post.edit ${label}`, () =>
      restAnswer(`/api/v1/posts/${id}`, jsonRequest("PATCH", { content: "edit" })),
    );
    add(`post.delete ${label}`, () => restAnswer(`/api/v1/posts/${id}`, { method: "DELETE" }));
  }
  add("post.edit other", () =>
    restAnswer(`/api/v1/posts/${otherPost}`, jsonRequest("PATCH", { content: "x" })),
  );
  add("post.delete other", () => restAnswer(`/api/v1/posts/${otherPost}`, { method: "DELETE" }));
  add("post.create parent random", () =>
    restAnswer("/api/v1/posts", formRequest({ content: "x", parentId: random() })),
  );
  add("post.create parent malformed", () =>
    restAnswer("/api/v1/posts", formRequest({ content: "x", parentId: malformed })),
  );
  add("post.create parent wrongkind", () =>
    restAnswer("/api/v1/posts", formRequest({ content: "x", parentId: viewer.id })),
  );
  add("post.create quote random", () =>
    restAnswer("/api/v1/posts", formRequest({ content: "x", quotedPostId: random() })),
  );
  add("post.list cursor malformed", () =>
    restAnswer("/api/v1/feeds/global?cursor=!!!not-base64!!!"),
  );
  add("post.list parent random", () => restAnswer(`/api/v1/posts/${random()}/replies`));
  add("post.list snapshot random", () =>
    restAnswer(`/api/v1/feeds/global/snapshots?snapshotId=${random()}`),
  );
  add("post.list gameSlug random", () =>
    restAnswer(`/api/v1/feeds/global?gameSlug=${randomUUID().replaceAll("-", "")}`),
  );

  add("user.byUsername random", () => restAnswer("/api/v1/users/no_such_handle_9x"));
  add("user.byUsername malformed", () => restAnswer("/api/v1/users/!!!"));
  for (const [label, id] of [
    ["random", random()],
    ["malformed", malformed],
    ["wrongkind", otherPost],
  ] as const) {
    add(`user.follow ${label}`, () => restAnswer(`/api/v1/users/${id}/follow`, { method: "PUT" }));
    add(`user.unfollow ${label}`, () =>
      restAnswer(`/api/v1/users/${id}/follow`, { method: "DELETE" }),
    );
    add(`moderation.block ${label}`, () =>
      restAnswer(`/api/v1/me/blocks/${id}`, { method: "PUT" }),
    );
    add(`moderation.unblock ${label}`, () =>
      restAnswer(`/api/v1/me/blocks/${id}`, { method: "DELETE" }),
    );
  }
  add("user.followers random", () => restAnswer("/api/v1/users/no_such_handle_9x/followers"));
  add("user.followers cursor malformed", () =>
    restAnswer(`/api/v1/users/${other.session.user.username ?? ""}/followers?cursor=!!!`),
  );
  add("user.following random", () => restAnswer("/api/v1/users/no_such_handle_9x/following"));
  add("user.followRequest.list cursor malformed", () =>
    restAnswer("/api/v1/me/follow-requests?cursor=!!!"),
  );
  add("user.followRequest.accept random", () =>
    restAnswer(`/api/v1/me/follow-requests/${random()}/accept`, { method: "PUT" }),
  );
  add("user.followRequest.reject random", () =>
    restAnswer(`/api/v1/me/follow-requests/${random()}`, { method: "DELETE" }),
  );
  add("user.followRequest.cancel random", () =>
    restAnswer(`/api/v1/users/${random()}/follow-request`, { method: "DELETE" }),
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
    restAnswer("/api/v1/conversations?cursor=!!!"),
  );
  add("message.requests cursor malformed", () => restAnswer("/api/v1/message-requests?cursor=!!!"));
  add("message.thread random", () => restAnswer(`/api/v1/conversations/${random()}/messages`));
  add("message.thread malformed", () => restAnswer(`/api/v1/conversations/${malformed}/messages`));
  add("message.thread foreign", () => restAnswer(`/api/v1/conversations/${otherThread}/messages`));
  add("message.thread cursor malformed", () =>
    restAnswer(`/api/v1/conversations/${thread}/messages?cursor=!!!`),
  );
  add("message.send recipient random", () =>
    restAnswer("/api/v1/messages", formRequest({ recipientId: random(), body: "x" })),
  );
  add("message.send recipient malformed", () =>
    restAnswer("/api/v1/messages", formRequest({ recipientId: malformed, body: "x" })),
  );
  add("message.send conversation random", () =>
    restAnswer("/api/v1/messages", formRequest({ conversationId: random(), body: "x" })),
  );
  add("message.send conversation malformed", () =>
    restAnswer("/api/v1/messages", formRequest({ conversationId: malformed, body: "x" })),
  );
  add("message.send video random", () =>
    restAnswer("/api/v1/messages", formRequest({ recipientId: other.id, videoId: random() })),
  );
  add("message.send video malformed", () =>
    restAnswer("/api/v1/messages", formRequest({ recipientId: other.id, videoId: malformed })),
  );
  add("message.conversationWith random", () =>
    restAnswer(`/api/v1/users/${random()}/conversation`),
  );
  add("message.markRead random", () =>
    restAnswer(
      `/api/v1/conversations/${random()}/read-cursor`,
      jsonRequest("PUT", { lastSeenMessageId: random() }),
    ),
  );
  add("message.markRead foreign message", () =>
    restAnswer(
      `/api/v1/conversations/${thread}/read-cursor`,
      jsonRequest("PUT", { lastSeenMessageId: random() }),
    ),
  );
  add("message.deleteMessage random", () =>
    restAnswer(`/api/v1/messages/${random()}`, { method: "DELETE" }),
  );
  add("message.deleteMessage other", () =>
    restAnswer(`/api/v1/messages/${otherMessage}`, { method: "DELETE" }),
  );
  add("message.deleteMessage deleted", () =>
    restAnswer(`/api/v1/messages/${deletedMessage}`, { method: "DELETE" }),
  );
  add("message.accept random", () =>
    restAnswer(`/api/v1/message-requests/${random()}/accept`, { method: "PUT" }),
  );
  add("message.decline random", () =>
    restAnswer(`/api/v1/message-requests/${random()}`, { method: "DELETE" }),
  );
  add("message.hide random", () =>
    restAnswer(`/api/v1/conversations/${random()}`, { method: "DELETE" }),
  );
  add("message.join random", () =>
    restAnswer(`/api/v1/groups/${random()}/members/me`, { method: "PUT" }),
  );
  add("message.leave random", () =>
    restAnswer(`/api/v1/groups/${random()}/members/me`, { method: "DELETE" }),
  );
  add("message.invite random user", () =>
    restAnswer(`/api/v1/groups/${thread}/invitations/${random()}`, { method: "PUT" }),
  );
  add("message.removeMember random user", () =>
    restAnswer(`/api/v1/groups/${thread}/members/${random()}`, { method: "DELETE" }),
  );
  add("message.renameGroup random", () =>
    restAnswer(`/api/v1/groups/${random()}`, jsonRequest("PATCH", { name: "x" })),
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
      restAnswer(
        "/api/v1/reports",
        jsonRequest("POST", { targetType: type, targetId: id, reason: "spam" }),
      ),
    );
    add(`moderation.case ${type} random`, () =>
      restAnswer(`/api/v1/moderation/cases/${type}/${id}`, {}, admin),
    );
    add(`moderation.resolve ${type} random`, () =>
      restAnswer(
        `/api/v1/moderation/cases/${type}/${id}/resolutions`,
        jsonRequest("POST", { outcome: "dismissed", note: "n" }),
        admin,
      ),
    );
  }
  add("moderation.report post malformed", () =>
    restAnswer(
      "/api/v1/reports",
      jsonRequest("POST", { targetType: "post", targetId: malformed, reason: "spam" }),
    ),
  );
  add("moderation.report message foreign", () =>
    restAnswer(
      "/api/v1/reports",
      jsonRequest("POST", { targetType: "message", targetId: otherMessage, reason: "spam" }),
      third,
    ),
  );
  for (const [label, id] of [
    ["random", random()],
    ["malformed", malformed],
  ] as const) {
    add(`moderation.removePost ${label}`, () =>
      restAnswer(
        `/api/v1/moderation/posts/${id}/removals`,
        jsonRequest("POST", { reason: "r" }),
        admin,
      ),
    );
    add(`moderation.restorePost ${label}`, () =>
      restAnswer(`/api/v1/moderation/posts/${id}/restorations`, jsonRequest("POST", {}), admin),
    );
    add(`moderation.banUser ${label}`, () =>
      restAnswer(
        `/api/v1/moderation/users/${id}/bans`,
        jsonRequest("POST", { reason: "r" }),
        admin,
      ),
    );
    add(`moderation.setRole ${label}`, () =>
      restAnswer(
        `/api/v1/moderation/users/${id}/role-changes`,
        jsonRequest("POST", { role: "user" }),
        admin,
      ),
    );
  }
  add("moderation.appealPreview random", () =>
    restAnswer(`/api/v1/appeals/previews?postId=${random()}`),
  );
  add("moderation.appealReview random", () =>
    restAnswer(
      `/api/v1/appeals/${random()}/reviews`,
      jsonRequest("POST", { outcome: "upheld" }),
      admin,
    ),
  );
  add("moderation.queue cursor malformed", () =>
    restAnswer("/api/v1/moderation/cases?cursor=!!!", {}, admin),
  );
  add("moderation.auditLog cursor malformed", () =>
    restAnswer("/api/v1/moderation/actions?cursor=!!!", {}, admin),
  );
  add("moderation.suspendUser random", () =>
    restAnswer(
      `/api/v1/moderation/users/${random()}/suspensions`,
      jsonRequest("POST", { reason: "r", durationSeconds: 3600 }),
      admin,
    ),
  );
  add("moderation.unbanUser random", () =>
    restAnswer(`/api/v1/moderation/users/${random()}/unbans`, jsonRequest("POST", {}), admin),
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
  const videoServices = {
    videoUploads: createVideoUploads(ctx(viewer).db, stream, {
      dispatch: () => Promise.resolve(true),
    }),
  };
  add("video.status random", () =>
    restAnswer(`/api/v1/videos/${random()}`, {}, viewer, videoServices),
  );
  add("video.status malformed", () =>
    restAnswer(`/api/v1/videos/${malformed}`, {}, viewer, videoServices),
  );
  add("video.finish random", () =>
    restAnswer(`/api/v1/videos/${random()}/finish`, { method: "POST" }, viewer, videoServices),
  );
  add("video.finish malformed", () =>
    restAnswer(`/api/v1/videos/${malformed}/finish`, { method: "POST" }, viewer, videoServices),
  );
  add("video.cancel random", () =>
    restAnswer(`/api/v1/videos/${random()}`, { method: "DELETE" }, viewer, videoServices),
  );
  add("video.cancel malformed", () =>
    restAnswer(`/api/v1/videos/${malformed}`, { method: "DELETE" }, viewer, videoServices),
  );
});

afterAll(async () => {
  await truncateAll();
});

it("returns the expected outcome for every caller-chosen id without leaking database errors", async () => {
  const leaks =
    /\b(23503|23505|23514|22P02|22021)\b|violates .* constraint|duplicate key value|invalid input syntax/i;
  expect(cases.map(({ key }) => key).sort()).toEqual([...expected.keys()].sort());
  for (const { key, run } of cases) {
    let answer = "OK";
    try {
      await run();
    } catch (error) {
      // SAFETY: every refusal on this surface is an AppError, whose `code` is
      // a domain string and whose `message` is a string.
      const { code, message } = error as { code?: string; message?: string };
      answer = code ?? "UNKNOWN";
      expect(answer, `${key}: a raw 500 escaped`).not.toBe("INTERNAL_SERVER_ERROR");
      expect(message ?? "", `${key}: leaked a database error`).not.toMatch(leaks);
    }
    expect(answer, key).toBe(expected.get(key));
  }
});
