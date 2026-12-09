import { call } from "@orpc/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appRouter } from "./router.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";
import { upsertGames } from "./games-sync.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "./games.js";
import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";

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

describe("every group's main read projection", () => {
  it("carries no account's email except `me`, which may carry the caller's own", async () => {
    const alice = await createTestUser({ name: "Alice One" });
    const bob = await createTestUser({ name: "Bob Two" });
    const carol = await createTestUser({ name: "Carol Three" });
    const dave = await createTestUser({ name: "Dave Four" });
    const erin = await createTestUser({ name: "Erin Five" });
    const staffAccount = await createTestUser({ name: "Staff Six" });
    await setUserRole(staffAccount.id, "staff");
    const staff = await freshSessionFor(staffAccount);

    await upsertGames(
      db,
      [
        {
          igdbId: 9001,
          slug: "privacy-game",
          hashtagKey: "privacygame",
          name: "Privacy Game",
          summary: null,
          coverMediaPath: null,
          coverImageId: null,
          firstReleaseYear: 2020,
          firstReleaseDate: null,
          hypeCount: 0,
          genres: [],
          platforms: [],
          popularityRank: 1,
        },
      ],
      new Date("2026-09-04T00:00:00.000Z"),
    );

    // Relationships, content and moderation state, so each read below has a
    // populated answer rather than passing on an empty object.
    await call(appRouter.user.follow, { userId: bob.id }, { context: contextFor(alice) });
    await call(appRouter.user.follow, { userId: alice.id }, { context: contextFor(bob) });
    const [alicePost] = await seedPosts(alice.id, 1);
    const [carolPost] = await seedPosts(carol.id, 1);
    const [bobPost] = await seedPosts(bob.id, 1);
    await call(appRouter.post.like, { postId: alicePost.id }, { context: contextFor(bob) });
    await setGameFavorite(db, "privacy-game", alice.id, true);

    const direct = await call(
      appRouter.message.send,
      { recipientId: alice.id, body: "direct" },
      { context: contextFor(bob) },
    );
    await call(
      appRouter.message.send,
      { recipientId: alice.id, body: "request" },
      { context: contextFor(carol) },
    );
    await call(appRouter.moderation.block, { userId: dave.id }, { context: contextFor(alice) });
    await call(
      appRouter.moderation.report,
      {
        targetType: "post",
        targetId: carolPost.id,
        reason: "spam",
      },
      { context: contextFor(bob) },
    );
    // A second case for the moderator to act on: the audit row exists while
    // the reported post above stays open in the queue.
    await call(
      appRouter.moderation.removePost,
      { postId: bobPost.id, reason: "test removal" },
      { context: contextFor(staff) },
    );
    // A pending follow request for a private account.
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, erin.id));
    await call(appRouter.user.follow, { userId: erin.id }, { context: contextFor(carol) });

    const emails = [alice, bob, carol, dave, erin, staffAccount].map(
      (account) => account.session.user.email,
    );

    const results = {
      "post.list": await call(
        appRouter.post.list,
        { feed: "global" },
        { context: contextFor(alice) },
      ),
      "post.thread": await call(
        appRouter.post.thread,
        { postId: alicePost.id },
        { context: contextFor(alice) },
      ),
      "user.byUsername": await call(
        appRouter.user.byUsername,
        { username: bob.session.user.username! },
        { context: contextFor(alice) },
      ),
      "user.followers": await call(
        appRouter.user.followers,
        { username: alice.session.user.username! },
        { context: contextFor(alice) },
      ),
      "user.following": await call(
        appRouter.user.following,
        { username: alice.session.user.username! },
        { context: contextFor(alice) },
      ),
      "user.followRequest.list": await call(
        appRouter.user.followRequest.list,
        {},
        { context: contextFor(erin) },
      ),
      "game.list": await listGames(db, { sort: "popularity", limit: 20 }),
      "game.bySlug": (await getGameBySlug(db, {
        slug: "privacy-game",
        locale: "en",
        viewerId: alice.id,
      }))!,
      "game.favorites": await listGameFavorites(db, {
        username: alice.session.user.username!,
        viewerId: alice.id,
      }),
      "search.typeahead": await call(
        appRouter.search.typeahead,
        { q: bob.session.user.username! },
        { context: contextFor(alice) },
      ),
      "search.users": await call(
        appRouter.search.users,
        { q: bob.session.user.username! },
        { context: contextFor(alice) },
      ),
      "search.posts": await call(
        appRouter.search.posts,
        { q: "seed post" },
        { context: contextFor(alice) },
      ),
      "notification.list": await call(
        appRouter.notification.list,
        {},
        { context: contextFor(alice) },
      ),
      "notification.unreadCount": await call(
        appRouter.notification.unreadCount,
        {},
        { context: contextFor(alice) },
      ),
      "push.status": await call(appRouter.push.status, {}, { context: contextFor(alice) }),
      "message.conversations": await call(
        appRouter.message.conversations,
        {},
        { context: contextFor(alice) },
      ),
      "message.requests": await call(
        appRouter.message.requests,
        {},
        { context: contextFor(alice) },
      ),
      "message.thread": await call(
        appRouter.message.thread,
        { conversationId: direct.conversationId },
        { context: contextFor(alice) },
      ),
      "message.unreadCount": await call(
        appRouter.message.unreadCount,
        {},
        { context: contextFor(alice) },
      ),
      "message.conversationWith": await call(
        appRouter.message.conversationWith,
        { userId: bob.id },
        { context: contextFor(alice) },
      ),
      "moderation.queue": await call(
        appRouter.moderation.queue,
        {},
        { context: contextFor(staff) },
      ),
      "moderation.case": await call(
        appRouter.moderation.case,
        { targetType: "post", targetId: carolPost.id },
        { context: contextFor(staff) },
      ),
      "moderation.team": await call(appRouter.moderation.team, {}, { context: contextFor(staff) }),
      "moderation.searchUsers": await call(
        appRouter.moderation.searchUsers,
        { q: bob.session.user.username! },
        { context: contextFor(staff) },
      ),
      "moderation.auditLog": await call(
        appRouter.moderation.auditLog,
        {},
        { context: contextFor(staff) },
      ),
      "moderation.listBlocked": await call(
        appRouter.moderation.listBlocked,
        {},
        { context: contextFor(alice) },
      ),
    };

    // The fixtures describe other people, or the absence assertions below
    // would pass on empty answers.
    expect(results["post.list"].items.length).toBeGreaterThan(0);
    expect(results["post.thread"].post.id).toBe(alicePost.id);
    expect(results["user.byUsername"].id).toBe(bob.id);
    expect(results["user.followers"].items.length).toBeGreaterThan(0);
    expect(results["user.following"].items.length).toBeGreaterThan(0);
    expect(results["user.followRequest.list"].items.length).toBeGreaterThan(0);
    expect(results["game.list"].items.length).toBeGreaterThan(0);
    expect(results["game.bySlug"].slug).toBe("privacy-game");
    expect(results["game.favorites"].items.length).toBeGreaterThan(0);
    expect(results["search.typeahead"].users.length).toBeGreaterThan(0);
    expect(results["search.users"].items.length).toBeGreaterThan(0);
    expect(results["search.posts"].items.length).toBeGreaterThan(0);
    expect(results["notification.list"].items.length).toBeGreaterThan(0);
    expect(results["message.conversations"].items.length).toBeGreaterThan(0);
    expect(results["message.requests"].items.length).toBeGreaterThan(0);
    expect(results["message.thread"].items.length).toBeGreaterThan(0);
    expect(results["moderation.queue"].items.length).toBeGreaterThan(0);
    expect(results["moderation.team"].items.length).toBeGreaterThan(0);
    expect(results["moderation.searchUsers"].items.length).toBeGreaterThan(0);
    expect(results["moderation.auditLog"].items.length).toBeGreaterThan(0);
    expect(results["moderation.listBlocked"].items.length).toBeGreaterThan(0);

    for (const [procedure, result] of Object.entries(results)) {
      const serialized = JSON.stringify(result);
      for (const email of emails) {
        expect(serialized, `${procedure} must not carry ${email}`).not.toContain(email);
      }
      expect(serialized, procedure).not.toMatch(/"email(Verified)?":/);
    }

    // The one deliberate exception: `me` is the caller's own record, and its
    // email is the point (see router.int.test.ts).
    const me = await call(appRouter.me, undefined, { context: contextFor(alice) });
    expect(me.email).toBe(alice.session.user.email);
    const serializedMe = JSON.stringify(me);
    for (const email of emails.filter((email) => email !== alice.session.user.email)) {
      expect(serializedMe).not.toContain(email);
    }
  });
});
