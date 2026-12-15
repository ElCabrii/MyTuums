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
  type TestUser,
} from "./testing/harness.js";
import { formRequest, jsonRequest, restRequest } from "./testing/rest.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** NUL in the middle, where trimming cannot hide it. */
const NUL_TEXT = "hello\u0000world";

/** A write the HTTP boundary refuses for carrying U+0000, with the shared sentence. */
async function refusesNul(path: string, init: RequestInit, caller?: TestUser) {
  const response = await restRequest(path, init, caller);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { code: "BAD_REQUEST", message: NULL_CHARACTER_MESSAGE },
  });
}

/**
 * Postgres cannot store U+0000 in a text column. Every free-text input people
 * write must refuse it with a clear BAD_REQUEST before the database sees it;
 * search queries are the deliberate exception and answer "no matches".
 */
describe("the NUL character in free text", () => {
  it("is refused by post.create and post.edit", async () => {
    const author = await createTestUser();
    await refusesNul("/api/v1/posts", formRequest({ content: NUL_TEXT }), author);

    const post = await api.post.create(contextFor(author), { content: "clean words" });
    await refusesNul(
      `/api/v1/posts/${post.id}`,
      jsonRequest("PATCH", { content: NUL_TEXT }),
      author,
    );
  });

  it("is refused by message.send and both group-name writes", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await refusesNul(
      "/api/v1/messages",
      formRequest({ recipientId: recipient.id, body: NUL_TEXT }),
      sender,
    );
    await refusesNul(
      "/api/v1/groups",
      jsonRequest("POST", { name: NUL_TEXT, recipientIds: [recipient.id] }),
      sender,
    );

    const group = await api.message.createGroup(contextFor(sender), {
      name: "Clean group",
      recipientIds: [recipient.id],
    });
    await refusesNul(
      `/api/v1/groups/${group.conversationId}`,
      jsonRequest("PATCH", { name: NUL_TEXT }),
      sender,
    );
  });

  it("is refused by the appeal reason and every moderator reason or note", async () => {
    await refusesNul("/api/v1/appeals", jsonRequest("POST", { reason: NUL_TEXT }));

    const moderatorAccount = await createTestUser();
    await setUserRole(moderatorAccount.id, "moderator");
    const moderator = await freshSessionFor(moderatorAccount);

    await refusesNul(
      `/api/v1/moderation/posts/${randomUUID()}/removals`,
      jsonRequest("POST", { reason: NUL_TEXT }),
      moderator,
    );
    await refusesNul(
      `/api/v1/moderation/cases/post/${randomUUID()}/resolutions`,
      jsonRequest("POST", { outcome: "dismissed", note: NUL_TEXT }),
      moderator,
    );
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
