import { api } from "./testing/api.js";
import { auth, closeDb, db } from "./testing/runtime.js";
import { eq, sql } from "drizzle-orm";

import { post, user } from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { searchPosts, searchTypeahead, searchUsers } from "./search.js";
import { listNotifications } from "./notifications.js";
import {
  contextFor,
  createTestUser,
  seedPosts,
  sessionHeaders,
  truncateAll,
} from "./testing/harness.js";
import {
  followUser,
  rejectFollowRequest,
  cancelFollowRequest,
  unfollowUser,
} from "./follow-lifecycle.js";
import {
  listFollowRequests,
  acceptRequestAndReport,
  getProfileByUsername,
  listFollowers,
} from "./users.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function setPrivate(userId: string, isPrivate: boolean): Promise<void> {
  await db.update(user).set({ isPrivate }).where(eq(user.id, userId));
}

describe("account privacy (issue #328)", () => {
  it("private posts drop from the global feed for non-followers, but the author and followers still see them", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(alice.id, true);

    const [post] = await seedPosts(alice.id, 1);
    // Bob follows Alice (needs request + accept since Alice is private).
    await followUser(bob.context.db, bob.id, alice.id);
    const inbox = await listFollowRequests(alice.context.db, { viewerId: alice.id });
    expect(inbox.items.map((i) => i.id)).toContain(bob.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });

    const globalForCarol = await api.post.list(contextFor(carol), { feed: "global" });
    expect(globalForCarol.items.map((i) => i.id)).not.toContain(post.id);

    const globalForBob = await api.post.list(contextFor(bob), { feed: "global" });
    expect(globalForBob.items.map((i) => i.id)).toContain(post.id);

    const globalForAlice = await api.post.list(contextFor(alice), { feed: "global" });
    expect(globalForAlice.items.map((i) => i.id)).toContain(post.id);
  });

  it("following a private account creates a request, not an edge — accepting converts it", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);

    const res = await followUser(bob.context.db, bob.id, alice.id);
    expect(res.viewerIsFollowing).toBe(false);
    expect(res.requested).toBe(true);

    const profile = await getProfileByUsername(bob.context.db, {
      username: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(profile.viewerIsFollowing).toBe(false);
    expect(profile.hasRequested).toBe(true);

    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });

    const after = await getProfileByUsername(bob.context.db, {
      username: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(after.viewerIsFollowing).toBe(true);
    expect(after.hasRequested).toBe(false);
  });

  it("rejecting and cancelling remove the request without an edge", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(alice.id, true);

    await followUser(bob.context.db, bob.id, alice.id);
    await rejectFollowRequest(alice.context.db, alice.id, bob.id);
    const afterReject = await getProfileByUsername(bob.context.db, {
      username: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(afterReject.viewerIsFollowing).toBe(false);
    expect(afterReject.hasRequested).toBe(false);

    await followUser(carol.context.db, carol.id, alice.id);
    await cancelFollowRequest(carol.context.db, carol.id, alice.id);
    const afterCancel = await getProfileByUsername(carol.context.db, {
      username: alice.session.user.username!,
      viewerId: carol.id,
    });
    expect(afterCancel.hasRequested).toBe(false);
  });

  it("private graphs read as empty for non-followers", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(alice.id, true);

    // Bob follows Alice via request; Carol does not.
    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });

    const followersForCarol = await listFollowers(carol.context.db, {
      username: alice.session.user.username!,
      viewerId: carol.id,
    });
    expect(followersForCarol.items).toHaveLength(0);

    const followersForBob = await listFollowers(bob.context.db, {
      username: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(followersForBob.items.map((i) => i.id)).toContain(bob.id);
  });

  it("post.create inherits the account default and allows per-post override", async () => {
    const alice = await createTestUser();
    await setPrivate(alice.id, true);

    const implicit = await api.post.create(contextFor(alice), { content: "private by default" });
    const [implicitRow] = await db
      .select({ isPrivate: post.isPrivate })
      .from(post)
      .where(eq(post.id, implicit.id))
      .limit(1);
    expect(implicitRow?.isPrivate).toBe(true);

    const opened = await api.post.create(contextFor(alice), {
      content: "opened explicitly",
      isPrivate: false,
    });
    // A public post from a private account is still gated by the account —
    // the feed hides it from non-followers via the author flag.
    const bob = await createTestUser();
    const globalForBob = await api.post.list(contextFor(bob), { feed: "global" });
    expect(globalForBob.items.map((i) => i.id)).not.toContain(opened.id);
    expect(globalForBob.items.map((i) => i.id)).not.toContain(implicit.id);
  });

  it("per-post private hides from non-followers even when the account is public", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();

    const priv = await api.post.create(contextFor(alice), {
      content: "followers only",
      isPrivate: true,
    });

    const globalForBob = await api.post.list(contextFor(bob), { feed: "global" });
    expect(globalForBob.items.map((i) => i.id)).not.toContain(priv.id);

    const threadCall = api.post.thread(contextFor(bob), { postId: priv.id });
    await expect(threadCall).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("search excludes private posts but still surfaces private accounts for non-followers", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);
    const tag = `priv${Date.now().toString(36)}`;
    await api.post.create(contextFor(alice), { content: `hello #${tag}` });

    const posts = await searchPosts(db, { q: tag, viewerId: bob.id });
    expect(posts.items).toHaveLength(0);

    const users = await searchUsers(db, {
      q: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(users.items.map((i) => i.id)).toContain(alice.id);

    const typeahead = await searchTypeahead(db, {
      q: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(typeahead.users.map((i) => i.id)).toContain(alice.id);
  });

  it("notification reply previews redact a private replier's content while the row still surfaces", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);

    // Bob's post is public, so Alice (private) may reply to it; her reply
    // inherits her account default and is hidden from Bob in threads.
    const [parent] = await seedPosts(bob.id, 1);
    const reply = await api.post.create(contextFor(alice), {
      content: "secret reply",
      parentId: parent.id,
    });

    const page = await listNotifications(db, { viewerId: bob.id });
    expect(page.items.map((i) => i.postId)).toContain(reply.id);
    const row = page.items.find((i) => i.postId === reply.id)!;
    expect(row.type).toBe("reply");
    // The row surfaces — Bob should know someone replied — but the preview
    // must not leak the private text Bob cannot open.
    expect(row.postContent).toBeNull();
    expect(row.postAttachments).toEqual([]);
  });

  it("notification like previews do not redact the recipient's own post", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);
    const [target] = await seedPosts(bob.id, 1);

    // Alice likes Bob's public post: the notice previews Bob's own post,
    // which Bob may always see, so no redaction applies.
    await api.post.like(contextFor(alice), { postId: target.id });

    const page = await listNotifications(db, { viewerId: bob.id });
    const row = page.items.find((i) => i.type === "like");
    expect(row?.postId).toBe(target.id);
    expect(row?.postContent).toMatch(/^seed post 0 /);
  });

  it("accepting notifies the target they gained a follower, not the requester", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);

    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });

    // The edge is Bob → Alice, so Alice (the followed) gets the same `follow`
    // notice a public follow mints — actor Bob, recipient Alice.
    const forAlice = await listNotifications(db, { viewerId: alice.id });
    const followRow = forAlice.items.find((i) => i.type === "follow");
    expect(followRow?.actor?.id).toBe(bob.id);

    // Bob gets no backwards "{Alice} followed you" — Alice did not follow him.
    const forBob = await listNotifications(db, { viewerId: bob.id });
    expect(forBob.items.filter((i) => i.type === "follow")).toHaveLength(0);
  });

  it("re-following a private account while already following reports Following, not Requested", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);

    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });

    // A retry after a lost response, or a follow against a stale profile —
    // the edge is the terminal state, so the answer stays Following.
    const res = await followUser(bob.context.db, bob.id, alice.id);
    expect(res.viewerIsFollowing).toBe(true);
    expect(res.requested).toBe(false);
  });

  it("following after the target goes public clears the pre-existing request", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);

    // Bob requests while Alice is private; Alice toggles public before acting.
    await followUser(bob.context.db, bob.id, alice.id);
    await setPrivate(alice.id, false);

    const res = await followUser(bob.context.db, bob.id, alice.id);
    expect(res.viewerIsFollowing).toBe(true);
    expect(res.requested).toBe(false);

    // The edge stands and no orphaned request survives it: the inbox is empty
    // and the profile reads Following, not Requested.
    const inbox = await listFollowRequests(alice.context.db, { viewerId: alice.id });
    expect(inbox.items.map((i) => i.id)).not.toContain(bob.id);
    const profile = await getProfileByUsername(bob.context.db, {
      username: alice.session.user.username!,
      viewerId: bob.id,
    });
    expect(profile.viewerIsFollowing).toBe(true);
    expect(profile.hasRequested).toBe(false);
  });

  it("a text-filtered feed excludes private originals instead of surfacing a redacted oracle", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(alice.id, true);
    const tag = `oracle${Date.now().toString(36)}`;

    const post = await api.post.create(contextFor(alice), { content: `hidden words ${tag}` });

    // Bob follows Alice, so he can see and amplify the private post; Carol
    // follows Bob (public) but not Alice.
    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });
    await api.post.repost(contextFor(bob), { postId: post.id });
    await followUser(carol.context.db, carol.id, bob.id);

    // Unfiltered, Carol sees Bob's event redacted to the private treatment —
    // the repost is Bob's, the content is not Carol's to read.
    const unfiltered = await api.post.list(contextFor(carol), { feed: "global" });
    const redacted = unfiltered.items.find((i) => i.id === post.id && i.repostedBy);
    expect(redacted).toMatchObject({ unavailable: true, private: true });

    // Filtered by the hidden words, the event must vanish entirely — matching
    // the raw text while redacting the row would be a one-bit oracle.
    const filtered = await api.post.list(contextFor(carol), { feed: "global", q: tag });
    expect(filtered.items.map((i) => i.id)).not.toContain(post.id);
  });

  it("quotes and replies of a private post flag the embedded preview as private, not merely unavailable", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(alice.id, true);

    const target = await api.post.create(contextFor(alice), { content: "private original" });

    // Bob follows Alice so he can see and amplify the private post; Carol
    // follows Bob (public) but not Alice.
    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });
    const quote = await api.post.create(contextFor(bob), {
      content: "quoting",
      quotedPostId: target.id,
    });
    const reply = await api.post.create(contextFor(bob), {
      content: "replying",
      parentId: target.id,
    });

    const asCarol = await api.post.list(contextFor(carol), { feed: "global" });
    const quoteRow = asCarol.items.find((i) => i.id === quote.id);
    expect(quoteRow).toMatchObject({ quotedPostId: target.id, quoted: null, quotedPrivate: true });
    // Replies never surface in the top-level global feed — read the reply list
    // under the private parent to see its parent flags.
    const replies = await api.post.list(contextFor(carol), { parentId: target.id });
    const replyRow = replies.items.find((i) => i.id === reply.id);
    expect(replyRow).toMatchObject({ parentId: target.id, parent: null, parentPrivate: true });
    const thread = await api.post.thread(contextFor(carol), { postId: reply.id });
    // Carol can open Bob's public reply — Bob is public — but its parent
    // preview must flag private rather than merely null.
    expect(thread.post.parentPrivate).toBe(true);
    expect(thread.post.parent).toBeNull();
  });

  it("likes and reposts on private posts stay removable after unfollowing", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    await setPrivate(alice.id, true);
    const [target] = await seedPosts(alice.id, 1);

    await followUser(bob.context.db, bob.id, alice.id);
    await acceptRequestAndReport(alice.context.db, { requesterId: bob.id, targetId: alice.id });
    await api.post.like(contextFor(bob), { postId: target.id });
    await api.post.repost(contextFor(bob), { postId: target.id });

    // The author's remaining interactions must not become a count oracle for Bob.
    await api.post.like(contextFor(alice), { postId: target.id });
    await api.post.repost(contextFor(alice), { postId: target.id });

    // Bob unfollows: the post hides from him, but his own rows must not strand.
    await unfollowUser(bob.context.db, bob.id, alice.id);

    const unliked = await api.post.unlike(contextFor(bob), { postId: target.id });
    expect(unliked.viewerHasLiked).toBe(false);
    const unreposted = await api.post.unrepost(contextFor(bob), { postId: target.id });
    expect(unreposted.viewerHasReposted).toBe(false);
    expect(unliked.likeCount).toBe(0);
    expect(unreposted.repostCount).toBe(0);
    for (const postId of [target.id, crypto.randomUUID()]) {
      await expect(api.post.unlike(contextFor(bob), { postId })).resolves.toEqual({
        postId,
        viewerHasLiked: false,
        likeCount: 0,
      });
      await expect(api.post.unrepost(contextFor(bob), { postId })).resolves.toEqual({
        postId,
        viewerHasReposted: false,
        repostCount: 0,
      });
    }
    const thread = await api.post.thread(contextFor(alice), { postId: target.id });
    expect(thread.post.likeCount).toBe(1);
    expect(thread.post.repostCount).toBe(1);
  });

  it("your own followers list shows private followers you have not followed back", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    await setPrivate(bob.id, true);
    // Alice stays public so Bob can follow her directly.

    await followUser(bob.context.db, bob.id, alice.id);

    const own = await listFollowers(alice.context.db, {
      username: alice.session.user.username!,
      viewerId: alice.id,
    });
    expect(own.items.map((i) => i.id)).toContain(bob.id);

    // A third party who does not follow Bob still cannot enumerate him.
    const forCarol = await listFollowers(carol.context.db, {
      username: alice.session.user.username!,
      viewerId: carol.id,
    });
    expect(forCarol.items.map((i) => i.id)).not.toContain(bob.id);
  });
});

