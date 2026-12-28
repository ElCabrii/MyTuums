import { NULL_CHARACTER_MESSAGE } from "@my-tuums/auth/rules";
import { conversation, message, messageAttachment, user, video } from "@my-tuums/db/schema";
import { eq } from "drizzle-orm";
import { beforeEach, expect, it } from "vitest";
import type { z } from "zod";
import { MESSAGE_VOICE_MAX_DURATION_MS } from "../constants.js";
import { followUser } from "../follow-lifecycle.js";
import { api } from "../testing/api.js";
import type { RateLimiter } from "../rate-limit.js";
import {
  contextFor,
  createTestUser,
  nextMillisecond,
  recordedMessageEvents,
  setUserBan,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { fillProfile, restRequest } from "../testing/rest.js";
import { db } from "../testing/runtime.js";
import { restErrorSchema } from "./contract.js";
import {
  conversationPageSchema,
  conversationRefSchema,
  conversationWithUserSchema,
  deletedMessageSchema,
  joinResultSchema,
  messageRequestPageSchema,
  messageRoutes,
  readCursorSchema,
  sentMessageSchema,
  threadPageSchema,
  unreadCountSchema,
} from "./messages/contract.js";

const root = "/api/v1";

beforeEach(truncateAll);

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
  "base64",
);
const png = (name = "photo.png") => new File([PNG], name, { type: "image/png" });
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04]);
const voice = () => new File([WEBM], "note.webm", { type: "audio/webm" });

function form(fields: Record<string, string | File | File[]>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const part of Array.isArray(value) ? value : [value]) data.append(key, part);
  }
  return { method: "POST", body: data };
}

function json(method: string, body: Record<string, string | boolean | string[]>): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function success<Schema extends z.ZodType>(
  pending: Response | Promise<Response>,
  schema: Schema,
): Promise<z.output<Schema>> {
  const response = await pending;
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(200);
  const parsed = schema.parse(body);
  expect(parsed).toEqual(body);
  return parsed;
}

async function failure(
  pending: Response | Promise<Response>,
  status: number,
  code: string,
  message?: string,
) {
  const response = await pending;
  const body: unknown = await response.json();
  expect(response.status, JSON.stringify(body)).toBe(status);
  const { error } = restErrorSchema.parse(body);
  expect(error.code).toBe(code);
  if (message) expect(error.message).toBe(message);
}

/** What the wire shows of a stored message, read from its row and its files' rows. */
async function storedMessage(id: string) {
  const [row] = await db.select().from(message).where(eq(message.id, id));
  const files = await db
    .select()
    .from(messageAttachment)
    .where(eq(messageAttachment.messageId, id))
    .orderBy(messageAttachment.position);
  return {
    id,
    senderId: row.senderId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    attachments: files.map((file) => ({
      id: file.id,
      kind: file.kind,
      url: file.mediaPath,
      contentType: file.contentType,
      byteSize: file.byteSize,
      position: file.position,
      width: file.width,
      height: file.height,
      durationMs: file.durationMs,
      video: null,
    })),
  };
}

/** The same message as an item of its thread; every sender here keeps the harness's name. */
const threadItem = async (id: string) => ({
  ...(await storedMessage(id)),
  senderName: "Vitest User",
  senderDeleted: false,
  deletedAt: null,
});

const send = (user: TestUser, fields: Record<string, string | File | File[]>) =>
  restRequest(`${root}/messages`, form(fields), user);

/** A recipient that follows the sender, so the first send lands in their inbox. */
async function followedPair() {
  const [sender, recipient] = await Promise.all([createTestUser(), createTestUser()]);
  await followUser(recipient.context.db, recipient.id, sender.id);
  return { sender, recipient };
}

it("answers 401 to every message route when signed out", async () => {
  const id = crypto.randomUUID();
  for (const route of messageRoutes) {
    const path = route.path
      .replace("{conversationId}", id)
      .replace("{messageId}", id)
      .replace("{userId}", "someone");
    const response = await restRequest(path, { method: route.method.toUpperCase() });
    expect(response.status, `${route.method} ${route.path}`).toBe(401);
  }
});

