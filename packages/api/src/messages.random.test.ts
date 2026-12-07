import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq, inArray } from "drizzle-orm";
import {
  conversation as d1Conversation,
  conversationParticipant as d1Participant,
  follow as d1Follow,
  message as d1Message,
  messageAttachment as d1MessageAttachment,
  notification as d1Notification,
  notificationLastSeen as d1NotificationLastSeen,
  user as d1User,
  userBlock as d1Block,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { closeDb, db } from "./testing/runtime.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "./testing/harness.js";
import { createRateLimiter } from "./rate-limit.js";
import { appRouter } from "./router.js";
import {
  conversationWithUser,
  deleteMessage,
  getMessageThread,
  listConversations,
  listMessageRequests,
  markMessageRead,
  messageUnreadCount,
  sendMessage,
  acceptMessageRequest,
  declineMessageRequest,
  type SendAttachmentInput,
  type SendMessageArgs,
} from "./messages.js";
import {
  createGroup,
  inviteToGroup,
  type CreateGroupArgs,
  joinGroup,
  leaveGroup,
  removeGroupMember,
  renameGroup,
} from "./message-groups.js";
import { beginMediaUpload } from "./media-intents.js";
import { blockUser, unblockUser } from "./moderation.js";
import {
  listNotifications,
  markNotificationsRead,
  unreadNotificationCount,
} from "./notifications.js";
import { canViewMessageMedia as d1CanView } from "./message-media.js";
import { canViewMessageMedia as pgCanView } from "./message-media.js";

/**
 * A fixed-seed random walk of the whole message and notification surface
 * through BOTH stores: 8 users, 300 interleaved writes, every call's result or
 * error code compared, then D1's clocks copied into Postgres and every table
 * and every read compared for every viewer. A difference is a port bug; the
 * seed makes a failure reproducible.
 */

const SEED = 0x5eed_1a2b;
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);
const randInt = (max: number) => Math.floor(rng() * max);
const pick = <T>(items: readonly T[]): T => {
  const item = items[randInt(items.length)];
  if (item === undefined) throw new Error("pick: empty list");
  return item;
};
const chance = (probability: number) => rng() < probability;

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const users: TestUser[] = [];
const messages: string[] = [];
const conversations: string[] = [];
const PREFIX = "rand-msg";
const BODIES = [
  `${PREFIX} hello`,
  `${PREFIX} tied`,
  `${PREFIX} another`,
  `${PREFIX} words`,
  `${PREFIX} short`,
];

const MESSAGE_PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const pngFile = () => new File([MESSAGE_PNG], "rand.png", { type: "image/png" });

const d1Context = (viewer: TestUser) => contextFor(viewer, createRateLimiter());

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  if (!row) throw new Error("copyUser: no row");
  await pgDatabase.insert(pg.user).values({
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerified,
    image: row.image,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    username: row.username,
    displayUsername: row.displayUsername,
    role: row.role,
    banned: row.banned,
    banReason: row.banReason,
    banExpires: row.banExpires,
    twoFactorEnabled: row.twoFactorEnabled,
    lastLoginMethod: row.lastLoginMethod,
    dateOfBirth: row.dateOfBirth,
    bio: row.bio,
    bannerImage: row.bannerImage,
    imageOriginal: row.imageOriginal,
    bannerImageOriginal: row.bannerImageOriginal,
    themePreference: row.themePreference,
    localePreference: row.localePreference,
    legalAcceptedAt: row.legalAcceptedAt,
    legalVersion: row.legalVersion,
    isPrivate: row.isPrivate,
  });
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  for (let index = 0; index < 8; index += 1) {
    const person = await createTestUser({ username: `${PREFIX}-${index}` });
    users.push(person);
    await copyUser(person);
  }
  // A follows ring so some direct sends land active; a few blocks to exercise
  // the guard. Inserted directly on both stores so no notification is minted.
  for (let index = 0; index < users.length; index += 1) {
    const from = users[index];
    const to = users[(index + 1) % users.length];
    const at = new Date(Date.UTC(2026, 2, 1, 0, 0, index));
    await db.insert(d1Follow).values({ followerId: from.id, followingId: to.id, createdAt: at });
    await pgDatabase
      .insert(pg.follow)
      .values({ followerId: from.id, followingId: to.id, createdAt: at });
  }
  // A few notifications to read.
  for (let index = 0; index < 5; index += 1) {
    const row = {
      id: randomUUID(),
      recipientId: users[0].id,
      actorId: users[1].id,
      type: "follow" as const,
      createdAt: new Date(Date.UTC(2026, 3, 1, 0, 0, index)),
    };
    await db.insert(d1Notification).values(row);
    await pgDatabase.insert(pg.notification).values(row);
  }
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

