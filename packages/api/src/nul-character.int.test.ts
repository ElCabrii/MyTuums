import { randomUUID } from "node:crypto";
import { call } from "@orpc/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { closeDb, db } from "./testing/runtime.js";
import { listGames } from "./games.js";
import { appRouter } from "./router.js";
import { searchPosts, searchTypeahead, searchUsers } from "./search.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** NUL in the middle, where trimming cannot hide it. */
const NUL_TEXT = "hello\u0000world";

/**
 * Postgres cannot store U+0000 in a text column. Every free-text input people
 * write must refuse it with a clear BAD_REQUEST before the database sees it;
 * search queries are the deliberate exception and answer "no matches".
 */
describe("the NUL character in free text", () => {
  it("is refused by post.create and post.edit", async () => {
    const author = await createTestUser();
    await expect(
      call(appRouter.post.create, { content: NUL_TEXT }, { context: contextFor(author) }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const post = await call(
      appRouter.post.create,
      { content: "clean words" },
      { context: contextFor(author) },
    );
    await expect(
      call(
        appRouter.post.edit,
        { postId: post.id, content: NUL_TEXT },
        { context: contextFor(author) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });
  });

  it("is refused by message.send and both group-name writes", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await expect(
      call(
        appRouter.message.send,
        { recipientId: recipient.id, body: NUL_TEXT },
        { context: contextFor(sender) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    await expect(
      call(
        appRouter.message.createGroup,
        { name: NUL_TEXT, recipientIds: [recipient.id] },
        { context: contextFor(sender) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const group = await call(
      appRouter.message.createGroup,
      { name: "Clean group", recipientIds: [recipient.id] },
      { context: contextFor(sender) },
    );
    await expect(
      call(
        appRouter.message.renameGroup,
        { conversationId: group.conversationId, name: NUL_TEXT },
        { context: contextFor(sender) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });
  });

  it("is refused by the appeal reason and every moderator reason or note", async () => {
    await expect(
      call(appRouter.moderation.appealOpen, { reason: NUL_TEXT }, { context: anonContext }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "moderator");
    const moderator = await freshSessionFor(moderatorAccount);

    await expect(
      call(
        appRouter.moderation.removePost,
        { postId: randomUUID(), reason: NUL_TEXT },
        { context: contextFor(moderator) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    await expect(
      call(
        appRouter.moderation.resolve,
        { targetType: "post", targetId: randomUUID(), outcome: "dismissed", note: NUL_TEXT },
        { context: contextFor(moderator) },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });
  });

  it("answers search queries with no matches instead of an error", async () => {
    const viewer = await createTestUser();
    const query = "seed\u0000post";

    await expect(searchTypeahead(db, { q: query, viewerId: viewer.id })).resolves.toEqual({
      users: [],
      games: [],
      posts: [],
    });
    await expect(searchUsers(db, { q: query, viewerId: viewer.id })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
    await expect(searchPosts(db, { q: query, viewerId: viewer.id })).resolves.toEqual({
      items: [],
      nextCursor: null,
      gameMentions: {},
    });
    await expect(
      call(appRouter.post.list, { q: query }, { context: contextFor(viewer) }),
    ).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(listGames(db, { sort: "popularity", q: query, limit: 20 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });

    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "staff");
    const moderator = await freshSessionFor(moderatorAccount);
    await expect(
      call(appRouter.moderation.searchUsers, { q: query }, { context: contextFor(moderator) }),
    ).resolves.toEqual({ items: [] });
  });

  it("answers post.list filters with no matches instead of an error", async () => {
    const viewer = await createTestUser();
    const empty = { items: [], nextCursor: null };
    for (const input of [{ authorId: NUL_TEXT }, { gameSlug: NUL_TEXT }]) {
      await expect(
        call(appRouter.post.list, input, { context: contextFor(viewer) }),
      ).resolves.toMatchObject(empty);
    }
    await expect(
      call(
        appRouter.post.list,
        { parentId: randomUUID(), authorId: NUL_TEXT },
        { context: anonContext },
      ),
    ).resolves.toMatchObject(empty);
  });
});