it("sends text, images and a voice note over multipart, and reads the conversation back", async () => {
  const { sender, recipient } = await followedPair();
  const { card } = await fillProfile(sender);

  // Kotlin's generated client sends these empty parts for the options left out.
  const unset = { conversationId: "", images: "", voice: "", voiceDurationMs: "", videoId: "" };
  const text = await success(
    send(sender, { recipientId: recipient.id, body: "  hi  ", ...unset }),
    sentMessageSchema,
  );
  expect(text).toMatchObject({ body: "hi", senderId: sender.id, attachments: [] });
  const conversationId = text.conversationId;
  await nextMillisecond();

  const photos = await success(
    send(sender, {
      recipientId: recipient.id,
      body: "two photos",
      images: [png(), png("b.png")],
    }),
    sentMessageSchema,
  );
  expect(photos.attachments.map(({ kind, position, width }) => [kind, position, width])).toEqual([
    ["image", 0, 2],
    ["image", 1, 2],
  ]);
  for (const attachment of photos.attachments) {
    expect(testStorageObjects.has(attachment.url.slice("/media/".length))).toBe(true);
  }

  // A direct conversation's id alone is not a group: the send must name the recipient.
  await failure(send(sender, { conversationId, body: "x" }), 404, "NOT_FOUND");
  await nextMillisecond();
  const voiceNote = await success(
    send(sender, { recipientId: recipient.id, voice: voice(), voiceDurationMs: "4200" }),
    sentMessageSchema,
  );
  expect(voiceNote.attachments[0]).toMatchObject({ kind: "voice", durationMs: 4200 });
  for (const sent of [text, photos, voiceNote]) {
    expect(sent).toEqual({ ...(await storedMessage(sent.id)), conversationId });
  }

  // Having read the first message only.
  const { lastReadAt } = await success(
    restRequest(
      `${root}/conversations/${conversationId}/read-cursor`,
      json("PUT", { lastSeenMessageId: text.id }),
      recipient,
    ),
    readCursorSchema,
  );
  expect(lastReadAt).toBe(text.createdAt);

  const thread = await success(
    restRequest(`${root}/conversations/${conversationId}/messages?limit=2`, {}, recipient),
    threadPageSchema,
  );
  expect(thread.nextCursor).not.toBeNull();
  expect(thread).toEqual({
    conversationId,
    lastReadAt,
    hidden: false,
    group: null,
    user: card,
    items: [await threadItem(voiceNote.id), await threadItem(photos.id)],
    nextCursor: thread.nextCursor,
  });
  const next = await success(
    restRequest(
      `${root}/conversations/${conversationId}/messages?cursor=${encodeURIComponent(thread.nextCursor ?? "")}`,
      {},
      recipient,
    ),
    threadPageSchema,
  );
  expect(next.items.map(({ id, body }) => ({ id, body }))).toEqual([{ id: text.id, body: "hi" }]);
  expect(next.nextCursor).toBeNull();

  expect(
    await success(restRequest(`${root}/conversations`, {}, recipient), conversationPageSchema),
  ).toEqual({
    items: [
      {
        conversationId,
        lastMessageAt: voiceNote.createdAt,
        lastReadAt,
        unreadCount: 2,
        user: card,
        group: null,
        lastMessage: {
          conversationId,
          senderId: sender.id,
          body: "",
          mediaKind: "voice",
          createdAt: voiceNote.createdAt,
        },
      },
    ],
    nextCursor: null,
  });
  expect(
    await success(restRequest(`${root}/messages/unread-count`, {}, recipient), unreadCountSchema),
  ).toEqual({ unreadCount: 2, requestCount: 0 });
  expect(
    await success(
      restRequest(`${root}/users/${sender.id}/conversation`, {}, recipient),
      conversationWithUserSchema,
    ),
  ).toEqual({ conversationId, hidden: false, user: card });
  expect(await db.select().from(messageAttachment)).toHaveLength(3);
});