type Outcome<T> = { ok: true; value: T } | { ok: false; code: string | undefined };

async function settle<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    if (error instanceof Error) {
      // SAFETY: oRPC errors carry their code as a string; a plain Error has none.
      const { code } = error as { code?: string };
      return { ok: false, code };
    }
    return { ok: false, code: undefined };
  }
}

function expectSameOutcome<T, U>(d1: Outcome<T>, offered: Outcome<U>, label: string) {
  expect(offered.ok, label).toBe(d1.ok);
  if (!d1.ok && !offered.ok) expect(offered.code, label).toBe(d1.code);
}

async function conversationIds(kind?: "direct" | "group"): Promise<string[]> {
  const rows = await db
    .select({ id: d1Conversation.id, kind: d1Conversation.kind })
    .from(d1Conversation);
  return rows.filter((row) => !kind || row.kind === kind).map((row) => row.id);
}

async function participantRows() {
  return db.select().from(d1Participant);
}

async function allMessageIds(): Promise<string[]> {
  return (await db.select({ id: d1Message.id }).from(d1Message)).map((row) => row.id);
}

function rememberConversation(id: string) {
  if (!conversations.includes(id)) conversations.push(id);
}

async function randomWrite(round: number): Promise<void> {
  const action = pick([
    "send",
    "send",
    "send",
    "sendImage",
    "open",
    "read",
    "delete",
    "accept",
    "decline",
    "join",
    "invite",
    "leave",
    "remove",
    "rename",
    "block",
    "unblock",
    "createGroup",
    "markNotifications",
  ] as const);
  const actor = pick(users);
  const label = `round ${round} ${action} as ${actor.id}`;
  const groups = await conversationIds("group");

  if (action === "send" || action === "sendImage") {
    const group = groups.length > 0 && chance(0.35) ? pick(groups) : null;
    const recipient = pick(users.filter((person) => person.id !== actor.id));
    const body = action === "sendImage" ? "" : pick(BODIES);
    const sendInput = action === "sendImage" ? { images: [pngFile()] } : { body };
    const d1 = await settle(() =>
      call(
        appRouter.message.send,
        group
          ? { conversationId: group, ...sendInput }
          : { recipientId: recipient.id, ...sendInput },
        { context: contextFor(actor) },
      ),
    );
    const messageId = d1.ok ? d1.value.id : randomUUID();
    const attachments: SendAttachmentInput[] = d1.ok
      ? d1.value.attachments.map((attachment) => ({
          id: attachment.id,
          kind: attachment.kind,
          mediaPath: attachment.url,
          contentType: attachment.contentType,
          byteSize: attachment.byteSize,
          position: attachment.position,
          width: attachment.width,
          height: attachment.height,
          durationMs: attachment.durationMs,
          videoId: null,
        }))
      : [];
    const uploadId =
      d1.ok && attachments.length > 0
        ? await beginMediaUpload(
            pgDatabase,
            `message:${messageId}`,
            attachments.map((attachment) => attachment.mediaPath),
          )
        : null;
    const pgArgs: SendMessageArgs = { senderId: actor.id, messageId, body };
    if (group) pgArgs.conversationId = group;
    else pgArgs.recipientId = recipient.id;
    if (d1.ok) pgArgs.conversationId = group ?? d1.value.conversationId;
    if (attachments.length > 0) pgArgs.attachments = attachments;
    if (uploadId) pgArgs.uploadId = uploadId;
    const offered = await settle(() => sendMessage(pgDatabase, pgArgs));
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value.id, label).toBe(d1.value.id);
      expect(offered.value.conversationId, label).toBe(d1.value.conversationId);
      messages.push(d1.value.id);
      rememberConversation(d1.value.conversationId);
    }
    return;
  }

  if (action === "createGroup") {
    const recipients = users
      .filter((person) => person.id !== actor.id)
      .filter(() => chance(0.5))
      .slice(0, 4);
    if (recipients.length === 0) recipients.push(users.find((person) => person.id !== actor.id)!);
    const name = `${PREFIX} group ${round}`;
    const d1 = await settle(() =>
      call(
        appRouter.message.createGroup,
        { name, recipientIds: recipients.map((person) => person.id) },
        { context: contextFor(actor) },
      ),
    );
    const groupArgs: CreateGroupArgs = {
      creatorId: actor.id,
      name,
      recipientIds: recipients.map((person) => person.id),
    };
    if (d1.ok) groupArgs.conversationId = d1.value.conversationId;
    const offered = await settle(() => createGroup(pgDatabase, groupArgs));
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value.conversationId, label).toBe(d1.value.conversationId);
      rememberConversation(d1.value.conversationId);
    }
    return;
  }

  if (action === "open") {
    const other = pick(users.filter((person) => person.id !== actor.id));
    expectSameOutcome(
      await settle(() =>
        call(
          appRouter.message.conversationWith,
          { userId: other.id },
          { context: contextFor(actor) },
        ),
      ),
      await settle(() => conversationWithUser(pgDatabase, actor.id, other.id)),
      label,
    );
    return;
  }

  if (action === "read") {
    const known = await allMessageIds();
    if (known.length === 0) return;
    const messageId = pick(known);
    const [row] = await db
      .select({ conversationId: d1Message.conversationId })
      .from(d1Message)
      .where(eq(d1Message.id, messageId));
    const conversationId = row?.conversationId;
    if (!conversationId) return;
    const d1 = await settle(() =>
      call(
        appRouter.message.markRead,
        { conversationId, lastSeenMessageId: messageId },
        { context: contextFor(actor) },
      ),
    );
    const offered = await settle(() =>
      markMessageRead(pgDatabase, {
        viewerId: actor.id,
        conversationId,
        lastSeenMessageId: messageId,
      }),
    );
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) expect(offered.value.advanced, label).toBe(d1.value.advanced);
    return;
  }

  if (action === "delete") {
    const known = await allMessageIds();
    if (known.length === 0) return;
    const messageId = pick(known);
    const d1 = await settle(() =>
      call(appRouter.message.deleteMessage, { messageId }, { context: d1Context(actor) }),
    );
    const offered = await settle(() => deleteMessage(pgDatabase, actor.id, messageId));
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value.deletedAt !== null, label).toBe(d1.value.deletedAt !== null);
    }
    return;
  }

  if (action === "accept") {
    const pending = (await participantRows()).filter(
      (row) => row.status === "pending" && row.membership === "joined",
    );
    if (pending.length === 0) return;
    const row = pick(pending);
    const d1 = await settle(() =>
      call(
        appRouter.message.accept,
        { conversationId: row.conversationId },
        { context: d1Context(users.find((person) => person.id === row.userId)!) },
      ),
    );
    const offered = await settle(() =>
      acceptMessageRequest(pgDatabase, row.userId, row.conversationId),
    );
    expectSameOutcome(d1, offered, label);
    return;
  }

  if (action === "decline") {
    const pending = (await participantRows()).filter(
      (row) =>
        row.status === "pending" && (row.membership === "joined" || row.membership === "invited"),
    );
    if (pending.length === 0) return;
    const row = pick(pending);
    const viewer = users.find((person) => person.id === row.userId)!;
    const d1 = await settle(() =>
      call(
        appRouter.message.decline,
        { conversationId: row.conversationId },
        { context: d1Context(viewer) },
      ),
    );
    const offered = await settle(() =>
      declineMessageRequest(pgDatabase, row.userId, row.conversationId),
    );
    expectSameOutcome(d1, offered, label);
    return;
  }

  if (action === "join") {
    const invited = (await participantRows()).filter((row) => row.membership === "invited");
    if (invited.length === 0) return;
    const row = pick(invited);
    const viewer = users.find((person) => person.id === row.userId)!;
    const confirmBlocked = chance(0.5);
    const d1 = await settle(() =>
      call(
        appRouter.message.join,
        { conversationId: row.conversationId, confirmBlocked },
        { context: d1Context(viewer) },
      ),
    );
    const offered = await settle(() =>
      joinGroup(pgDatabase, {
        conversationId: row.conversationId,
        userId: row.userId,
        confirmBlocked,
      }),
    );
    expectSameOutcome(d1, offered, label);
    if (d1.ok && offered.ok) {
      expect(offered.value.requiresConfirmation, label).toBe(d1.value.requiresConfirmation);
    }
    return;
  }

  if (action === "invite") {
    if (groups.length === 0) return;
    const group = pick(groups);
    const target = pick(users);
    const d1 = await settle(() =>
      call(
        appRouter.message.invite,
        { conversationId: group, userId: target.id },
        { context: contextFor(actor) },
      ),
    );
    const offered = await settle(() =>
      inviteToGroup(pgDatabase, { conversationId: group, actorId: actor.id, userId: target.id }),
    );
    expectSameOutcome(d1, offered, label);
    return;
  }

  if (action === "leave" || action === "remove") {
    if (groups.length === 0) return;
    const group = pick(groups);
    const members = (await participantRows()).filter(
      (row) => row.conversationId === group && row.membership === "joined",
    );
    if (members.length === 0) return;
    if (action === "leave") {
      const row = pick(members);
      const viewer = users.find((person) => person.id === row.userId)!;
      const d1 = await settle(() =>
        call(
          appRouter.message.leaveGroup,
          { conversationId: group },
          { context: d1Context(viewer) },
        ),
      );
      const offered = await settle(() => leaveGroup(pgDatabase, group, row.userId));
      expectSameOutcome(d1, offered, label);
      return;
    }
    if (members.length < 2) return;
    const member = pick(members);
    const target = pick(members.filter((row) => row.userId !== member.userId));
    const viewer = users.find((person) => person.id === member.userId)!;
    const d1 = await settle(() =>
      call(
        appRouter.message.removeMember,
        { conversationId: group, userId: target.userId },
        { context: d1Context(viewer) },
      ),
    );
    const offered = await settle(() =>
      removeGroupMember(pgDatabase, group, member.userId, target.userId),
    );
    expectSameOutcome(d1, offered, label);
    return;
  }

  if (action === "rename") {
    if (groups.length === 0) return;
    const group = pick(groups);
    const members = (await participantRows()).filter(
      (row) => row.conversationId === group && row.membership === "joined",
    );
    if (members.length === 0) return;
    const row = pick(members);
    const viewer = users.find((person) => person.id === row.userId)!;
    const name = `${PREFIX} renamed ${round}`;
    const d1 = await settle(() =>
      call(
        appRouter.message.renameGroup,
        { conversationId: group, name },
        { context: d1Context(viewer) },
      ),
    );
    const offered = await settle(() =>
      renameGroup(pgDatabase, { conversationId: group, actorId: row.userId, name }),
    );
    expectSameOutcome(d1, offered, label);
    return;
  }

  if (action === "block" || action === "unblock") {
    const other = pick(users.filter((person) => person.id !== actor.id));
    const procedure =
      action === "block" ? appRouter.moderation.block : appRouter.moderation.unblock;
    const d1 = await settle(() =>
      // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
      call(procedure as never, { userId: other.id }, { context: contextFor(actor) }),
    );
    const offered =
      action === "block"
        ? await settle(() => blockUser(pgDatabase, actor.id, other.id))
        : await settle(() => unblockUser(pgDatabase, actor.id, other.id));
    expectSameOutcome<unknown, unknown>(d1, offered, label);
    return;
  }

  const d1 = await settle(() =>
    call(appRouter.notification.markRead, {}, { context: d1Context(actor) }),
  );
  const offered = await settle(() => markNotificationsRead(pgDatabase, actor.id));
  expectSameOutcome(d1, offered, label);
  if (d1.ok && offered.ok) expect(offered.value.read, label).toBe(d1.value.read);
}

