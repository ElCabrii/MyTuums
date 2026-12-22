import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as schema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { mediaPathFor } from "./image.js";
import { inviteToGroup, leaveGroup, removeGroupMember, renameGroup } from "./message-groups.js";
import { canViewMessageMedia } from "./message-media.js";
import { getMessageThread, sendMessage } from "./messages.js";

/** The holes the security review of messages found, one test each. */

let pgDb: PgTestDatabase;
let db: PgDatabase;
let a: string;
let b: string;
let c: string;

async function rows<Row extends object>(text: string, values: unknown[] = []): Promise<Row[]> {
  return (await pgDb.pool.query<Row>(text, values)).rows;
}

async function group(members: string[], invited: string[] = []): Promise<string> {
  const id = randomUUID();
  await rows("insert into conversation (id, kind, name) values ($1, 'group', 'G')", [id]);
  for (const member of members)
    await rows(
      `insert into conversation_participant (conversation_id, user_id, status, membership)
       values ($1, $2, 'active', 'joined')`,
      [id, member],
    );
  for (const person of invited)
    await rows(
      `insert into conversation_participant
         (conversation_id, user_id, status, membership, invited_by, invited_at)
       values ($1, $2, 'pending', 'invited', $3, now())`,
      [id, person, members[0]],
    );
  return id;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});

beforeEach(async () => {
  [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  for (const id of [a, b, c])
    await rows(
      `insert into "user" (id, name, email, email_verified) values ($1, $1, $1 || '@x.test', true)`,
      [id],
    );
});

afterAll(async () => {
  await pgDb.drop();
});

it("never writes a direct message into another conversation", async () => {
  const { conversationId: theirs } = await sendMessage(db, {
    senderId: a,
    recipientId: b,
    body: "secret",
  });
  const invitedTo = await group([a, b], [c]);
  for (const conversationId of [theirs, invitedTo]) {
    const before = await rows("select * from conversation_participant where conversation_id = $1", [
      conversationId,
    ]);
    await expect(
      sendMessage(db, { senderId: c, recipientId: a, conversationId, body: "I am in" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await rows("select * from conversation_participant where conversation_id = $1", [
        conversationId,
      ]),
    ).toEqual(before);
    await expect(getMessageThread(db, { viewerId: c, conversationId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }
});

it("does not let a group action remove someone from a direct conversation", async () => {
  const { conversationId } = await sendMessage(db, { senderId: a, recipientId: b, body: "hi" });
  await expect(removeGroupMember(db, conversationId, a, b)).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(leaveGroup(db, conversationId, a)).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(
    await rows(
      "select distinct membership from conversation_participant where conversation_id = $1",
      [conversationId],
    ),
  ).toEqual([{ membership: "joined" }]);
});

it("never binds an image to a video", async () => {
  const videoId = randomUUID();
  await rows(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, expires_at)
     values ($1, $2, 'uploaded', 100, $3, now() + interval '1 hour')`,
    [videoId, b, `test:${videoId}`],
  );
  const uploadId = randomUUID();
  const mediaPath = mediaPathFor(`messages/${uploadId}.png`);
  await rows(
    `insert into media_intent (id, scope, kind, paths, ready_at)
     values ($1, $2, 'upload', $3, now() + interval '1 hour')`,
    [uploadId, `message:${uploadId}`, [mediaPath]],
  );
  const image = { id: randomUUID(), kind: "image" as const, mediaPath, contentType: "image/png" };
  await sendMessage(db, {
    senderId: a,
    recipientId: c,
    body: "",
    uploadId,
    attachments: [{ ...image, byteSize: 1, width: 1, height: 1, videoId }],
  });
  expect(
    await rows("select video_id from message_attachment where media_path = $1", [mediaPath]),
  ).toEqual([{ video_id: null }]);
});

it("refuses a member whose departure commits while the action waits", async () => {
  const actions = {
    send: (id: string) => sendMessage(db, { senderId: a, conversationId: id, body: "late" }),
    invite: (id: string) => inviteToGroup(db, { conversationId: id, actorId: a, userId: c }),
    rename: (id: string) => renameGroup(db, { conversationId: id, actorId: a, name: "late" }),
    remove: (id: string) => removeGroupMember(db, id, a, b),
  };
  for (const [name, act] of Object.entries(actions)) {
    const id = await group([a, b]);
    const other = await pgDb.pool.connect();
    try {
      await other.query("begin");
      await other.query("select 1 from conversation where id = $1 for no key update", [id]);
      await other.query(
        `update conversation_participant set membership = 'left', departed_at = now()
         where conversation_id = $1 and user_id = $2`,
        [id, a],
      );
      const refused = expect(act(id), name).rejects.toMatchObject({ code: "NOT_FOUND" });
      // The action must be waiting on the departure's lock before it commits.
      await expect
        .poll(
          () =>
            rows(
              `select 1 from pg_stat_activity
               where datname = current_database() and wait_event_type = 'Lock'`,
            ),
          { timeout: 10_000, interval: 5, message: name },
        )
        .toHaveLength(1);
      await other.query("commit");
      await refused;
    } finally {
      other.release();
    }
  }
});

it("reads report copies only for moderators", async () => {
  const explain = async (role: string, key = "messages/none.png", allowed = false) => {
    await rows(`update "user" set role = $2 where id = $1`, [a, role]);
    const statements: { text: string; values: unknown[] }[] = [];
    const spy: PgDatabase = drizzle(pgDb.pool, {
      schema,
      logger: { logQuery: (text, values) => statements.push({ text, values }) },
    });
    expect(await canViewMessageMedia(spy, key, a)).toBe(allowed);
    const plan = await rows<{ "QUERY PLAN": string }>(
      `explain (analyze, costs off) ${statements[0].text}`,
      statements[0].values,
    );
    return plan
      .map((line) => line["QUERY PLAN"])
      .filter((line) => / on report r/.test(line))
      .join();
  };
  expect(await explain("user")).toContain("never executed");
  expect(await explain("moderator")).not.toContain("never executed");

  // A moderator opening an image in their own chat is let in as a member first.
  const key = `messages/${randomUUID()}.png`;
  const { id } = await sendMessage(db, { senderId: b, recipientId: a, body: "look" });
  await rows(
    `insert into message_attachment (id, message_id, kind, media_path, content_type, byte_size)
     values ($1, $2, 'image', $3, 'image/png', 1)`,
    [randomUUID(), id, mediaPathFor(key)],
  );
  expect(await explain("moderator", key, true)).toContain("never executed");
});