it("a video message carries its playback fields", async () => {
  const { sender, recipient } = await followedPair();
  const sent = await success(
    send(sender, { recipientId: recipient.id, body: "watch" }),
    sentMessageSchema,
  );
  const videoId = crypto.randomUUID();
  await db.insert(video).values({
    id: videoId,
    authorId: sender.id,
    state: "ready",
    byteSize: 9,
    streamCreatorId: `test:${videoId}`,
    streamUid: videoId,
    playbackWidth: 640,
    playbackHeight: 360,
    playbackDurationSeconds: 12.5,
    expiresAt: new Date(),
  });
  const folder = `/media/messages/${videoId}`;
  await db.insert(messageAttachment).values({
    messageId: sent.id,
    kind: "video",
    mediaPath: `${folder}/master.m3u8`,
    contentType: "application/vnd.apple.mpegurl",
    videoId,
    byteSize: 9,
  });

  const thread = await success(
    restRequest(`${root}/conversations/${sent.conversationId}/messages`, {}, recipient),
    threadPageSchema,
  );
  const item = await threadItem(sent.id);
  expect(thread.items).toEqual([
    {
      ...item,
      attachments: [
        {
          ...item.attachments[0],
          width: 640,
          height: 360,
          video: {
            state: "ready",
            duration: 12.5,
            posterUrl: `${folder}/cover.jpg`,
            previewUrl: `${folder}/previews.vtt`,
            captionUrl: null,
            captionLanguage: null,
          },
        },
      ],
    },
  ]);
});

it("keeps the send checks and their order, all before a byte is stored", async () => {
  const [sender, recipient, blocker, outsider] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  const group = await api.message.createGroup(contextFor(sender), {
    name: "Closed",
    recipientIds: [recipient.id],
  });
  await api.moderation.block(contextFor(blocker), { userId: sender.id });
  const refuse = (user: TestUser, fields: Record<string, string | File | File[]>) =>
    send(user, { images: [png()], ...fields });

  // A missing and a blocked recipient answer the same 404.
  await failure(refuse(sender, { recipientId: "no-such-user" }), 404, "NOT_FOUND", "No such user.");
  await failure(refuse(sender, { recipientId: blocker.id }), 404, "NOT_FOUND", "No such user.");
  await failure(refuse(outsider, { conversationId: group.conversationId }), 404, "NOT_FOUND");
  await failure(
    refuse(sender, { recipientId: sender.id }),
    400,
    "BAD_REQUEST",
    "You can't message yourself.",
  );
  expect(testStorageObjects.size).toBe(0);

  // A banned sender is refused first, even toward a missing recipient.
  await setUserBan(sender.id, { reason: "spam", expiresAt: null });
  await failure(
    refuse(sender, { recipientId: "no-such-user" }),
    403,
    "FORBIDDEN",
    "Your account can't send messages.",
  );
  expect(testStorageObjects.size).toBe(0);
  await setUserBan(sender.id, { reason: "", expiresAt: new Date(0) });

  // Shape refusals: one media kind, something to send, a duration, a target, no NUL.
  await failure(send(sender, { recipientId: recipient.id }), 400, "BAD_REQUEST");
  await failure(
    send(sender, {
      recipientId: recipient.id,
      images: [png()],
      voice: voice(),
      voiceDurationMs: "1000",
    }),
    400,
    "BAD_REQUEST",
  );
  await failure(send(sender, { recipientId: recipient.id, voice: voice() }), 400, "BAD_REQUEST");
  await failure(send(sender, { body: "no target" }), 400, "BAD_REQUEST");
  await failure(
    send(sender, { recipientId: recipient.id, body: "x", extra: "y" }),
    400,
    "BAD_REQUEST",
  );
  await failure(
    send(sender, { recipientId: recipient.id, body: "a\u0000b" }),
    400,
    "BAD_REQUEST",
    NULL_CHARACTER_MESSAGE,
  );
  await failure(send(sender, { recipientId: "a\u0000b", body: "x" }), 400, "BAD_REQUEST");
  await failure(
    send(sender, {
      recipientId: recipient.id,
      images: [new File(["nope"], "x.png", { type: "image/png" })],
    }),
    400,
    "BAD_REQUEST",
    "That file doesn't look like an image.",
  );
  expect(testStorageObjects.size).toBe(0);
});

