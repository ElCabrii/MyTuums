import { api } from "./testing/api.js";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { closeDb, db } from "./testing/runtime.js";
import { listGames } from "./games.js";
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
      api.post.create(contextFor(author), { content: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const post = await api.post.create(contextFor(author), { content: "clean words" });
    await expect(
      api.post.edit(contextFor(author), { postId: post.id, content: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });
  });

  it("is refused by message.send and both group-name writes", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await expect(
      api.message.send(contextFor(sender), { recipientId: recipient.id, body: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    await expect(
      api.message.createGroup(contextFor(sender), { name: NUL_TEXT, recipientIds: [recipient.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const group = await api.message.createGroup(contextFor(sender), { name: "Clean group", recipientIds: [recipient.id] });
    await expect(
      api.message.renameGroup(contextFor(sender), { conversationId: group.conversationId, name: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });
  });

  it("is refused by the appeal reason and every moderator reason or note", async () => {
    await expect(
      api.moderation.appealOpen(anonContext, { reason: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "moderator");
    const moderator = await freshSessionFor(moderatorAccount);

    await expect(
      api.moderation.removePost(contextFor(moderator), { postId: randomUUID(), reason: NUL_TEXT }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE });

    await expect(
      api.moderation.resolve(contextFor(moderator), { targetType: "post", targetId: randomUUID(), outcome: "dismissed", note: NUL_TEXT }),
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
      api.post.list(contextFor(viewer), { q: query }),
    ).resolves.toMatchObject({ items: [], nextCursor: null });
    await expect(listGames(db, { sort: "popularity", q: query, limit: 20 })).resolves.toEqual({
      items: [],
      nextCursor: null,
    });

    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "staff");
    const moderator = await freshSessionFor(moderatorAccount);
    await expect(
      api.moderation.searchUsers(contextFor(moderator), { q: query }),
    ).resolves.toEqual({ items: [] });
  });

  it("answers post.list filters with no matches instead of an error", async () => {
    const viewer = await createTestUser();
    const empty = { items: [], nextCursor: null };
    for (const input of [{ authorId: NUL_TEXT }, { gameSlug: NUL_TEXT }]) {
      await expect(
        api.post.list(contextFor(viewer), input),
      ).resolves.toMatchObject(empty);
    }
    await expect(
      api.post.list(anonContext, { parentId: randomUUID(), authorId: NUL_TEXT }),
    ).resolves.toMatchObject(empty);
  });
});