it("applies 300 random writes to both stores with the same outcomes", async () => {
  for (let round = 0; round < 300; round += 1) {
    await randomWrite(round);
  }
}, 120_000);

async function copyClocks() {
  const messagesRows = await db
    .select({ id: d1Message.id, createdAt: d1Message.createdAt, deletedAt: d1Message.deletedAt })
    .from(d1Message);
  await pgDb.pool.query(
    `update message m set created_at = c.created_at, deleted_at = c.deleted_at
     from jsonb_to_recordset($1::jsonb)
       as c(id text, created_at timestamptz, deleted_at timestamptz)
     where m.id = c.id`,
    [
      JSON.stringify(
        messagesRows.map((row) => ({
          id: row.id,
          created_at: row.createdAt,
          deleted_at: row.deletedAt,
        })),
      ),
    ],
  );

  const conversationRows = await db
    .select({
      id: d1Conversation.id,
      createdAt: d1Conversation.createdAt,
      lastMessageAt: d1Conversation.lastMessageAt,
    })
    .from(d1Conversation);
  await pgDb.pool.query(
    `update conversation c set created_at = x.created_at, last_message_at = x.last_message_at
     from jsonb_to_recordset($1::jsonb)
       as x(id text, created_at timestamptz, last_message_at timestamptz)
     where c.id = x.id`,
    [
      JSON.stringify(
        conversationRows.map((row) => ({
          id: row.id,
          created_at: row.createdAt,
          last_message_at: row.lastMessageAt,
        })),
      ),
    ],
  );

  const participantRows = await db
    .select({
      conversationId: d1Participant.conversationId,
      userId: d1Participant.userId,
      invitedAt: d1Participant.invitedAt,
      departedAt: d1Participant.departedAt,
      lastReadAt: d1Participant.lastReadAt,
      createdAt: d1Participant.createdAt,
    })
    .from(d1Participant);
  await pgDb.pool.query(
    `update conversation_participant p
     set invited_at = x.invited_at, departed_at = x.departed_at,
       last_read_at = x.last_read_at, created_at = x.created_at
     from jsonb_to_recordset($1::jsonb)
       as x(conversation_id text, user_id text, invited_at timestamptz,
            departed_at timestamptz, last_read_at timestamptz, created_at timestamptz)
     where p.conversation_id = x.conversation_id and p.user_id = x.user_id`,
    [
      JSON.stringify(
        participantRows.map((row) => ({
          conversation_id: row.conversationId,
          user_id: row.userId,
          invited_at: row.invitedAt,
          departed_at: row.departedAt,
          last_read_at: row.lastReadAt,
          created_at: row.createdAt,
        })),
      ),
    ],
  );

  const attachmentRows = await db
    .select({ id: d1MessageAttachment.id, createdAt: d1MessageAttachment.createdAt })
    .from(d1MessageAttachment);
  await pgDb.pool.query(
    `update message_attachment a set created_at = x.created_at
     from jsonb_to_recordset($1::jsonb) as x(id text, created_at timestamptz)
     where a.id = x.id`,
    [JSON.stringify(attachmentRows.map((row) => ({ id: row.id, created_at: row.createdAt })))],
  );

  const noticeRows = await db
    .select({ id: d1Notification.id, createdAt: d1Notification.createdAt })
    .from(d1Notification);
  await pgDb.pool.query(
    `update notification n set created_at = x.created_at
     from jsonb_to_recordset($1::jsonb) as x(id text, created_at timestamptz)
     where n.id = x.id`,
    [JSON.stringify(noticeRows.map((row) => ({ id: row.id, created_at: row.createdAt })))],
  );

  const blockRows = await db.select().from(d1Block);
  await pgDb.pool.query(
    `update user_block b set created_at = x.created_at
     from jsonb_to_recordset($1::jsonb)
       as x(blocker_id text, blocked_id text, created_at timestamptz)
     where b.blocker_id = x.blocker_id and b.blocked_id = x.blocked_id`,
    [
      JSON.stringify(
        blockRows.map((row) => ({
          blocker_id: row.blockerId,
          blocked_id: row.blockedId,
          created_at: row.createdAt,
        })),
      ),
    ],
  );

  const seenRows = await db.select().from(d1NotificationLastSeen);
  for (const row of seenRows) {
    await pgDatabase
      .update(pg.notificationLastSeen)
      .set({ seenAt: row.seenAt })
      .where(eq(pg.notificationLastSeen.recipientId, row.recipientId));
  }
}