it("refuses media past its limits with a 400 and stores nothing", async () => {
  const { sender, recipient } = await followedPair();
  const to = { recipientId: recipient.id };
  const fakeAudio = new File([PNG], "fake.webm", { type: "audio/webm" });

  await failure(
    send(sender, { ...to, images: [1, 2, 3, 4, 5].map((n) => png(`${n}.png`)) }),
    400,
    "BAD_REQUEST",
  );
  await failure(
    send(sender, { ...to, voice: fakeAudio, voiceDurationMs: "1000" }),
    400,
    "BAD_REQUEST",
    "That file doesn't look like a voice message.",
  );
  await failure(
    send(sender, {
      ...to,
      voice: voice(),
      voiceDurationMs: String(MESSAGE_VOICE_MAX_DURATION_MS + 2001),
    }),
    400,
    "BAD_REQUEST",
  );
  expect(testStorageObjects.size).toBe(0);
  expect(await db.select().from(messageAttachment)).toEqual([]);
});

it("refuses a group name with hidden characters", async () => {
  const { sender, recipient } = await followedPair();
  for (const name of ["\u202EpuorG", "\u3164"]) {
    const body = { name, recipientIds: [recipient.id] };
    await failure(restRequest(`${root}/groups`, json("POST", body), sender), 400, "BAD_REQUEST");
  }
});

it("counts text length in UTF-16 units", async () => {
  const { sender, recipient } = await followedPair();
  const to = { recipientId: recipient.id };
  // 2000 emoji are 2000 code points but 4000 units: over the 2000-unit limit.
  await failure(send(sender, { ...to, body: "😀".repeat(2000) }), 400, "BAD_REQUEST");
  await failure(send(sender, { ...to, body: "😀".repeat(1001) }), 400, "BAD_REQUEST");
  await success(send(sender, { ...to, body: "a".repeat(2000) }), sentMessageSchema);
  await success(send(sender, { ...to, body: "😀".repeat(1000) }), sentMessageSchema);

  // 80 emoji are 160 units: over the 80-unit group name limit.
  const name = "😀".repeat(80);
  await failure(
    restRequest(`${root}/groups`, json("POST", { name, recipientIds: [recipient.id] }), sender),
    400,
    "BAD_REQUEST",
  );
  const { conversationId } = await success(
    restRequest(
      `${root}/groups`,
      json("POST", { name: "😀".repeat(40), recipientIds: [recipient.id] }),
      sender,
    ),
    conversationRefSchema,
  );
  await failure(
    restRequest(`${root}/groups/${conversationId}`, json("PATCH", { name }), sender),
    400,
    "BAD_REQUEST",
  );
});

