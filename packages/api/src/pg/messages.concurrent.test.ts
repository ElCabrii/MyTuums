import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import { blockUser } from "./moderation.js";
import { deleteMessage, markMessageRead, messageUnreadCount, sendMessage } from "./messages.js";
import { inviteToGroup, joinGroup, leaveGroup, removeGroupMember } from "./message-groups.js";
import { notificationInsert } from "./notification-writer.js";
import { pruneExpiredNotifications } from "./notification-retention.js";
import { deliverPushNotifications } from "./push-delivery.js";
import { isRetryableTransactionError } from "./transactions.js";

/**
 * The writes-at-the-same-time list from docs/postgres-design.md, replayed on
 * two real connections with both operations started together. After every
 * round the stored rows, order, counts and files are checked; a retryable
 * error never reaches a caller.
 */

const ROUNDS = 100;

let pgDb: PgTestDatabase;

type Conn = { db: PgDatabase; release: () => void };

async function connect(): Promise<Conn> {
  const client = await pgDb.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

async function insertUser(id: string): Promise<void> {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, 'user') on conflict (id) do nothing`,
    [id],
  );
}

function pair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

async function createDirect(id: string, a: string, b: string): Promise<void> {
  const [userAId, userBId] = pair(a, b);
  await pgDb.pool.query(
    `insert into conversation (id, user_a_id, user_b_id, kind)
     values ($1, $2, $3, 'direct')`,
    [id, userAId, userBId],
  );
  await pgDb.pool.query(
    `insert into conversation_participant
       (conversation_id, user_id, status, membership)
     values ($1, $2, 'active', 'joined'), ($1, $3, 'active', 'joined')`,
    [id, a, b],
  );
}

async function createGroup(
  id: string,
  name: string,
  joined: string[],
  invited: string[] = [],
): Promise<void> {
  await pgDb.pool.query(`insert into conversation (id, kind, name) values ($1, 'group', $2)`, [
    id,
    name,
  ]);
  for (const userId of joined) {
    await pgDb.pool.query(
      `insert into conversation_participant
         (conversation_id, user_id, status, membership) values ($1, $2, 'active', 'joined')`,
      [id, userId],
    );
  }
  for (const userId of invited) {
    await pgDb.pool.query(
      `insert into conversation_participant
         (conversation_id, user_id, status, membership, invited_by, invited_at)
       values ($1, $2, 'pending', 'invited', $3, clock_timestamp())`,
      [id, userId, joined[0]],
    );
  }
}

async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  const settled = await Promise.allSettled([first(), second()]);
  for (const result of settled) {
    if (result.status === "rejected" && result.reason instanceof Error) {
      expect(
        isRetryableTransactionError(result.reason),
        "a retryable error reached the caller",
      ).toBe(false);
    }
  }
  return settled;
}

function fulfilled<T>(result: PromiseSettledResult<T>): result is PromiseFulfilledResult<T> {
  return result.status === "fulfilled";
}

function errorCode(result: PromiseRejectedResult): string | undefined {
  // SAFETY: the fixture's refusals are oRPC errors with a string code.
  return (result.reason as { code?: string }).code;
}

async function scalar(query: string, values: unknown[]): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(query, values);
  return result.rows[0].n;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  const prefixes = [
    "c-send",
    "c-block",
    "c-leave",
    "c-remove",
    "c-open",
    "c-accept",
    "c-invite",
    "c-read",
    "c-media",
    "c-delete",
    "c-push",
    "c-retain",
  ];
  for (const prefix of prefixes) {
    for (const suffix of ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"]) {
      await insertUser(`${prefix}-${suffix}`);
    }
  }
});

afterAll(async () => {
  await pgDb.drop();
});

describe("two writers on one conversation", () => {
  it("two sends land exactly once each and strictly increase", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `c-send-conv-${round}`;
        await pgDb.pool.query(
          "delete from conversation where user_a_id = 'c-send-a' and user_b_id = 'c-send-b'",
        );
        await createDirect(id, "c-send-a", "c-send-b");
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-send-a",
              recipientId: "c-send-b",
              body: `from a ${round}`,
              messageId: randomUUID(),
            }),
          () =>
            sendMessage(two.db, {
              senderId: "c-send-b",
              recipientId: "c-send-a",
              body: `from b ${round}`,
              messageId: randomUUID(),
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        const rows = await pgDb.pool.query<{ created_at: Date }>(
          "select created_at from message where conversation_id = $1 order by created_at",
          [id],
        );
        expect(rows.rows).toHaveLength(2);
        expect(new Set(rows.rows.map((row) => row.created_at.toISOString())).size).toBe(2);
        const last = await pgDb.pool.query<{ last_message_at: Date }>(
          "select last_message_at from conversation where id = $1",
          [id],
        );
        expect(last.rows[0].last_message_at.toISOString()).toBe(
          rows.rows.at(-1)!.created_at.toISOString(),
        );
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two group sends from different members never share an order position", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `c-send-group-${round}`;
        await createGroup(id, `send group ${round}`, ["c-send-a", "c-send-b"]);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-send-a",
              conversationId: id,
              body: `group a ${round}`,
              messageId: randomUUID(),
            }),
          () =>
            sendMessage(two.db, {
              senderId: "c-send-b",
              conversationId: id,
              body: `group b ${round}`,
              messageId: randomUUID(),
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        const rows = await pgDb.pool.query<{ created_at: Date }>(
          "select created_at from message where conversation_id = $1 order by created_at",
          [id],
        );
        expect(rows.rows).toHaveLength(2);
        expect(new Set(rows.rows.map((row) => row.created_at.toISOString())).size).toBe(2);
        const last = await pgDb.pool.query<{ last_message_at: Date }>(
          "select last_message_at from conversation where id = $1",
          [id],
        );
        expect(last.rows[0].last_message_at.toISOString()).toBe(
          rows.rows.at(-1)!.created_at.toISOString(),
        );
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("send vs block: the block refuses the send, or the send lands before it", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query(
          "delete from user_block where (blocker_id = 'c-block-b' and blocked_id = 'c-block-a') or (blocker_id = 'c-block-a' and blocked_id = 'c-block-b')",
        );
        const [blocker, blocked] =
          round % 2 === 0 ? ["c-block-b", "c-block-a"] : ["c-block-a", "c-block-b"];
        const id = `c-block-conv-${round}`;
        await pgDb.pool.query(
          "delete from conversation where user_a_id = 'c-block-a' and user_b_id = 'c-block-b'",
        );
        await createDirect(id, "c-block-a", "c-block-b");
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-block-a",
              recipientId: "c-block-b",
              body: `hello ${round}`,
              messageId: randomUUID(),
            }),
          () => blockUser(two.db, blocker, blocked),
        );
        const messages = await scalar(
          "select count(*)::int as n from message where conversation_id = $1",
          [id],
        );
        if (fulfilled(results[0])) {
          expect(messages).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
          expect(messages).toBe(0);
        }
        expect(
          await scalar(
            "select count(*)::int as n from user_block where blocker_id = $1 and blocked_id = $2",
            [blocker, blocked],
          ),
        ).toBe(1);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("send vs leave: a departed sender cannot send; an earlier send stands", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `c-leave-conv-${round}`;
        await createGroup(id, `leave ${round}`, ["c-leave-a", "c-leave-b"]);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-leave-a",
              conversationId: id,
              body: `leaving ${round}`,
              messageId: randomUUID(),
            }),
          () => leaveGroup(two.db, id, "c-leave-a"),
        );
        const messages = await scalar(
          "select count(*)::int as n from message where conversation_id = $1",
          [id],
        );
        const membership = await pgDb.pool.query<{ membership: string; departed_at: Date }>(
          "select membership, departed_at from conversation_participant where conversation_id = $1 and user_id = 'c-leave-a'",
          [id],
        );
        expect(membership.rows[0]?.membership).toBe("left");
        if (fulfilled(results[0])) {
          expect(messages).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
          expect(messages).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("send vs remove: a removed sender cannot send; an earlier send stands", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `c-remove-conv-${round}`;
        await createGroup(id, `remove ${round}`, ["c-remove-a", "c-remove-b", "c-remove-c"]);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-remove-a",
              conversationId: id,
              body: `removed ${round}`,
              messageId: randomUUID(),
            }),
          () => removeGroupMember(two.db, id, "c-remove-b", "c-remove-a"),
        );
        const messages = await scalar(
          "select count(*)::int as n from message where conversation_id = $1",
          [id],
        );
        const membership = await pgDb.pool.query<{ membership: string; departed_at: Date }>(
          "select membership, departed_at from conversation_participant where conversation_id = $1 and user_id = 'c-remove-a'",
          [id],
        );
        expect(membership.rows[0]?.membership).toBe("removed");
        if (fulfilled(results[0])) {
          expect(messages).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
          expect(messages).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("both first sends open the same conversation", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const [alice, bob] = [`c-open-a`, `c-open-b`] as const;
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: alice,
              recipientId: bob,
              body: `from alice ${round}`,
              messageId: randomUUID(),
            }),
          () =>
            sendMessage(two.db, {
              senderId: bob,
              recipientId: alice,
              body: `from bob ${round}`,
              messageId: randomUUID(),
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        const rows = await pgDb.pool.query<{ id: string }>(
          "select id from conversation where user_a_id = $1 and user_b_id = $2",
          [alice, bob],
        );
        expect(rows.rows).toHaveLength(1);
        expect(
          await scalar("select count(*)::int as n from message where conversation_id = $1", [
            rows.rows[0].id,
          ]),
        ).toBe(2);
        expect(
          await scalar(
            "select count(*)::int as n from conversation_participant where conversation_id = $1",
            [rows.rows[0].id],
          ),
        ).toBe(2);
        await pgDb.pool.query("delete from conversation where id = $1", [rows.rows[0].id]);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two accepts at nine members: exactly one becomes the tenth", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    const members = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(
      (suffix) => `c-accept-${suffix}`,
    );
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const id = `c-accept-conv-${round}`;
        await createGroup(id, `accept ${round}`, members, ["c-accept-j", "c-accept-k"]);
        const results = await race(
          () => joinGroup(one.db, { conversationId: id, userId: "c-accept-j" }),
          () => joinGroup(two.db, { conversationId: id, userId: "c-accept-k" }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((result) => result.status === "rejected")!;
        expect(errorCode(rejected)).toBe("CONFLICT");
        expect(
          await scalar(
            "select count(*)::int as n from conversation_participant where conversation_id = $1 and membership = 'joined'",
            [id],
          ),
        ).toBe(10);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("an inviter's hourly budget cannot be exceeded by two at once", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query(
          "delete from conversation_participant where invited_by = 'c-invite-a' and membership = 'invited'",
        );
        const throwaway = `c-invite-budget-old-${round}`;
        await createGroup(
          throwaway,
          `budget ${round}`,
          ["c-invite-a"],
          [
            "c-invite-c",
            "c-invite-d",
            "c-invite-e",
            "c-invite-f",
            "c-invite-g",
            "c-invite-h",
            "c-invite-i",
            "c-invite-j",
            "c-invite-k",
          ],
        );
        const id = `c-invite-budget-${round}`;
        await createGroup(id, `budget target ${round}`, ["c-invite-a", "c-invite-b"]);
        const results = await race(
          () =>
            inviteToGroup(one.db, {
              conversationId: id,
              actorId: "c-invite-a",
              userId: "c-invite-c",
            }),
          () =>
            inviteToGroup(two.db, {
              conversationId: id,
              actorId: "c-invite-a",
              userId: "c-invite-d",
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((result) => result.status === "rejected")!;
        expect(errorCode(rejected)).toBe("TOO_MANY_REQUESTS");
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("invite vs inviter leaving: an invitation never outlives its inviter's membership", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query("delete from conversation where id like 'c-invite-conv-%'");
        await pgDb.pool.query(
          "delete from conversation_participant where invited_by = 'c-invite-a' and membership = 'invited'",
        );
        const id = `c-invite-conv-${round}`;
        await createGroup(id, `invite ${round}`, ["c-invite-a", "c-invite-b"]);
        await pgDb.pool.query(
          "delete from conversation_participant where conversation_id = $1 and user_id = 'c-invite-c'",
          [id],
        );
        const results = await race(
          () =>
            inviteToGroup(one.db, {
              conversationId: id,
              actorId: "c-invite-a",
              userId: "c-invite-c",
            }),
          () => leaveGroup(two.db, id, "c-invite-a"),
        );
        const actor = await pgDb.pool.query<{ membership: string }>(
          "select membership from conversation_participant where conversation_id = $1 and user_id = 'c-invite-a'",
          [id],
        );
        expect(actor.rows[0]?.membership).toBe("left");
        const invited = await scalar(
          "select count(*)::int as n from conversation_participant where conversation_id = $1 and user_id = 'c-invite-c' and membership = 'invited'",
          [id],
        );
        if (fulfilled(results[0])) {
          expect(invited).toBe(1);
        } else {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
          expect(invited).toBe(0);
        }
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("read vs send: the cursor never moves backwards and the unread count stays honest", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query("delete from conversation where id like 'c-read-conv-%'");
        const id = `c-read-conv-${round}`;
        const seenId = randomUUID();
        await createDirect(id, "c-read-a", "c-read-b");
        await pgDb.pool.query(
          `insert into message (id, conversation_id, sender_id, body, created_at)
           values ($1, $2, 'c-read-a', 'seen', date_trunc('milliseconds', clock_timestamp()))`,
          [seenId, id],
        );
        await pgDb.pool.query(
          `update conversation set last_message_at = (select created_at from message where id = $2)
           where id = $1`,
          [id, seenId],
        );
        await pgDb.pool.query(
          `update conversation_participant set last_read_at = (select created_at from message where id = $2)
           where conversation_id = $1 and user_id = 'c-read-b'`,
          [id, seenId],
        );
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-read-a",
              recipientId: "c-read-b",
              body: `new ${round}`,
              messageId: randomUUID(),
            }),
          () =>
            markMessageRead(two.db, {
              viewerId: "c-read-b",
              conversationId: id,
              lastSeenMessageId: seenId,
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
        const cursor = await pgDb.pool.query<{ last_read_at: Date }>(
          "select last_read_at from conversation_participant where conversation_id = $1 and user_id = 'c-read-b'",
          [id],
        );
        const seen = await pgDb.pool.query<{ created_at: Date }>(
          "select created_at from message where id = $1",
          [seenId],
        );
        expect(cursor.rows[0]?.last_read_at.toISOString()).toBe(
          seen.rows[0].created_at.toISOString(),
        );
        expect(await messageUnreadCount(two.db, "c-read-b")).toEqual({
          unreadCount: 1,
          requestCount: 0,
        });
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("send with an image vs cleanup: a published image is never deleted", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const messageId = randomUUID();
        const key = `messages/${messageId}/${randomUUID()}.png`;
        const mediaPath = `/media/${key}`;
        const files = new Set([key]);
        const removed: string[] = [];
        const storage = {
          remove: (objectKey: string) => {
            removed.push(objectKey);
            files.delete(objectKey);
            return Promise.resolve();
          },
        };
        const uploadId = await beginMediaUpload(one.db, `message:${messageId}`, [mediaPath]);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-media-a",
              recipientId: "c-media-b",
              messageId,
              body: "",
              uploadId,
              attachments: [
                {
                  id: randomUUID(),
                  kind: "image",
                  mediaPath,
                  contentType: "image/png",
                  byteSize: 24,
                  width: 2,
                  height: 2,
                },
              ],
            }),
          () => cleanupMediaIntents(two.db, storage, `message:${messageId}`),
        );
        expect(fulfilled(results[0]), `round ${round}: send`).toBe(true);
        expect(
          await scalar("select count(*)::int as n from message where id = $1", [messageId]),
        ).toBe(1);
        expect(removed).toEqual([]);
        expect(files.has(key)).toBe(true);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("a cleaned upload can never be published", async () => {
    const messageId = randomUUID();
    const key = `messages/${messageId}/${randomUUID()}.png`;
    const mediaPath = `/media/${key}`;
    const files = new Set([key]);
    const uploadId = await beginMediaUpload(pgDb.database, `message:${messageId}`, [mediaPath]);
    await pgDb.pool.query(
      "update media_intent set ready_at = clock_timestamp() - interval '1 minute' where id = $1",
      [uploadId],
    );
    const cleaned = await cleanupMediaIntents(
      pgDb.database,
      {
        remove: (objectKey: string) => {
          files.delete(objectKey);
          return Promise.resolve();
        },
      },
      `message:${messageId}`,
    );
    expect(cleaned.completed).toBe(1);
    expect(files.has(key)).toBe(false);
    await expect(
      sendMessage(pgDb.database, {
        senderId: "c-media-a",
        recipientId: "c-media-b",
        messageId,
        body: "",
        uploadId,
        attachments: [
          {
            id: randomUUID(),
            kind: "image",
            mediaPath,
            contentType: "image/png",
            byteSize: 24,
            width: 2,
            height: 2,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await scalar("select count(*)::int as n from message where id = $1", [messageId])).toBe(
      0,
    );
  });

  it("refuses an image attachment with no claimed upload", async () => {
    const messageId = randomUUID();
    await expect(
      sendMessage(pgDb.database, {
        senderId: "c-media-a",
        recipientId: "c-media-b",
        messageId,
        body: "",
        attachments: [
          {
            id: randomUUID(),
            kind: "image",
            mediaPath: `/media/messages/${messageId}/unclaimed.png`,
            contentType: "image/png",
            byteSize: 24,
            width: 2,
            height: 2,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await scalar("select count(*)::int as n from message where id = $1", [messageId])).toBe(
      0,
    );
  });

  it("refuses attachments that do not match the claimed upload, and keeps the claim's paths", async () => {
    const messageId = randomUUID();
    const recorded = `/media/messages/${messageId}/recorded.png`;
    const other = `/media/messages/${messageId}/other.png`;
    const uploadId = await beginMediaUpload(pgDb.database, `message:${messageId}`, [recorded]);
    await expect(
      sendMessage(pgDb.database, {
        senderId: "c-media-a",
        recipientId: "c-media-b",
        messageId,
        body: "",
        uploadId,
        attachments: [
          {
            id: randomUUID(),
            kind: "image",
            mediaPath: other,
            contentType: "image/png",
            byteSize: 24,
            width: 2,
            height: 2,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await scalar("select count(*)::int as n from message where id = $1", [messageId])).toBe(
      0,
    );
    const intent = await pgDb.pool.query<{ paths: string[] }>(
      "select paths from media_intent where id = $1",
      [uploadId],
    );
    expect(intent.rows[0]?.paths).toEqual([recorded]);
  });

  it("one upload can be claimed by exactly one send", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const messageA = randomUUID();
        const messageB = randomUUID();
        const path = `/media/messages/${round}/photo.png`;
        const attachmentId = randomUUID();
        const uploadId = await beginMediaUpload(one.db, `message:${round}`, [path]);
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-media-a",
              recipientId: "c-media-b",
              messageId: messageA,
              body: "",
              uploadId,
              attachments: [
                {
                  id: attachmentId,
                  kind: "image",
                  mediaPath: path,
                  contentType: "image/png",
                  byteSize: 24,
                  width: 2,
                  height: 2,
                },
              ],
            }),
          () =>
            sendMessage(two.db, {
              senderId: "c-media-a",
              recipientId: "c-media-b",
              messageId: messageB,
              body: "",
              uploadId,
              attachments: [
                {
                  id: attachmentId,
                  kind: "image",
                  mediaPath: path,
                  contentType: "image/png",
                  byteSize: 24,
                  width: 2,
                  height: 2,
                },
              ],
            }),
        );
        expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        const rejected = results.find((result) => result.status === "rejected")!;
        expect(errorCode(rejected)).toBe("NOT_FOUND");
        expect(
          await scalar("select count(*)::int as n from message where id in ($1, $2)", [
            messageA,
            messageB,
          ]),
        ).toBe(1);
        expect(
          await scalar("select count(*)::int as n from media_intent where id = $1", [uploadId]),
        ).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("a cleanup-owned upload cannot be published", async () => {
    const messageId = randomUUID();
    const mediaPath = `/media/messages/${messageId}/photo.png`;
    const uploadId = await beginMediaUpload(pgDb.database, `message:${messageId}`, [mediaPath]);
    await pgDb.pool.query(
      "update media_intent set kind = 'cleanup', ready_at = clock_timestamp() + interval '5 minutes' where id = $1",
      [uploadId],
    );
    await expect(
      sendMessage(pgDb.database, {
        senderId: "c-media-a",
        recipientId: "c-media-b",
        messageId,
        body: "",
        uploadId,
        attachments: [
          {
            id: randomUUID(),
            kind: "image",
            mediaPath,
            contentType: "image/png",
            byteSize: 24,
            width: 2,
            height: 2,
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await scalar("select count(*)::int as n from message where id = $1", [messageId])).toBe(
      0,
    );
  });

  it("account deletion vs send: no message survives the cascade and no raw error escapes", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await insertUser("c-delete-b");
        const id = `c-delete-conv-${round}`;
        await createDirect(id, "c-delete-a", "c-delete-b");
        const results = await race(
          () =>
            sendMessage(one.db, {
              senderId: "c-delete-a",
              recipientId: "c-delete-b",
              body: `doomed ${round}`,
              messageId: randomUUID(),
            }),
          () => two.db.execute(sql`delete from "user" where id = ${"c-delete-b"}`),
        );
        if (results[0].status === "rejected") {
          expect(errorCode(results[0])).toBe("NOT_FOUND");
        }
        expect(
          await scalar("select count(*)::int as n from conversation where id = $1", [id]),
        ).toBe(0);
        expect(
          await scalar("select count(*)::int as n from message where conversation_id = $1", [id]),
        ).toBe(0);
        expect(
          await scalar('select count(*)::int as n from "user" where id = $1', ["c-delete-b"]),
        ).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("two push workers claim each delivery once", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    const publicKey = `B${"a".repeat(86)}`;
    const sessionId = "c-push-session";
    const subscriptionId = "c-push-sub";
    try {
      await pgDb.pool.query(
        `insert into session (id, user_id, expires_at, token)
         values ($1, 'c-push-a', clock_timestamp() + interval '1 day', 'c-push-token')
         on conflict (id) do nothing`,
        [sessionId],
      );
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query("delete from push_delivery");
        await pgDb.pool.query("delete from notification where recipient_id = 'c-push-a'");
        await pgDb.pool.query("delete from push_subscription where id = $1", [subscriptionId]);
        await pgDb.pool.query(
          `insert into push_subscription (id, user_id, session_id, endpoint, application_server_key)
           values ($1, 'c-push-a', $2, $3, $4)`,
          [subscriptionId, sessionId, `https://fcm.googleapis.com/fcm/send/${round}`, publicKey],
        );
        await pgDb.pool.query(
          `insert into notification (id, recipient_id, actor_id, type, created_at)
           values ($1, 'c-push-a', 'c-push-b', 'follow', clock_timestamp())`,
          [randomUUID()],
        );
        const delivered: string[] = [];
        const sender = {
          publicKey,
          send: (endpoint: string) => {
            delivered.push(endpoint);
            return Promise.resolve("sent" as const);
          },
        };
        await race(
          () => deliverPushNotifications(one.db, sender),
          () => deliverPushNotifications(two.db, sender),
        );
        expect(delivered).toHaveLength(1);
        expect(await scalar("select count(*)::int as n from push_delivery", [])).toBe(0);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);

  it("notification create vs retention: the new row is never pruned", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        await pgDb.pool.query("delete from notification where recipient_id = 'c-retain-a'");
        await pgDb.pool.query(
          `insert into notification (id, recipient_id, actor_id, type, created_at)
           select gen_random_uuid()::text, 'c-retain-a', 'c-retain-b', 'follow',
             clock_timestamp() - interval '100 days'
           from generate_series(1, 5)`,
        );
        const created = await race(
          () => pruneExpiredNotifications(one.db),
          () =>
            notificationInsert(two.db, {
              recipientId: "c-retain-a",
              actorId: "c-retain-b",
              type: "follow",
            }),
        );
        expect(fulfilled(created[0])).toBe(true);
        expect(fulfilled(created[1])).toBe(true);
        const rows = await pgDb.pool.query<{ created_at: Date }>(
          "select created_at from notification where recipient_id = 'c-retain-a'",
        );
        expect(rows.rows).toHaveLength(1);
        expect(Date.now() - rows.rows[0].created_at.getTime()).toBeLessThan(60_000);
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);
});

describe("lock proof helpers", () => {
  it("a message tombstone is idempotent under concurrent deletes", async () => {
    const [one, two] = await Promise.all([connect(), connect()]);
    try {
      for (let round = 0; round < ROUNDS; round += 1) {
        const messageId = randomUUID();
        const conversationId = `c-remove-conv-${round}`;
        await pgDb.pool.query(
          `insert into message (id, conversation_id, sender_id, body)
           values ($1, $2, 'c-remove-a', 'delete me')`,
          [messageId, conversationId],
        );
        await race(
          () => deleteMessage(one.db, "c-remove-a", messageId),
          () => deleteMessage(two.db, "c-remove-a", messageId),
        );
        const row = await pgDb.pool.query<{ deleted_at: Date }>(
          "select deleted_at from message where id = $1",
          [messageId],
        );
        expect(row.rows[0]?.deleted_at).not.toBeNull();
      }
    } finally {
      one.release();
      two.release();
    }
  }, 120_000);
});
