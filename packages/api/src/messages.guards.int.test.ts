import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { sendMessage } from "./messages.js";

/**
 * The send guards: self, a missing recipient, a banned
 * sender, a block in either direction, a non-member of a group, and the video
 * submission path. Every refusal writes nothing.
 */

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function user(id: string) {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'user') on conflict (id) do nothing`,
    [id],
  );
}

async function counts() {
  const result = await pgDb.pool.query<{
    conversations: number;
    participants: number;
    messages: number;
    attachments: number;
    intents: number;
  }>(`select
    (select count(*)::int from conversation) as conversations,
    (select count(*)::int from conversation_participant) as participants,
    (select count(*)::int from message) as messages,
    (select count(*)::int from message_attachment) as attachments,
    (select count(*)::int from job_intent) as intents`);
  return result.rows[0];
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  for (const id of ["g-a", "g-b", "g-c"]) await user(id);
  await pgDb.pool.query(
    `insert into conversation (id, kind, name) values ('g-group', 'group', 'Guard group')`,
  );
  await pgDb.pool.query(
    `insert into conversation_participant (conversation_id, user_id, status, membership)
     values ('g-group', 'g-a', 'active', 'joined')`,
  );
});

afterAll(async () => {
  await pgDb.drop();
});

describe("send guards", () => {
  it("refuses messaging yourself", async () => {
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: "g-a", body: "me" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("refuses a missing recipient or a missing group", async () => {
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: randomUUID(), body: "gone" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      sendMessage(db, {
        senderId: "g-a",
        conversationId: randomUUID(),
        body: "gone",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a banned sender", async () => {
    await pgDb.pool.query(`update "user" set banned = true where id = 'g-b'`);
    await expect(
      sendMessage(db, { senderId: "g-b", recipientId: "g-a", body: "banned" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await pgDb.pool.query(`update "user" set banned = false where id = 'g-b'`);

    // A ban also silences a member in the groups they are still in.
    await pgDb.pool.query(`update "user" set banned = true where id = 'g-a'`);
    await expect(
      sendMessage(db, { senderId: "g-a", conversationId: "g-group", body: "banned" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await pgDb.pool.query(`update "user" set banned = false where id = 'g-a'`);
  });

  it("refuses a recipient whose account waits for its deletion", async () => {
    await pgDb.pool.query(`update "user" set deletion_requested_at = now() where id = 'g-b'`);
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: "g-b", body: "leaving" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await pgDb.pool.query(`update "user" set deletion_requested_at = null where id = 'g-b'`);
  });

  it("refuses a direct send across a block in either direction and writes nothing", async () => {
    const before = await counts();
    await pgDb.pool.query(`insert into user_block (blocker_id, blocked_id) values ('g-a', 'g-b')`);
    await expect(
      sendMessage(db, { senderId: "g-b", recipientId: "g-a", body: "blocked" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await pgDb.pool.query(`delete from user_block where blocker_id = 'g-a' and blocked_id = 'g-b'`);
    await pgDb.pool.query(`insert into user_block (blocker_id, blocked_id) values ('g-b', 'g-a')`);
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: "g-b", body: "blocked" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await counts()).toEqual(before);
    await pgDb.pool.query(`delete from user_block where blocker_id = 'g-b' and blocked_id = 'g-a'`);
  });

  it("refuses a group send from a non-member", async () => {
    await expect(
      sendMessage(db, { senderId: "g-c", conversationId: "g-group", body: "outsider" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("refuses a direct conversation named without its recipient, which would skip the block check", async () => {
    const { conversationId } = await sendMessage(db, {
      senderId: "g-a",
      recipientId: "g-b",
      body: "hi",
    });
    await expect(
      sendMessage(db, { senderId: "g-b", conversationId, body: "around the block" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("video messages", () => {
  it("queues an owned uploaded video and commits its job intent", async () => {
    const videoId = randomUUID();
    await pgDb.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, expires_at)
       values ($1, 'g-a', 'uploaded', 4096, $2, clock_timestamp() + interval '1 hour')`,
      [videoId, `test:${videoId}`],
    );
    const sent = await sendMessage(db, {
      senderId: "g-a",
      recipientId: "g-b",
      body: "watch",
      videoId,
    });
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0]).toMatchObject({ kind: "video", video: { state: "queued" } });
    const [video] = await db
      .select({ state: pg.video.state })
      .from(pg.video)
      .where(eq(pg.video.id, videoId));
    expect(video?.state).toBe("queued");
    const [intent] = await db.select().from(pg.jobIntent).where(eq(pg.jobIntent.entityId, videoId));
    expect(intent).toMatchObject({ id: `video-${videoId}`, kind: "video" });
  });

  it("attaches a video once when the transaction is retried", async () => {
    const videoId = randomUUID();
    await pgDb.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, 'g-a', 'uploaded', 100, $2, $3, clock_timestamp() + interval '1 hour')`,
      [videoId, `mytuums-test:${videoId}`, videoId.replaceAll("-", "")],
    );
    let tries = 0;
    const flaky = createPgDatabase(pgDb.pool);
    const transaction = flaky.transaction.bind(flaky);
    flaky.transaction = (run) =>
      transaction(async (tx) => {
        const result = await run(tx);
        tries += 1;
        if (tries === 1) throw Object.assign(new Error("deadlock"), { code: "40P01" });
        return result;
      });
    const sent = await sendMessage(flaky, {
      senderId: "g-a",
      recipientId: "g-c",
      body: "retried video",
      videoId,
    });
    expect(tries).toBe(2);
    expect(sent.attachments).toHaveLength(1);
  });

  it("refuses a video attachment that did not come from an uploaded video", async () => {
    const before = await counts();
    await expect(
      sendMessage(db, {
        senderId: "g-a",
        recipientId: "g-c",
        body: "video",
        attachments: [
          {
            id: randomUUID(),
            kind: "video",
            mediaPath: "/media/posts/someone/else.png",
            contentType: "image/png",
            byteSize: 1,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await counts()).toEqual(before);
  });

  it("refuses a video the caller does not own or that is no longer uploaded", async () => {
    const foreign = randomUUID();
    const cancelled = randomUUID();
    await pgDb.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, expires_at)
       values ($1, 'g-b', 'uploaded', 4096, $2, clock_timestamp() + interval '1 hour'),
              ($3, 'g-a', 'cancelled', 4096, $4, clock_timestamp() + interval '1 hour')`,
      [foreign, `test:${foreign}`, cancelled, `test:${cancelled}`],
    );
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: "g-b", body: "", videoId: foreign }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      sendMessage(db, { senderId: "g-a", recipientId: "g-b", body: "", videoId: cancelled }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await pgDb.pool
        .query<{ n: number }>(`select count(*)::int as n from message where body = ''`)
        .then((result) => result.rows[0].n),
    ).toBe(0);
  });
});