it("answers the message actions and publishes their events", async () => {
  const { sender, recipient } = await followedPair();
  const stranger = await createTestUser();
  const { card } = await fillProfile(stranger);
  const first = await success(
    send(stranger, { recipientId: recipient.id, body: "may I?" }),
    sentMessageSchema,
  );

  const requests = await success(
    restRequest(`${root}/message-requests`, {}, recipient),
    messageRequestPageSchema,
  );
  expect(requests).toEqual({
    items: [
      {
        conversationId: first.conversationId,
        lastMessageAt: first.createdAt,
        user: card,
        group: null,
        lastMessage: {
          conversationId: first.conversationId,
          senderId: stranger.id,
          body: "may I?",
          mediaKind: null,
          createdAt: first.createdAt,
        },
      },
    ],
    nextCursor: null,
  });

  recordedMessageEvents.length = 0;
  await success(
    restRequest(
      `${root}/message-requests/${first.conversationId}/accept`,
      { method: "PUT" },
      recipient,
    ),
    conversationRefSchema,
  );
  expect(recordedMessageEvents).toEqual([
    { userId: recipient.id, event: { kind: "conversation", conversationId: first.conversationId } },
  ]);
  await failure(
    restRequest(
      `${root}/message-requests/${first.conversationId}/accept`,
      { method: "PUT" },
      recipient,
    ),
    404,
    "NOT_FOUND",
    "No such message request.",
  );

  // Mark read: advances once, then holds, and only an advance publishes.
  const cursor = `${root}/conversations/${first.conversationId}/read-cursor`;
  recordedMessageEvents.length = 0;
  const read = await success(
    restRequest(cursor, json("PUT", { lastSeenMessageId: first.id }), recipient),
    readCursorSchema,
  );
  expect(read).toEqual({ lastReadAt: first.createdAt, advanced: true });
  expect(recordedMessageEvents).toEqual([
    { userId: recipient.id, event: { kind: "read", conversationId: first.conversationId } },
  ]);
  recordedMessageEvents.length = 0;
  expect(
    (
      await success(
        restRequest(cursor, json("PUT", { lastSeenMessageId: first.id }), recipient),
        readCursorSchema,
      )
    ).advanced,
  ).toBe(false);
  expect(recordedMessageEvents).toEqual([]);
  await failure(
    restRequest(cursor, json("PUT", { lastSeenMessageId: crypto.randomUUID() }), recipient),
    404,
    "NOT_FOUND",
  );

  // Delete: the sender only; both sides hear about it.
  await failure(
    restRequest(`${root}/messages/${first.id}`, { method: "DELETE" }, recipient),
    404,
    "NOT_FOUND",
  );
  recordedMessageEvents.length = 0;
  const deleted = await success(
    restRequest(`${root}/messages/${first.id}`, { method: "DELETE" }, stranger),
    deletedMessageSchema,
  );
  const [{ deletedAt }] = await db.select().from(message).where(eq(message.id, first.id));
  expect(deletedAt).not.toBeNull();
  const tombstone = { id: first.id, deletedAt: deletedAt?.toISOString() };
  expect(deleted).toEqual({ ...tombstone, conversationId: first.conversationId });
  const emptied = await success(
    restRequest(`${root}/conversations/${first.conversationId}/messages`, {}, recipient),
    threadPageSchema,
  );
  expect(emptied.items).toEqual([{ ...(await threadItem(first.id)), ...tombstone, body: null }]);
  expect(new Set(recordedMessageEvents.map(({ userId }) => userId))).toEqual(
    new Set([stranger.id, recipient.id]),
  );
  await success(
    restRequest(`${root}/messages/${first.id}`, { method: "DELETE" }, stranger),
    deletedMessageSchema,
  );

  // Hide is idempotent and a foreign conversation is a plain 404.
  const mine = await success(
    send(sender, { recipientId: recipient.id, body: "hello" }),
    sentMessageSchema,
  );
  recordedMessageEvents.length = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await success(
      restRequest(`${root}/conversations/${mine.conversationId}`, { method: "DELETE" }, recipient),
      conversationRefSchema,
    );
  }
  expect(recordedMessageEvents).toHaveLength(2);
  const hiddenThread = await success(
    restRequest(`${root}/conversations/${mine.conversationId}/messages`, {}, recipient),
    threadPageSchema,
  );
  expect(hiddenThread.hidden).toBe(true);
  await failure(
    restRequest(`${root}/conversations/${mine.conversationId}/messages`, {}, stranger),
    404,
    "NOT_FOUND",
    "This conversation doesn't exist.",
  );
  await failure(
    restRequest(`${root}/conversations/${mine.conversationId}`, { method: "DELETE" }, stranger),
    404,
    "NOT_FOUND",
  );

  // Decline hides a request for the decliner only.
  const other = await createTestUser();
  const ask = await success(
    send(other, { recipientId: recipient.id, body: "hey" }),
    sentMessageSchema,
  );
  await success(
    restRequest(`${root}/message-requests/${ask.conversationId}`, { method: "DELETE" }, recipient),
    conversationRefSchema,
  );
  expect(
    (
      await success(
        restRequest(`${root}/message-requests`, {}, recipient),
        messageRequestPageSchema,
      )
    ).items,
  ).toEqual([]);
});

