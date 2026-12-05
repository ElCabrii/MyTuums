import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { copyD1ToPg } from "@my-tuums/db/pg/copy";
import {
  createCopierTestDatabase,
  copyTestUrl,
  createD1SourceFile,
} from "@my-tuums/db/pg/copy/testing";
import type { PgTestDatabase } from "@my-tuums/db/pg/testing";
import { getProfileByUsername } from "./users.js";
import { listPosts, getThread } from "./posts.js";
import { listConversations } from "./messages.js";
import { getModerationCase } from "./moderation-queue.js";

/**
 * The API's Postgres procedures read a database the copy tool filled from D1.
 * The fixture is small but real: a profile, a feed, a thread, a conversation
 * and a moderation case, all with the values D1 held.
 */

const BASE = Date.UTC(2026, 1, 2, 9, 0, 0);
const at = (offset: number) => BASE + offset;

let target: PgTestDatabase;
let database: PgDatabase;
let directory = "";

beforeAll(async () => {
  target = await createCopierTestDatabase();
  directory = await mkdtemp(join(tmpdir(), "mytuums-copy-api-"));
  const path = join(directory, "d1.sqlite");
  const source = createD1SourceFile(path);
  source.exec(`
    insert into "user" (id, name, email, email_verified, username, display_username, role, bio,
      is_private, created_at, updated_at)
    values
      ('u-alice', 'Alice 🎧', 'alice@example.test', 1, 'alice', 'alice', null, 'Alice bio',
       0, ${at(1)}, ${at(1)}),
      ('u-bob', 'Bob 🎸', 'bob@example.test', 1, 'bob', 'bob', null, 'Bob''s bio',
       0, ${at(2)}, ${at(2)}),
      ('u-carol', 'Carol', 'carol@example.test', 1, 'carol', 'carol', 'moderator', null,
       0, ${at(3)}, ${at(3)}),
      ('u-dave', 'Dave', 'dave@example.test', 1, 'dave', 'dave', null, null,
       0, ${at(4)}, ${at(4)});

    insert into follow (follower_id, following_id, created_at)
    values ('u-alice', 'u-bob', ${at(10)});
    insert into user_badge (user_id, badge, earned_at)
    values ('u-alice', 'popular', ${at(11)});

    insert into post (id, author_id, content, is_private, created_at)
    values
      ('p-hello', 'u-bob', 'Hello from the copied database 👋', 0, ${at(1000)}),
      ('p-private', 'u-bob', 'Only followers', 1, ${at(900)}),
      ('p-reply', 'u-alice', 'A reply in the thread', 0, ${at(1100)});
    update post set parent_id = 'p-hello' where id = 'p-reply';
    insert into post_like (post_id, user_id, created_at)
    values ('p-hello', 'u-alice', ${at(1200)});

    insert into conversation (id, user_a_id, user_b_id, kind, name, created_at, last_message_at)
    values ('c-1', 'u-alice', 'u-bob', 'direct', null, ${at(2000)}, ${at(2100)});
    insert into conversation_participant (conversation_id, user_id, status, membership, created_at)
    values ('c-1', 'u-alice', 'active', 'joined', ${at(2000)}),
           ('c-1', 'u-bob', 'active', 'joined', ${at(2000)});
    insert into message (id, conversation_id, sender_id, body, created_at)
    values ('m-1', 'c-1', 'u-bob', 'First message ✨', ${at(2000)}),
           ('m-2', 'c-1', 'u-alice', 'Second message', ${at(2100)});

    insert into report (reporter_id, target_type, target_id, reason, snapshot_content, created_at)
    values ('u-alice', 'post', 'p-hello', 'spam', 'Reported text 🧾', ${at(3000)});
  `);
  source.close();

  await copyD1ToPg({
    sourcePath: path,
    databaseUrl: copyTestUrl(target.name),
    environment: "test",
    confirm: () => Promise.resolve("127.0.0.1"),
    log: () => {},
  });
  database = createPgDatabase(target.pool);
}, 120_000);

afterAll(async () => {
  await target.drop();
  await rm(directory, { recursive: true, force: true });
});

describe("the API reads the copied database", () => {
  it("returns the profile D1 held", async () => {
    const profile = await getProfileByUsername(database, { username: "bob", viewerId: "u-alice" });
    expect(profile.name).toBe("Bob 🎸");
    expect(profile.username).toBe("bob");
    expect(profile.bio).toBe("Bob's bio");
    expect(profile.followerCount).toBe(1);
    expect(profile.viewerIsFollowing).toBe(true);
  });

  it("returns the home feed, including the copied private flag", async () => {
    const page = await listPosts(database, { viewerId: "u-alice", feed: "global", limit: 10 });
    const hello = page.items.find((item) => item.id === "p-hello");
    expect(hello?.content).toBe("Hello from the copied database 👋");
    expect(hello?.author.username).toBe("bob");
    expect(hello?.likeCount).toBe(1);
    expect(hello?.createdAt.getTime()).toBe(at(1000));

    // Dave does not follow Bob, so Bob's private post is not in his feed.
    const stranger = await listPosts(database, { viewerId: "u-dave", feed: "global", limit: 10 });
    expect(stranger.items.some((item) => item.id === "p-private")).toBe(false);
  });

  it("returns the thread above a reply", async () => {
    const thread = await getThread(database, { postId: "p-reply", viewerId: "u-alice" });
    expect(thread.post.id).toBe("p-reply");
    expect(thread.post.content).toBe("A reply in the thread");
    expect(thread.ancestors.map((ancestor) => ancestor.id)).toEqual(["p-hello"]);
  });

  it("returns the conversation and its last message", async () => {
    const page = await listConversations(database, { viewerId: "u-alice" });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.conversationId).toBe("c-1");
    expect(page.items[0]?.lastMessage?.body).toBe("Second message");
    expect(page.items[0]?.user?.username).toBe("bob");
  });

  it("returns the moderation case with its D1 snapshot", async () => {
    const moderationCase = await getModerationCase(
      database,
      { targetType: "post", targetId: "p-hello" },
      "u-carol",
    );
    expect(moderationCase.reports).toHaveLength(1);
    expect(moderationCase.target.kind).toBe("post");
    expect(moderationCase.reports[0]?.snapshotContent).toBe("Reported text 🧾");
    expect(moderationCase.reports[0]?.reason).toBe("spam");
  });
});
