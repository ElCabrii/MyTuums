import { call } from "@orpc/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import { contextFor, createTestUser, seedPosts, truncateAll } from "./testing/harness.js";
import { closeDb } from "./testing/runtime.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

describe("messaging and notification projections", () => {
  it("never carry the other account's email address, as a value or as an email / emailVerified key", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const aliceEmail = alice.session.user.email;
    const bobEmail = bob.session.user.email;

    // A pending request from Alice, accepted by Bob into a conversation.
    const sent = await call(
      appRouter.message.send,
      { recipientId: bob.id, body: "hello" },
      { context: contextFor(alice) },
    );
    const bobRequests = await call(appRouter.message.requests, {}, { context: contextFor(bob) });
    await call(
      appRouter.message.accept,
      { conversationId: sent.conversationId },
      { context: contextFor(bob) },
    );
    await call(
      appRouter.message.send,
      { recipientId: alice.id, body: "hi back" },
      { context: contextFor(bob) },
    );

    // A notification Bob causes for Alice by liking her post.
    const [alicePost] = await seedPosts(alice.id, 1);
    await call(appRouter.post.like, { postId: alicePost.id }, { context: contextFor(bob) });

    const results = {
      bobRequests,
      bobConversations: await call(
        appRouter.message.conversations,
        {},
        { context: contextFor(bob) },
      ),
      bobThread: await call(
        appRouter.message.thread,
        { conversationId: sent.conversationId },
        { context: contextFor(bob) },
      ),
      aliceConversations: await call(
        appRouter.message.conversations,
        {},
        { context: contextFor(alice) },
      ),
      aliceThread: await call(
        appRouter.message.thread,
        { conversationId: sent.conversationId },
        { context: contextFor(alice) },
      ),
      aliceNotifications: await call(
        appRouter.notification.list,
        { limit: 20 },
        { context: contextFor(alice) },
      ),
    };

    // The fixtures must actually describe the other account, or the absence
    // assertions below would pass on empty results.
    expect(bobRequests.items).toHaveLength(1);
    expect(results.aliceNotifications.items[0]).toMatchObject({ actor: { id: bob.id } });

    for (const [procedure, result] of Object.entries(results)) {
      const serialized = JSON.stringify(result);
      expect(serialized, procedure).not.toContain(aliceEmail);
      expect(serialized, procedure).not.toContain(bobEmail);
      // JSON keys at any depth: a nested `email` cannot hide inside a card.
      expect(serialized, procedure).not.toMatch(/"email(Verified)?":/);
    }
  });
});