it("runs a group through create, invite, join, rename, remove and leave", async () => {
  const [owner, invited, blockedByMember, friend] = await Promise.all([
    createTestUser(),
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ]);
  const members = `${root}/groups`;
  const cards = new Map<string, Awaited<ReturnType<typeof fillProfile>>["card"]>();
  for (const account of [owner, invited, blockedByMember]) {
    cards.set(account.id, (await fillProfile(account)).card);
  }
  // Members come in id order; the database sorts them, as its collation is its own.
  const idOrder = await db.select({ id: user.id }).from(user).orderBy(user.id);
  const cardsOf = (...accounts: TestUser[]) =>
    idOrder
      .filter(({ id }) => accounts.some((account) => account.id === id))
      .map(({ id }) => cards.get(id));

  await failure(
    restRequest(members, json("POST", { name: "  ", recipientIds: [invited.id] }), owner),
    400,
    "BAD_REQUEST",
  );
  await failure(
    restRequest(members, json("POST", { name: "Crew", recipientIds: [] }), owner),
    400,
    "BAD_REQUEST",
  );
  await failure(
    restRequest(members, json("POST", { name: "Cr\u0000ew", recipientIds: [invited.id] }), owner),
    400,
    "BAD_REQUEST",
    NULL_CHARACTER_MESSAGE,
  );

  recordedMessageEvents.length = 0;
  const { conversationId } = await success(
    restRequest(
      members,
      json("POST", { name: "Crew", recipientIds: [invited.id, invited.id] }),
      owner,
    ),
    conversationRefSchema,
  );
  expect(new Set(recordedMessageEvents.map(({ userId }) => userId))).toEqual(
    new Set([owner.id, invited.id]),
  );

  // An invitation is a request without a sender or a message.
  const [{ lastMessageAt }] = await db
    .select()
    .from(conversation)
    .where(eq(conversation.id, conversationId));
  expect(
    await success(restRequest(`${root}/message-requests`, {}, invited), messageRequestPageSchema),
  ).toEqual({
    items: [
      {
        conversationId,
        lastMessageAt: lastMessageAt.toISOString(),
        user: null,
        group: { name: "Crew", members: cardsOf(owner) },
        lastMessage: null,
      },
    ],
    nextCursor: null,
  });

  const group = `${members}/${conversationId}`;
  await failure(restRequest(`${group}/members/me`, json("PUT", {}), friend), 409, "CONFLICT");
  expect(
    await success(restRequest(`${group}/members/me`, json("PUT", {}), invited), joinResultSchema),
  ).toEqual({ conversationId, requiresConfirmation: false });

  // A block between the invitee and a member asks for confirmation first.
  await api.moderation.block(contextFor(blockedByMember), { userId: owner.id });
  recordedMessageEvents.length = 0;
  await success(
    restRequest(`${group}/invitations/${blockedByMember.id}`, { method: "PUT" }, owner),
    conversationRefSchema,
  );
  await success(
    restRequest(`${group}/invitations/${blockedByMember.id}`, { method: "PUT" }, owner),
    conversationRefSchema,
  );
  expect(recordedMessageEvents).toEqual([
    {
      userId: blockedByMember.id,
      event: { kind: "conversation", conversationId },
    },
  ]);
  expect(
    await success(
      restRequest(`${group}/members/me`, json("PUT", {}), blockedByMember),
      joinResultSchema,
    ),
  ).toEqual({ conversationId, requiresConfirmation: true });
  expect(
    await success(
      restRequest(`${group}/members/me`, json("PUT", { confirmBlocked: true }), blockedByMember),
      joinResultSchema,
    ),
  ).toEqual({ conversationId, requiresConfirmation: false });

  await success(
    restRequest(group, json("PATCH", { name: "Renamed" }), invited),
    conversationRefSchema,
  );
  const renamed = { name: "Renamed", members: cardsOf(owner, invited, blockedByMember) };
  expect(
    await success(
      restRequest(`${root}/conversations/${conversationId}/messages`, {}, owner),
      threadPageSchema,
    ),
  ).toEqual({
    conversationId,
    lastReadAt: null,
    user: null,
    group: renamed,
    hidden: false,
    items: [],
    nextCursor: null,
  });
  const sent = await success(send(owner, { conversationId, body: "welcome" }), sentMessageSchema);
  expect(sent.conversationId).toBe(conversationId);
  const inbox = await success(
    restRequest(`${root}/conversations`, {}, invited),
    conversationPageSchema,
  );
  expect(inbox.items.map(({ user, group }) => ({ user, group }))).toEqual([
    { user: null, group: renamed },
  ]);
  await failure(send(friend, { conversationId, body: "let me in" }), 404, "NOT_FOUND");
  await failure(restRequest(group, json("PATCH", { name: "Nope" }), friend), 404, "NOT_FOUND");

  recordedMessageEvents.length = 0;
  await success(
    restRequest(`${group}/members/${blockedByMember.id}`, { method: "DELETE" }, owner),
    conversationRefSchema,
  );
  expect(recordedMessageEvents.filter(({ event }) => event.kind === "revoked")).toEqual([
    { userId: blockedByMember.id, event: { kind: "revoked", conversationId } },
  ]);
  await failure(
    restRequest(`${root}/conversations/${conversationId}/messages`, {}, blockedByMember),
    404,
    "NOT_FOUND",
  );

  recordedMessageEvents.length = 0;
  await success(
    restRequest(`${group}/members/me`, { method: "DELETE" }, invited),
    conversationRefSchema,
  );
  expect(recordedMessageEvents.filter(({ event }) => event.kind === "revoked")).toEqual([
    { userId: invited.id, event: { kind: "revoked", conversationId } },
  ]);
  await failure(
    restRequest(`${group}/members/me`, { method: "DELETE" }, invited),
    404,
    "NOT_FOUND",
  );
});

