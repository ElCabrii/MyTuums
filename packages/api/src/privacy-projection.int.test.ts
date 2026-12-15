import { api } from "./testing/api.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchPosts, searchTypeahead, searchUsers } from "./search.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserRole,
  truncateAll,
} from "./testing/harness.js";
import { closeDb, db } from "./testing/runtime.js";
import { restRequest } from "./testing/rest.js";
import { upsertGames } from "./games-sync.js";
import { getGameBySlug, listGameFavorites, listGames, setGameFavorite } from "./games.js";
import { listNotifications, unreadNotificationCount } from "./notifications.js";
import { pushStatus } from "./push.js";
import { user } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { followUser } from "./follow-lifecycle.js";
import { getProfileByUsername, listFollowers, listFollowing, listFollowRequests } from "./users.js";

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
    const sent = await api.message.send(contextFor(alice), { recipientId: bob.id, body: "hello" });
    const bobRequests = await api.message.requests(contextFor(bob));
    await api.message.accept(contextFor(bob), { conversationId: sent.conversationId });
    await api.message.send(contextFor(bob), { recipientId: alice.id, body: "hi back" });

    // A notification Bob causes for Alice by liking her post.
    const [alicePost] = await seedPosts(alice.id, 1);
    await api.post.like(contextFor(bob), { postId: alicePost.id });

    const results = {
      bobRequests,
      bobConversations: await api.message.conversations(contextFor(bob)),
      bobThread: await api.message.thread(contextFor(bob), { conversationId: sent.conversationId }),
      aliceConversations: await api.message.conversations(contextFor(alice)),
      aliceThread: await api.message.thread(contextFor(alice), {
        conversationId: sent.conversationId,
      }),
      aliceNotifications: await listNotifications(db, { viewerId: alice.id, limit: 20 }),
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
    await followUser(alice.context.db, alice.id, bob.id);
    await followUser(bob.context.db, bob.id, alice.id);
    const [alicePost] = await seedPosts(alice.id, 1);
    const [carolPost] = await seedPosts(carol.id, 1);
    const [bobPost] = await seedPosts(bob.id, 1);
    await api.post.like(contextFor(bob), { postId: alicePost.id });
    await setGameFavorite(db, "privacy-game", alice.id, true);

    const direct = await api.message.send(contextFor(bob), {
      recipientId: alice.id,
      body: "direct",
    });
    await api.message.send(contextFor(carol), { recipientId: alice.id, body: "request" });
    await api.moderation.block(contextFor(alice), { userId: dave.id });
    await api.moderation.report(contextFor(bob), {
      targetType: "post",
      targetId: carolPost.id,
      reason: "spam",
    });
    // A second case for the moderator to act on: the audit row exists while
    // the reported post above stays open in the queue.
    await api.moderation.removePost(contextFor(staff), {
      postId: bobPost.id,
      reason: "test removal",
    });
    // A pending follow request for a private account.
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, erin.id));
    await followUser(carol.context.db, carol.id, erin.id);

    const emails = [alice, bob, carol, dave, erin, staffAccount].map(
      (account) => account.session.user.email,
    );

    const results = {
      "post.list": await api.post.list(contextFor(alice), { feed: "global" }),
      "post.thread": await api.post.thread(contextFor(alice), { postId: alicePost.id }),
      "user.byUsername": await getProfileByUsername(alice.context.db, {
        username: bob.session.user.username!,
        viewerId: alice.id,
      }),
      "user.followers": await listFollowers(alice.context.db, {
        username: alice.session.user.username!,
        viewerId: alice.id,
      }),
      "user.following": await listFollowing(alice.context.db, {
        username: alice.session.user.username!,
        viewerId: alice.id,
      }),
      "user.followRequest.list": await listFollowRequests(erin.context.db, { viewerId: erin.id }),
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
      "search.typeahead": await searchTypeahead(db, {
        q: bob.session.user.username!,
        viewerId: alice.id,
      }),
      "search.users": await searchUsers(db, {
        q: bob.session.user.username!,
        viewerId: alice.id,
      }),
      "search.posts": await searchPosts(db, { q: "seed post", viewerId: alice.id }),
      "notification.list": await listNotifications(db, { viewerId: alice.id }),
      "notification.unreadCount": await unreadNotificationCount(db, alice.id),
      "push.status": await pushStatus(db, {
        viewerId: alice.id,
        sessionId: alice.session.session.id,
        publicKey: null,
      }),
      "message.conversations": await api.message.conversations(contextFor(alice)),
      "message.requests": await api.message.requests(contextFor(alice)),
      "message.thread": await api.message.thread(contextFor(alice), {
        conversationId: direct.conversationId,
      }),
      "message.unreadCount": await api.message.unreadCount(contextFor(alice)),
      "message.conversationWith": await api.message.conversationWith(contextFor(alice), {
        userId: bob.id,
      }),
      "moderation.queue": await api.moderation.queue(contextFor(staff)),
      "moderation.case": await api.moderation.case(contextFor(staff), {
        targetType: "post",
        targetId: carolPost.id,
      }),
      "moderation.team": await api.moderation.team(contextFor(staff)),
      "moderation.searchUsers": await api.moderation.searchUsers(contextFor(staff), {
        q: bob.session.user.username!,
      }),
      "moderation.auditLog": await api.moderation.auditLog(contextFor(staff)),
      "moderation.listBlocked": await api.moderation.listBlocked(contextFor(alice)),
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

    // The one deliberate exception: `/api/v1/me` is the caller's own record,
    // and its email is the point (see rest/rest-users.int.test.ts).
    const meResponse = await restRequest("/api/v1/me", {}, alice);
    expect(meResponse.status).toBe(200);
    // SAFETY: the route's 200 body is the caller's own session user.
    const me = (await meResponse.json()) as { email: string };
    expect(me.email).toBe(alice.session.user.email);
    const serializedMe = JSON.stringify(me);
    for (const email of emails.filter((email) => email !== alice.session.user.email)) {
      expect(serializedMe).not.toContain(email);
    }
  });
});