/**
 * The REAL privacy switch: Better Auth's `updateUser`, not a local helper.
 * The switch is one `UPDATE "user" SET is_private` whose row lock is the same
 * lock every relationship transaction takes first.
 *
 * Each round holds the switch inside an AFTER UPDATE trigger (so its row lock
 * is held and its transaction is in flight), starts a follow, then lets both
 * finish. The follow must wait behind the switch and create a request, never
 * an edge: a private account gained no unapproved follower.
 */
describe("updateUser racing follow", () => {
  const GATE = 918_273;
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  let target: Awaited<ReturnType<typeof createTestUser>>;
  let follower: Awaited<ReturnType<typeof createTestUser>>;
  type Gate = {
    query(text: string, params?: unknown[]): Promise<{ rowCount: number | null }>;
    release(): void;
  };
  let gate: Gate;

  async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
    for (let attempt = 0; attempt < 2_000; attempt += 1) {
      if (await check()) return;
      await sleep(5);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  // Both look only at this file's database: other files run beside it.
  async function switching(): Promise<boolean> {
    const result = await db.execute(
      sql`select 1 from pg_locks where locktype = 'advisory' and not granted
        and database = (select oid from pg_database where datname = current_database())`,
    );
    return result.rows.length > 0;
  }

  async function followBlocked(): Promise<boolean> {
    const result = await db.execute(
      sql`select 1 from pg_stat_activity where datname = current_database()
        and wait_event_type = 'Lock' and wait_event <> 'advisory'`,
    );
    return result.rows.length > 0;
  }

  async function followState(): Promise<{ edge: boolean; request: number; isPrivate: boolean }> {
    const [edge, request, userRow] = await Promise.all([
      db.execute(
        sql`select 1 from follow where follower_id = ${follower.id} and following_id = ${target.id}`,
      ),
      db.execute<{ count: number }>(
        sql`select count(*)::int as count from follow_request where requester_id = ${follower.id} and target_id = ${target.id}`,
      ),
      db.execute<{ is_private: boolean }>(
        sql`select is_private from "user" where id = ${target.id}`,
      ),
    ]);
    return {
      edge: edge.rows.length === 1,
      request: request.rows[0].count,
      isPrivate: userRow.rows[0].is_private,
    };
  }

  async function resetPair(): Promise<void> {
    await setPrivate(target.id, false);
    await db.execute(
      sql`delete from follow where follower_id = ${follower.id} and following_id = ${target.id}`,
    );
    await db.execute(
      sql`delete from follow_request where requester_id = ${follower.id} and target_id = ${target.id}`,
    );
  }

  beforeAll(async () => {
    target = await createTestUser();
    follower = await createTestUser();

    // AFTER UPDATE: the row lock is already held while the trigger waits, so a
    // follow that starts now genuinely blocks behind the switch.
    await db.execute(
      sql.raw(`create function gate_privacy() returns trigger
      language plpgsql as $$ begin perform pg_advisory_xact_lock(${GATE}); return NEW; end $$`),
    );
    await db.execute(sql`create trigger gate_privacy after update of is_private on "user"
      for each row when (old.is_private is distinct from new.is_private)
      execute function gate_privacy()`);

    // SAFETY: drizzle's node-postgres handle keeps its pool on `$client`; the
    // schema-derived type omits it (as in `runClientSql`).
    gate = await (db as typeof db & { $client: { connect(): Promise<Gate> } }).$client.connect();
  });
  afterAll(async () => {
    gate.release();
    await db.execute(sql`drop trigger gate_privacy on "user"`);
    await db.execute(sql`drop function gate_privacy()`);
  });

  it("serializes updateUser against follow, so a private switch never gains an unapproved follower", async () => {
    const headers = sessionHeaders(target);
    for (let round = 0; round < 100; round += 1) {
      await resetPair();

      await gate.query("begin");
      await gate.query("select pg_advisory_xact_lock($1)", [GATE]);
      try {
        // The real app path: Better Auth writes isPrivate.
        // SAFETY: `isPrivate` is a declared additional field; the generated
        // client body type lists only Better Auth's own user columns.
        const switchResult = auth.api.updateUser({
          body: { isPrivate: true },
          headers,
        } as Parameters<typeof auth.api.updateUser>[0]);
        await waitFor(switching, "the privacy update to hold its row lock");

        const followResult = followUser(db, follower.id, target.id);
        await waitFor(followBlocked, "the follow to wait behind the switch");
        await gate.query("commit");

        await switchResult;
        const result = await followResult;
        const state = await followState();

        expect(state.isPrivate, `round ${round}`).toBe(true);
        expect(result, `round ${round}`).toEqual({
          userId: target.id,
          followerCount: 0,
          viewerIsFollowing: false,
          requested: true,
        });
        expect(state.edge, `round ${round}`).toBe(false);
        expect(state.request, `round ${round}`).toBe(1);
      } finally {
        // Nothing to do after the commit above; a failure before it must still open the gate.
        await gate.query("rollback");
      }
    }
  }, 120_000);

  it("leaves one coherent state when updateUser and follow start together", async () => {
    const headers = sessionHeaders(target);
    for (let round = 0; round < 100; round += 1) {
      await resetPair();

      const [, result] = await Promise.all([
        // SAFETY: same additional field as above.
        auth.api.updateUser({ body: { isPrivate: true }, headers } as Parameters<
          typeof auth.api.updateUser
        >[0]),
        followUser(db, follower.id, target.id),
      ]);
      const state = await followState();

      // Neither outcome is mixed: an approved edge or a pending request, never
      // both, and never an edge the follow did not report.
      expect(state.edge && state.request > 0, `round ${round}`).toBe(false);
      expect(result.viewerIsFollowing, `round ${round}`).toBe(state.edge);
    }
  }, 120_000);
});
