import { api } from "./testing/api.js";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { conversationParticipant, messageAttachment, user, userBlock } from "@my-tuums/db/schema";
import { canViewMessageMedia } from "./message-media.js";
import {
  contextFor,
  createTestUser,
  recordedMessageEvents,
  truncateAll,
} from "./testing/harness.js";
import { closeDb } from "./testing/runtime.js";

beforeAll(truncateAll);
afterAll(async () => {
  await truncateAll();
  await closeDb();
});

it("invitations expose metadata only; joining restores full history and keeps one inbox row", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const c = contextFor(await createTestUser());
  const { conversationId } = await api.message.createGroup(a, {
    name: "Friends",
    recipientIds: [b.session!.user.id, c.session!.user.id],
  });
  const old = await api.message.send(a, { conversationId, body: "Before you joined" });
  const requests = await api.message.requests(b);
  expect(requests.items[0]).toMatchObject({
    conversationId,
    lastMessage: null,
    group: { name: "Friends" },
  });
  expect(await api.message.unreadCount(b)).toEqual({
    unreadCount: 0,
    requestCount: 1,
  });
  await expect(api.message.thread(b, { conversationId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(api.message.send(b, { conversationId, body: "Bypass join" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(api.message.accept(b, { conversationId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await api.message.join(b, { conversationId });
  await api.message.join(c, { conversationId });
  expect((await api.message.thread(b, { conversationId })).items[0].id).toBe(old.id);
  expect((await api.message.conversations(b)).items).toHaveLength(1);
  await api.message.send(c, { conversationId, body: "Hello all" });
  expect((await api.message.unreadCount(b)).unreadCount).toBe(1);
  expect(
    new Set(
      recordedMessageEvents
        .filter(
          (event) =>
            event.event.kind === "message" &&
            "conversationId" in event.event &&
            event.event.conversationId === conversationId,
        )
        .map((event) => event.userId),
    ),
  ).toEqual(new Set([a.session!.user.id, b.session!.user.id, c.session!.user.id]));
});

it("a blocked member requires explicit confirmation in either direction; shared group messages remain readable", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  await a.db
    .insert(userBlock)
    .values({ blockerId: a.session!.user.id, blockedId: b.session!.user.id });
  const { conversationId } = await api.message.createGroup(a, {
    name: "Shared space",
    recipientIds: [b.session!.user.id],
  });
  expect((await api.message.requests(b)).items).toHaveLength(0);
  expect(await api.message.join(b, { conversationId })).toMatchObject({
    requiresConfirmation: true,
  });
  await expect(api.message.thread(b, { conversationId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await api.message.join(b, { conversationId, confirmBlocked: true });
  await api.message.send(b, { conversationId, body: "Group only" });
  expect((await api.message.thread(a, { conversationId })).items[0].body).toBe("Group only");
  await expect(
    api.message.send(b, { recipientId: a.session!.user.id, body: "DM" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("the last member leaving retires the group's pending invitations from requests", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const { conversationId } = await api.message.createGroup(a, {
    name: "Short lived",
    recipientIds: [b.session!.user.id],
  });
  expect((await api.message.requests(b)).items).toHaveLength(1);
  await api.message.leaveGroup(a, { conversationId });
  expect((await api.message.requests(b)).items).toHaveLength(0);
  expect(await api.message.unreadCount(b)).toEqual({
    unreadCount: 0,
    requestCount: 0,
  });
});

it("an invitation from a blocked inviter is hidden from the invitee, whichever side blocked", async () => {
  for (const inviteeBlocks of [true, false]) {
    const a = contextFor(await createTestUser());
    const b = contextFor(await createTestUser());
    const [blockerId, blockedId] = inviteeBlocks
      ? [b.session!.user.id, a.session!.user.id]
      : [a.session!.user.id, b.session!.user.id];
    await a.db.insert(userBlock).values({ blockerId, blockedId });
    await api.message.createGroup(a, { name: "Hidden invite", recipientIds: [b.session!.user.id] });
    expect((await api.message.requests(b)).items).toHaveLength(0);
    expect(await api.message.unreadCount(b)).toEqual({
      unreadCount: 0,
      requestCount: 0,
    });
  }
});

it("an invitation from an unblocked member still shows when another member is blocked", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const c = contextFor(await createTestUser());
  await b.db
    .insert(userBlock)
    .values({ blockerId: b.session!.user.id, blockedId: c.session!.user.id });
  const { conversationId } = await api.message.createGroup(a, {
    name: "Mixed",
    recipientIds: [c.session!.user.id],
  });
  await api.message.join(c, { conversationId });
  await api.message.invite(a, { conversationId, userId: b.session!.user.id });
  expect((await api.message.requests(b)).items).toHaveLength(1);
  expect(await api.message.join(b, { conversationId })).toMatchObject({
    requiresConfirmation: true,
  });
});

it("any member can rename and remove the creator; removal revokes text/media/report access and reinvitation restores all history", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const { conversationId } = await api.message.createGroup(a, {
    name: "Original",
    recipientIds: [b.session!.user.id],
  });
  await api.message.join(b, { conversationId });
  const sent = await api.message.send(b, { conversationId, body: "Keep history" });
  const key = `messages/${sent.id}/photo.png`;
  await a.db.insert(messageAttachment).values({
    id: crypto.randomUUID(),
    messageId: sent.id,
    kind: "image",
    mediaPath: `/media/${key}`,
    contentType: "image/png",
    byteSize: 10,
  });
  expect(await canViewMessageMedia(a.db, key, a.session!.user.id)).toBe(true);
  await api.message.renameGroup(b, { conversationId, name: "Renamed" });
  await api.message.removeMember(b, { conversationId, userId: a.session!.user.id });
  expect((await api.message.conversations(a)).items).toHaveLength(0);
  expect(await canViewMessageMedia(a.db, key, a.session!.user.id)).toBe(false);
  await expect(
    api.moderation.report(a, { targetType: "message", targetId: sent.id, reason: "harassment" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(api.message.thread(a, { conversationId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(api.message.send(a, { conversationId, body: "No" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(api.message.hide(a, { conversationId })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
  await expect(
    api.message.markRead(a, { conversationId, lastSeenMessageId: sent.id }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    api.message.invite(b, { conversationId, userId: a.session!.user.id }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await a.db
    .update(conversationParticipant)
    .set({ departedAt: new Date(Date.now() - 86_400_001) })
    .where(
      and(
        eq(conversationParticipant.conversationId, conversationId),
        eq(conversationParticipant.userId, a.session!.user.id),
      ),
    );
  await api.message.send(b, { conversationId, body: "While absent" });
  await api.message.invite(b, { conversationId, userId: a.session!.user.id });
  expect(await canViewMessageMedia(a.db, key, a.session!.user.id)).toBe(false);
  await api.message.join(a, { conversationId });
  expect((await api.message.thread(a, { conversationId })).items.map((row) => row.body)).toEqual([
    "While absent",
    "Keep history",
  ]);
  expect(await canViewMessageMedia(a.db, key, a.session!.user.id)).toBe(true);
  await api.message.leaveGroup(a, { conversationId });
  await expect(api.message.renameGroup(a, { conversationId, name: "No" })).rejects.toMatchObject({
    code: "NOT_FOUND",
  });
});

it("concurrent joins cannot exceed ten members, and account deletion preserves the group", async () => {
  const a = contextFor(await createTestUser());
  const people = await Promise.all(Array.from({ length: 10 }, () => createTestUser()));
  const { conversationId } = await api.message.createGroup(a, {
    name: "Ten",
    recipientIds: people.slice(0, 9).map((p) => p.id),
  });
  await api.message.invite(a, { conversationId, userId: people[9].id });
  const results = await Promise.allSettled(
    people.map((p) => api.message.join(contextFor(p), { conversationId })),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(9);
  const members = await a.db
    .select()
    .from(conversationParticipant)
    .where(
      and(
        eq(conversationParticipant.conversationId, conversationId),
        eq(conversationParticipant.membership, "joined"),
      ),
    );
  expect(members).toHaveLength(10);
  await a.db.delete(user).where(eq(user.id, a.session!.user.id));
  const survivor = people.find((p) => members.some((m) => m.userId === p.id))!;
  expect((await api.message.thread(contextFor(survivor), { conversationId })).group?.name).toBe(
    "Ten",
  );
});

it("pending invitations are idempotent and decline cooldown applies to every inviter", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const c = contextFor(await createTestUser());
  const { conversationId } = await api.message.createGroup(a, {
    name: "Quiet invitations",
    recipientIds: [b.session!.user.id, c.session!.user.id],
  });
  const events = recordedMessageEvents.length;
  await api.message.invite(a, { conversationId, userId: b.session!.user.id });
  expect(recordedMessageEvents).toHaveLength(events);
  await api.message.join(c, { conversationId });
  await api.message.decline(b, { conversationId });
  await expect(
    api.message.invite(c, { conversationId, userId: b.session!.user.id }),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect((await api.message.requests(b)).items).toHaveLength(0);
});

it("invitation budgets count recipients across groups rather than creation requests", async () => {
  const a = contextFor(await createTestUser());
  const people = await Promise.all(Array.from({ length: 9 }, () => createTestUser()));
  for (let batch = 0; batch < 3; batch++) {
    await api.message.createGroup(a, {
      name: `Batch ${batch}`,
      recipientIds: people.map((p) => p.id),
    });
    await a.db
      .update(conversationParticipant)
      .set({ invitedAt: new Date(Date.now() - 3_600_001) })
      .where(eq(conversationParticipant.invitedBy, a.session!.user.id));
  }
  await expect(
    api.message.createGroup(a, { name: "Too many", recipientIds: people.map((p) => p.id) }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("tells the removed member and the remaining members when someone is removed", async () => {
  const a = contextFor(await createTestUser());
  const b = contextFor(await createTestUser());
  const c = contextFor(await createTestUser());
  const { conversationId } = await api.message.createGroup(a, {
    name: "Removal events",
    recipientIds: [b.session!.user.id, c.session!.user.id],
  });
  await api.message.join(b, { conversationId });
  await api.message.join(c, { conversationId });
  recordedMessageEvents.length = 0;

  await api.message.removeMember(a, { conversationId, userId: b.session!.user.id });

  expect(
    recordedMessageEvents
      .filter(({ event }) => event.kind === "revoked")
      .map(({ userId }) => userId),
  ).toContain(b.session!.user.id);
  expect(
    recordedMessageEvents.some(
      ({ event }) => event.kind === "conversation" && event.conversationId === conversationId,
    ),
  ).toBe(true);
});

it("stops telling people about a group once they left it, were removed or declined", async () => {
  const [owner, member, invited, left, removed, declined] = (
    await Promise.all(Array.from({ length: 6 }, () => createTestUser()))
  ).map((person) => contextFor(person));
  const idOf = (context: typeof owner) => context.session!.user.id;
  const { conversationId } = await api.message.createGroup(owner, {
    name: "Membership events",
    recipientIds: [member, invited, left, removed, declined].map(idOf),
  });
  for (const context of [member, left, removed])
    await api.message.join(context, { conversationId });
  await api.message.leaveGroup(left, { conversationId });
  await api.message.removeMember(owner, { conversationId, userId: idOf(removed) });
  await api.message.decline(declined, { conversationId });

  const told = () => recordedMessageEvents.map(({ userId }) => userId).sort();
  recordedMessageEvents.length = 0;
  await api.message.send(owner, { conversationId, body: "members only" });
  expect(told()).toEqual([owner, member].map(idOf).sort());

  recordedMessageEvents.length = 0;
  await api.message.renameGroup(owner, { conversationId, name: "Renamed" });
  expect(told()).toEqual([owner, member, invited].map(idOf).sort());
});