function sorted<T>(rows: T[], key: (row: T) => string) {
  return [...rows].sort((a, b) => key(a).localeCompare(key(b)));
}

it("matches every table's final rows and every read for every viewer", async () => {
  await copyClocks();

  const check = async <A, B>(
    label: string,
    d1: () => Promise<A[]>,
    offered: () => Promise<B[]>,
  ) => {
    expect(sorted(await offered(), String), label).toEqual(sorted(await d1(), String));
  };
  void check;

  const d1Users = await db
    .select()
    .from(d1User)
    .where(
      inArray(
        d1User.id,
        users.map((u) => u.id),
      ),
    );
  const pgUsers = await pgDatabase
    .select()
    .from(pg.user)
    .where(
      inArray(
        pg.user.id,
        users.map((u) => u.id),
      ),
    );
  expect(
    sorted(
      pgUsers.map((row) => ({ ...row })),
      (row) => row.id,
    ),
  ).toEqual(
    sorted(
      d1Users.map((row) => ({ ...row })),
      (row) => row.id,
    ),
  );

  expect(
    sorted(await pgDatabase.select().from(pg.follow), (r) => `${r.followerId}:${r.followingId}`),
  ).toEqual(sorted(await db.select().from(d1Follow), (r) => `${r.followerId}:${r.followingId}`));
  expect(
    sorted(await pgDatabase.select().from(pg.userBlock), (r) => `${r.blockerId}:${r.blockedId}`),
  ).toEqual(sorted(await db.select().from(d1Block), (r) => `${r.blockerId}:${r.blockedId}`));
  expect(sorted(await pgDatabase.select().from(pg.conversation), (r) => r.id)).toEqual(
    sorted(await db.select().from(d1Conversation), (r) => r.id),
  );
  expect(
    sorted(
      await pgDatabase.select().from(pg.conversationParticipant),
      (r) => `${r.conversationId}:${r.userId}`,
    ),
  ).toEqual(
    sorted(await db.select().from(d1Participant), (r) => `${r.conversationId}:${r.userId}`),
  );
  expect(sorted(await pgDatabase.select().from(pg.message), (r) => r.id)).toEqual(
    sorted(await db.select().from(d1Message), (r) => r.id),
  );
  expect(sorted(await pgDatabase.select().from(pg.messageAttachment), (r) => r.id)).toEqual(
    sorted(await db.select().from(d1MessageAttachment), (r) => r.id),
  );
  expect(sorted(await pgDatabase.select().from(pg.notification), (r) => r.id)).toEqual(
    sorted(await db.select().from(d1Notification), (r) => r.id),
  );
  expect(
    sorted(await pgDatabase.select().from(pg.notificationLastSeen), (r) => r.recipientId),
  ).toEqual(sorted(await db.select().from(d1NotificationLastSeen), (r) => r.recipientId));

  const conversationRows = await db.select({ id: d1Conversation.id }).from(d1Conversation);
  const attachmentRows = await db
    .select({ mediaPath: d1MessageAttachment.mediaPath })
    .from(d1MessageAttachment);

  for (const viewer of users) {
    const inbox = await walk((cursor) =>
      call(appRouter.message.conversations, { cursor, limit: 3 }, { context: d1Context(viewer) }),
    );
    const pgInbox = await walk((cursor) =>
      listConversations(pgDatabase, { viewerId: viewer.id, cursor, limit: 3 }),
    );
    expect(pgInbox, `inbox ${viewer.id}`).toEqual(inbox);

    const requests = await walk((cursor) =>
      call(appRouter.message.requests, { cursor, limit: 3 }, { context: d1Context(viewer) }),
    );
    const pgRequests = await walk((cursor) =>
      listMessageRequests(pgDatabase, { viewerId: viewer.id, cursor, limit: 3 }),
    );
    expect(pgRequests, `requests ${viewer.id}`).toEqual(requests);

    expect(await messageUnreadCount(pgDatabase, viewer.id), `badge ${viewer.id}`).toEqual(
      await call(appRouter.message.unreadCount, {}, { context: d1Context(viewer) }),
    );

    for (const other of users) {
      expect(
        await conversationWithUser(pgDatabase, viewer.id, other.id),
        `open ${viewer.id} ${other.id}`,
      ).toEqual(
        await call(
          appRouter.message.conversationWith,
          { userId: other.id },
          { context: d1Context(viewer) },
        ),
      );
    }

    for (const conversation of conversationRows) {
      const d1Thread = await settle(() =>
        walk((cursor) =>
          call(
            appRouter.message.thread,
            { conversationId: conversation.id, cursor, limit: 3 },
            { context: d1Context(viewer) },
          ),
        ),
      );
      const pgThread = await settle(() =>
        walk((cursor) =>
          getMessageThread(pgDatabase, {
            viewerId: viewer.id,
            conversationId: conversation.id,
            cursor,
            limit: 3,
          }),
        ),
      );
      expect(pgThread, `thread ${conversation.id} ${viewer.id}`).toEqual(d1Thread);
    }

    expect(
      await walk((cursor) =>
        listNotifications(pgDatabase, { viewerId: viewer.id, cursor, limit: 3 }),
      ),
      `notifications ${viewer.id}`,
    ).toEqual(
      await walk((cursor) =>
        call(appRouter.notification.list, { cursor, limit: 3 }, { context: d1Context(viewer) }),
      ),
    );

    expect(
      await unreadNotificationCount(pgDatabase, viewer.id),
      `notification badge ${viewer.id}`,
    ).toEqual(await call(appRouter.notification.unreadCount, {}, { context: d1Context(viewer) }));

    for (const attachment of attachmentRows) {
      const key = attachment.mediaPath.replace(/^\/media\//, "");
      expect(await pgCanView(pgDatabase, key, viewer.id), `media ${key} ${viewer.id}`).toBe(
        await d1CanView(db, key, viewer.id),
      );
    }
  }
}, 120_000);

async function walk<T extends { nextCursor: string | null }>(
  fetch: (cursor?: string) => Promise<T>,
): Promise<T[]> {
  const pages: T[] = [];
  let cursor: string | undefined;
  for (let index = 0; index < 100; index += 1) {
    const page = await fetch(cursor);
    pages.push(page);
    if (!page.nextCursor) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("page walk did not terminate");
}