it("rate-limits on the per-account keys and refuses writes in maintenance mode", async () => {
  const { sender, recipient } = await followedPair();
  const keys: string[] = [];
  const limiter: RateLimiter = {
    consume: (key: string) => {
      keys.push(key);
      return Promise.resolve({ allowed: true, remaining: 1, retryAfterSeconds: 0 });
    },
  };
  const sent = await success(
    restRequest(`${root}/messages`, form({ recipientId: recipient.id, body: "hi" }), sender, {
      rateLimiter: limiter,
    }),
    sentMessageSchema,
  );
  const as = (path: string, init: RequestInit = {}) =>
    restRequest(`${root}${path}`, init, recipient, { rateLimiter: limiter });
  await as("/conversations");
  await as(
    `/conversations/${sent.conversationId}/read-cursor`,
    json("PUT", { lastSeenMessageId: sent.id }),
  );
  await as(`/conversations/${sent.conversationId}`, { method: "DELETE" });
  expect(keys).toEqual([
    `messageSend:user:${sender.id}`,
    `read:user:${recipient.id}`,
    `notification:user:${recipient.id}`,
    `follow:user:${recipient.id}`,
  ]);

  const denied: RateLimiter = {
    consume: () => Promise.resolve({ allowed: false, remaining: 0, retryAfterSeconds: 7 }),
  };
  await failure(
    restRequest(`${root}/messages`, form({ recipientId: recipient.id, body: "hi" }), sender, {
      rateLimiter: denied,
    }),
    429,
    "TOO_MANY_REQUESTS",
    "You're doing that too fast. Try again in a moment.",
  );

  await failure(
    restRequest(`${root}/messages`, form({ recipientId: recipient.id, body: "hi" }), sender, {
      writesBlocked: true,
    }),
    503,
    "SERVICE_UNAVAILABLE",
  );
  await success(
    restRequest(`${root}/conversations`, {}, recipient, { writesBlocked: true }),
    conversationPageSchema,
  );
});
