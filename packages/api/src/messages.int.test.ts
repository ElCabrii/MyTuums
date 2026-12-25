import { api } from "./testing/api.js";
import { formRequest, restRequest } from "./testing/rest.js";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  conversation,
  conversationParticipant,
  jobIntent,
  messageAttachment,
  videoCleanup,
  message as messageTable,
  moderationAction,
  report,
  video as videoTable,
} from "@my-tuums/db/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Context } from "./context.js";
import { cleanStreamUploads } from "./stream-cleanup.js";
import { failStreamVideo } from "./stream-processing.js";
import { canViewMessageMedia } from "./message-media.js";
import {
  contextFor,
  createTestUser,
  freshSessionFor,
  interceptNextWrite,
  messageReportSnapshot,
  readAuditTargetUser,
  recordedMessageEvents,
  runClientSql,
  setUserBan,
  setUserRole,
  testStorage,
  testStorageObjects,
  truncateAll,
  type TestUser,
} from "./testing/harness.js";
import { closeDb } from "./testing/runtime.js";
import { followUser } from "./follow-lifecycle.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

async function send(context: Context, recipientId: string, body: string) {
  return api.message.send(context, { recipientId, body });
}

/** A send that must fail, asserting its error code in one step. */
function sendExpectError(context: Context, recipientId: string, body: string, code: string) {
  return expect(api.message.send(context, { recipientId, body })).rejects.toMatchObject({ code });
}

/** A send the HTTP input rules refuse: the 400 and its code, before any service runs. */
async function sendRefused(sender: TestUser, fields: Record<string, string | File>) {
  const response = await restRequest("/api/v1/messages", formRequest(fields), sender);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "BAD_REQUEST" } });
}

/** Every messaging row the refused pair could have created — must stay empty. */
async function pairRowCounts(context: Context, a: string, b: string) {
  const [lo, hi] = a < b ? [a, b] : [b, a];
  const conversations = await context.db
    .select({ id: conversation.id })
    .from(conversation)
    .where(and(eq(conversation.userAId, lo), eq(conversation.userBId, hi)));
  const participants = await context.db
    .select({ userId: conversationParticipant.userId })
    .from(conversationParticipant);
  const messages = await context.db.select({ id: messageTable.id }).from(messageTable);
  return {
    conversations: conversations.length,
    participants: participants.length,
    messages: messages.length,
  };
}

describe("message.send guards", () => {
  it("refuses messaging yourself", async () => {
    const me = await createTestUser();
    await expect(send(contextFor(me), me.id, "hi me")).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  });

  it("refuses empty and whitespace-only bodies, and bodies past 2000 characters", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await sendRefused(sender, { recipientId: recipient.id, body: "" });
    await sendRefused(sender, { recipientId: recipient.id, body: "   \n\t " });
    await sendRefused(sender, { recipientId: recipient.id, body: "x".repeat(2001) });
  });

  it("refuses a missing recipient with NOT_FOUND", async () => {
    const sender = await createTestUser();
    await expect(send(contextFor(sender), randomUUID(), "hello?")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("refuses a banned sender with FORBIDDEN", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await setUserBan(sender.id, { reason: "abuse", expiresAt: null });
    await expect(send(contextFor(sender), recipient.id, "let me in")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("refuses sends across a block in either direction, reading the same NOT_FOUND a missing user reads — and leaves no rows behind", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    // Recipient blocks sender.
    await api.moderation.block(contextFor(recipient), { userId: sender.id });
    await sendExpectError(contextFor(sender), recipient.id, "unblock me", "NOT_FOUND");
    // Sender blocks recipient: same refusal from the other side.
    const third = await createTestUser();
    await api.moderation.block(contextFor(sender), { userId: recipient.id });
    await sendExpectError(contextFor(sender), recipient.id, "still no", "NOT_FOUND");
    // The refused pair wrote nothing at all.
    const counts = await pairRowCounts(contextFor(sender), sender.id, recipient.id);
    expect(counts.conversations).toBe(0);
    expect(counts.participants).toBe(0);
    expect(counts.messages).toBe(0);
    // An unrelated, eligible pair still sends fine.
    await send(contextFor(sender), third.id, "fresh start");
  });
});

describe("conversation lifecycle", () => {
  it("lands the first message as a pending request when the recipient does not follow the sender — invisible to the inbox and the unread badge", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();

    const sent = await send(contextFor(sender), recipient.id, "hello there");

    const requests = await api.message.requests(contextFor(recipient));
    expect(requests.items.map((item) => item.conversationId)).toEqual([sent.conversationId]);
    expect(requests.items[0].user?.id).toBe(sender.id);
    expect(requests.items[0].lastMessage?.body).toBe("hello there");

    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items).toHaveLength(0);

    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts).toEqual({ unreadCount: 0, requestCount: 1 });
  });

  it("skips the request when the recipient already follows the sender", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);

    const sent = await send(contextFor(sender), recipient.id, "direct to inbox");

    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items.map((item) => item.conversationId)).toEqual([sent.conversationId]);
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts.requestCount).toBe(0);
    expect(counts.unreadCount).toBe(1);
  });

  it("accept moves the request to the inbox", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "please");

    await api.message.accept(contextFor(recipient), { conversationId: sent.conversationId });

    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items.map((item) => item.conversationId)).toEqual([sent.conversationId]);
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts.requestCount).toBe(0);
  });

  it("declining is silent and permanent for the decliner: later sends still succeed for the sender, who sees an ordinary thread", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "first");

    await api.message.decline(contextFor(recipient), { conversationId: sent.conversationId });

    // The sender was not told: their thread works and further sends succeed.
    await send(contextFor(sender), recipient.id, "second (into the void)");
    const thread = await api.message.thread(contextFor(sender), {
      conversationId: sent.conversationId,
    });
    expect(thread.items.map((item) => item.body)).toEqual(["second (into the void)", "first"]);

    // The decliner sees nothing anywhere: no inbox row, no request, no badge.
    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items).toHaveLength(0);
    const requests = await api.message.requests(contextFor(recipient));
    expect(requests.items).toHaveLength(0);
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts).toEqual({ unreadCount: 0, requestCount: 0 });

    // A declined conversation never re-opens on its own: a THIRD message from
    // the sender still does not resurface it for the recipient.
    await send(contextFor(sender), recipient.id, "third");
    const afterThird = await api.message.unreadCount(contextFor(recipient));
    expect(afterThird).toEqual({ unreadCount: 0, requestCount: 0 });
  });

  it("replying to a pending conversation is the implicit accept", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "hello");

    await send(contextFor(recipient), sender.id, "hi back");

    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items.map((item) => item.conversationId)).toEqual([sent.conversationId]);
  });

  it("sending re-activates one's own hidden side — the one door back into a declined conversation", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "ping");
    await api.message.decline(contextFor(recipient), { conversationId: sent.conversationId });

    // The recipient changes their mind and messages the sender themselves.
    const again = await send(contextFor(recipient), sender.id, "actually, hello");
    expect(again.conversationId).toBe(sent.conversationId);
    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items.map((item) => item.conversationId)).toEqual([sent.conversationId]);
  });

  it("concurrent first sends in both directions converge on one conversation with exactly the pair as participants", async () => {
    const alice = await createTestUser();
    const bob = await createTestUser();

    const [toBob, toAlice] = await Promise.all([
      send(contextFor(alice), bob.id, "from alice"),
      send(contextFor(bob), alice.id, "from bob"),
    ]);
    expect(toBob.conversationId).toBe(toAlice.conversationId);

    const participants = await contextFor(alice)
      .db.select({ userId: conversationParticipant.userId })
      .from(conversationParticipant)
      .where(eq(conversationParticipant.conversationId, toBob.conversationId));
    expect(participants.map((row) => row.userId).sort()).toEqual([alice.id, bob.id].sort());

    const thread = await api.message.thread(contextFor(alice), {
      conversationId: toBob.conversationId,
    });
    expect(thread.items.map((item) => item.body).sort()).toEqual(["from alice", "from bob"]);
  });
});

describe("unread state and markRead", () => {
  it("never counts the caller's own messages", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    await send(contextFor(sender), recipient.id, "one");
    await send(contextFor(sender), recipient.id, "two");

    const asSender = await api.message.unreadCount(contextFor(sender));
    expect(asSender.unreadCount).toBe(0);
    const asRecipient = await api.message.unreadCount(contextFor(recipient));
    expect(asRecipient.unreadCount).toBe(2);

    // The inbox row carries the same count for its badge — both sides'.
    const senderInbox = await api.message.conversations(contextFor(sender));
    expect(senderInbox.items[0]?.unreadCount).toBe(0);
    const recipientInbox = await api.message.conversations(contextFor(recipient));
    expect(recipientInbox.items[0]?.unreadCount).toBe(2);
  });

  it("advances the cursor through exactly the seen message — a later arrival stays unread", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const first = await send(contextFor(sender), recipient.id, "seen");

    const marked = await api.message.markRead(contextFor(recipient), {
      conversationId: first.conversationId,
      lastSeenMessageId: first.id,
    });
    expect(marked.advanced).toBe(true);

    // A message arriving after the page was read must stay unread.
    await send(contextFor(sender), recipient.id, "unseen");
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts.unreadCount).toBe(1);
  });

  it("marking through an older message is an idempotent no-op that never moves the cursor backward", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const first = await send(contextFor(sender), recipient.id, "one");
    const second = await send(contextFor(sender), recipient.id, "two");

    await api.message.markRead(contextFor(recipient), {
      conversationId: second.conversationId,
      lastSeenMessageId: second.id,
    });
    const stale = await api.message.markRead(contextFor(recipient), {
      conversationId: first.conversationId,
      lastSeenMessageId: first.id,
    });
    expect(stale.advanced).toBe(false);
    expect(stale.lastReadAt?.getTime()).toBe(second.createdAt.getTime());

    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts.unreadCount).toBe(0);
  });

  it("refuses a seen message from another conversation and an unknown conversation", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const other = await createTestUser();
    const mine = await send(contextFor(sender), recipient.id, "mine");
    const elsewhere = await send(contextFor(recipient), other.id, "elsewhere");

    await expect(
      api.message.markRead(contextFor(recipient), {
        conversationId: mine.conversationId,
        lastSeenMessageId: elsewhere.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      api.message.markRead(contextFor(recipient), {
        conversationId: randomUUID(),
        lastSeenMessageId: mine.id,
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("timestamps strictly increase within a conversation, so a timestamp cursor can never consume a later tie", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const first = await send(contextFor(sender), recipient.id, "1");
    // Fire the rest in one tight burst — the most likely way to collide on
    // the same millisecond.
    const burst = await Promise.all([
      send(contextFor(sender), recipient.id, "2"),
      send(contextFor(sender), recipient.id, "3"),
      send(contextFor(sender), recipient.id, "4"),
    ]);

    // Concurrent sends can commit out of Promise.all input order (PR #425).
    const times = burst.map((row) => row.createdAt.getTime());
    expect(new Set(times).size).toBe(burst.length);
    for (const time of times) {
      expect(time).toBeGreaterThan(first.createdAt.getTime());
    }
    const next = await send(contextFor(sender), recipient.id, "5");
    expect(next.createdAt.getTime()).toBeGreaterThan(Math.max(...times));
  });

  it("publishes a self-only read event for the acting user's other tabs", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "read me");
    recordedMessageEvents.length = 0;

    await api.message.markRead(contextFor(recipient), {
      conversationId: sent.conversationId,
      lastSeenMessageId: sent.id,
    });

    expect(recordedMessageEvents).toEqual([
      { userId: recipient.id, event: { kind: "read", conversationId: sent.conversationId } },
    ]);
  });
});

describe("thread reads and pagination", () => {
  it("refuses the thread to a non-participant and across a block — but a HIDDEN side reads its own history, flagged", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const outsider = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "private");

    await expect(
      api.message.thread(contextFor(outsider), { conversationId: sent.conversationId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Hiding is the viewer's own list-curation gesture, not a seal: the
    // explicit navigation back in (the profile's Message action resolving
    // this id) must show the shared history. The header flags the state so
    // the pane can say what sending will do, and the read cursor still
    // advances — otherwise re-activating later would tick the badge for
    // messages read here.
    await api.message.hide(contextFor(recipient), { conversationId: sent.conversationId });
    const hiddenThread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(hiddenThread.hidden).toBe(true);
    expect(hiddenThread.items.map((item) => item.body)).toEqual(["private"]);
    const marked = await api.message.markRead(contextFor(recipient), {
      conversationId: sent.conversationId,
      lastSeenMessageId: sent.id,
    });
    expect(marked.advanced).toBe(true);

    // The hidden side still receives no inbox row and no badge — reading is
    // not re-activating; only sending is.
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts).toEqual({ unreadCount: 0, requestCount: 0 });

    await api.moderation.block(contextFor(recipient), { userId: sender.id });
    await expect(
      api.message.thread(contextFor(sender), { conversationId: sent.conversationId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("walks the thread exactly once through the keyset cursor", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const first = await send(contextFor(sender), recipient.id, "1");
    for (const body of ["2", "3", "4", "5"]) {
      await send(contextFor(sender), recipient.id, body);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await api.message.thread(contextFor(recipient), {
        conversationId: first.conversationId,
        cursor,
        limit: 2,
      });
      seen.push(...page.items.map((item) => item.body ?? ""));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
      if (pages > 10) throw new Error("thread pagination looks like it is looping");
    } while (cursor);

    expect(seen).toEqual(["5", "4", "3", "2", "1"]);
  });

  it("rejects a malformed cursor", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await send(contextFor(sender), recipient.id, "one");
    for (const cursor of ["!!!not-base64url!!!", "eyJpZCI6MX0"]) {
      await expect(
        api.message.conversations(contextFor(recipient), { cursor }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
  });

  it("resolves the conversation with a user — hidden resolves flagged, and only a block reads as none", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "thread");

    const found = await api.message.conversationWith(contextFor(recipient), { userId: sender.id });
    expect(found.conversationId).toBe(sent.conversationId);
    expect(found.hidden).toBe(false);

    // A hidden side still resolves, flagged — the profile's Message action
    // must open the real thread, not a history-less "new conversation".
    await api.message.hide(contextFor(recipient), { conversationId: sent.conversationId });
    const hidden = await api.message.conversationWith(contextFor(recipient), { userId: sender.id });
    expect(hidden.conversationId).toBe(sent.conversationId);
    expect(hidden.hidden).toBe(true);

    await send(contextFor(recipient), sender.id, "back");
    const restored = await api.message.conversationWith(contextFor(recipient), {
      userId: sender.id,
    });
    expect(restored.conversationId).toBe(sent.conversationId);
    expect(restored.hidden).toBe(false);

    // A block in either direction reads as contactable only one way.
    await api.moderation.block(contextFor(recipient), { userId: sender.id });
    const blocked = await api.message.conversationWith(contextFor(recipient), {
      userId: sender.id,
    });
    expect(blocked.conversationId).toBeNull();
    expect(blocked.user).toBeNull();
  });

  it("resolves EVERY pair's conversation once the viewer has several — an unrelated participation row must not shadow the real one", async () => {
    const viewer = await createTestUser();
    const bob = await createTestUser();
    const carol = await createTestUser();
    const withBob = await send(contextFor(viewer), bob.id, "to bob");
    const withCarol = await send(contextFor(viewer), carol.id, "to carol");
    expect(withBob.conversationId).not.toBe(withCarol.conversationId);

    // The regression: a join over the viewer's participation rows left one
    // unrelated row per other conversation in the result, and limit 1 could
    // answer with its null conversation for one of the two pairs.
    const resolvedBob = await api.message.conversationWith(contextFor(viewer), { userId: bob.id });
    const resolvedCarol = await api.message.conversationWith(contextFor(viewer), {
      userId: carol.id,
    });
    expect(resolvedBob.conversationId).toBe(withBob.conversationId);
    expect(resolvedCarol.conversationId).toBe(withCarol.conversationId);

    // And a third, never-contacted user resolves to no conversation at all.
    const stranger = await createTestUser();
    const resolvedStranger = await api.message.conversationWith(contextFor(viewer), {
      userId: stranger.id,
    });
    expect(resolvedStranger.conversationId).toBeNull();
    expect(resolvedStranger.user?.id).toBe(stranger.id);
  });
});

describe("sent message text", () => {
  it("cannot be changed, even by a direct database write (trigger message_content_immutable)", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "original words");
    await expect(
      runClientSql(sender.context.db, "update message set body = ? where id = ?", [
        "altered words",
        sent.id,
      ]),
    ).rejects.toThrow("Message content is immutable");

    const [row] = await runClientSql<{ body: string }>(
      sender.context.db,
      "select body from message where id = ?",
      [sent.id],
    );
    expect(row?.body).toBe("original words");

    // The tombstone path stays open: sender deletion changes only deleted_at.
    await runClientSql(sender.context.db, "update message set deleted_at = ? where id = ?", [
      new Date(),
      sent.id,
    ]);
  });
});

describe("deleteMessage", () => {
  it("tombstones the sender's own message, redacts it everywhere, and is idempotent", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const sent = await send(contextFor(sender), recipient.id, "regrettable");
    await send(contextFor(sender), recipient.id, "keeper");
    const newest = await send(contextFor(sender), recipient.id, "to be the preview");

    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    // Idempotent: the second call succeeds with the same stamp.
    const again = await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    expect(again.deletedAt).not.toBeNull();

    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    const tombstone = thread.items.find((item) => item.id === sent.id);
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone?.body).toBeNull();

    // The preview follows the tombstone: metadata, never text.
    await api.message.deleteMessage(contextFor(sender), { messageId: newest.id });
    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items[0].lastMessage?.body).toBeNull();
    expect(inbox.items[0].lastMessage).not.toBeNull();
  });

  it("refuses deletion of another user's message", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "not yours");

    await expect(
      api.message.deleteMessage(contextFor(recipient), { messageId: sent.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("notifies both users so open threads, previews and counts refresh", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "to delete");
    recordedMessageEvents.length = 0;

    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });

    const notified = recordedMessageEvents
      .filter((entry) => entry.event.kind === "message")
      .map((entry) => entry.userId)
      .sort();
    expect(notified).toEqual([recipient.id, sender.id].sort());
  });

  it("a deleted message no longer ticks the unread badge", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const sent = await send(contextFor(sender), recipient.id, "unread then gone");

    const before = await api.message.unreadCount(contextFor(recipient));
    expect(before.unreadCount).toBe(1);

    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    const after = await api.message.unreadCount(contextFor(recipient));
    expect(after.unreadCount).toBe(0);
  });
});

describe("blocks compose with every read", () => {
  it("a block drops the conversation from both sides' lists and counts", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    await send(contextFor(sender), recipient.id, "before the block");
    await send(contextFor(sender), recipient.id, "and still before");

    const before = await api.message.unreadCount(contextFor(recipient));
    expect(before.unreadCount).toBe(2);

    await api.moderation.block(contextFor(recipient), { userId: sender.id });

    const inbox = await api.message.conversations(contextFor(recipient));
    expect(inbox.items).toHaveLength(0);
    const counts = await api.message.unreadCount(contextFor(recipient));
    expect(counts.unreadCount).toBe(0);

    // Unblocking restores the conversation — the block hid it, it never
    // mutated participation.
    await api.moderation.unblock(contextFor(recipient), { userId: sender.id });
    const restored = await api.message.conversations(contextFor(recipient));
    expect(restored.items).toHaveLength(1);
  });
});

describe("reporting messages", () => {
  it("refuses a report from anyone but a participant of the conversation", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const outsider = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "private exchange");

    await expect(
      api.moderation.report(contextFor(outsider), {
        targetType: "message",
        targetId: sent.id,
        reason: "harassment",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      api.moderation.report(contextFor(recipient), {
        targetType: "message",
        targetId: randomUUID(),
        reason: "harassment",
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("snapshots the reported message plus up to ten preceding ones in reading order", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    for (let i = 1; i <= 12; i++) {
      await send(contextFor(sender), recipient.id, `message ${i}`);
    }
    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: (await api.message.requests(contextFor(recipient))).items[0].conversationId,
      limit: 1,
    });
    const reported = thread.items[0]; // message 12

    await api.moderation.report(contextFor(recipient), {
      targetType: "message",
      targetId: reported.id,
      reason: "harassment",
    });

    const snapshot = await messageReportSnapshot(contextFor(recipient).db, reported.id);
    expect(snapshot).not.toBeNull();
    // The window is the reported message plus AT MOST ten before it.
    expect(snapshot!.messages).toHaveLength(11);
    expect(snapshot!.reportedMessageId).toBe(reported.id);
    expect(snapshot!.messages.at(-1)?.body).toBe("message 12");
    expect(snapshot!.messages[0].body).toBe("message 2");
    // Reading order: oldest first — each row's number is one more than the last.
    expect(snapshot!.messages.map((m) => Number(m.body.split(" ")[1]))).toEqual(
      snapshot!.messages.map((_m, index) => index + 2),
    );
  });

  it("a participant may report across a block and after the sender deleted the message — the snapshot keeps the evidence", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await send(contextFor(sender), recipient.id, "you'll regret this");

    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    await api.moderation.block(contextFor(recipient), { userId: sender.id });

    await api.moderation.report(contextFor(recipient), {
      targetType: "message",
      targetId: sent.id,
      reason: "harassment",
    });

    const snapshot = await messageReportSnapshot(contextFor(recipient).db, sent.id);
    expect(snapshot?.messages.at(-1)?.body).toBe("you'll regret this");
  });
});

describe("the moderation view of a message case", () => {
  async function moderator(): Promise<TestUser> {
    const staff = await createTestUser();
    await setUserRole(staff.id, "moderator");
    return freshSessionFor(staff);
  }

  it("carries the live message, the sender projection, and each report's parsed snapshot", async () => {
    const staff = await moderator();
    const sender = await createTestUser();
    const victim = await createTestUser();
    const taunt = await send(contextFor(sender), victim.id, "reported words");

    await api.moderation.report(contextFor(victim), {
      targetType: "message",
      targetId: taunt.id,
      reason: "harassment",
    });

    const queue = await api.moderation.queue(contextFor(staff));
    const row = queue.items.find(
      (item) => item.targetType === "message" && item.targetId === taunt.id,
    );
    expect(row).toBeDefined();
    expect(row?.preview?.kind).toBe("message");
    if (row?.preview?.kind === "message") {
      expect(row.preview.sender.id).toBe(sender.id);
      expect(row.preview.excerpt).toContain("reported words");
    }

    const detail = await api.moderation.case(contextFor(staff), {
      targetType: "message",
      targetId: taunt.id,
    });
    expect(detail.target.kind).toBe("message");
    if (detail.target.kind === "message") {
      expect(detail.target.message?.body).toBe("reported words");
      expect(detail.target.sender?.id).toBe(sender.id);
      expect(detail.target.evidence).toHaveLength(1);
      expect(detail.target.evidence[0].snapshot.reportedMessageId).toBe(taunt.id);
      expect(detail.target.evidence[0].snapshot.messages.at(-1)?.body).toBe("reported words");
    }
  });

  // Wave 12B: "Reported text" showed the whole stored JSON document.
  it("quotes the reported message's own words on its report, not the stored document", async () => {
    const staff = await moderator();
    const sender = await createTestUser();
    const victim = await createTestUser();
    await send(contextFor(sender), victim.id, "words before");
    const taunt = await send(contextFor(sender), victim.id, "reported words");
    await send(contextFor(sender), victim.id, "words after");

    const target = { targetType: "message" as const, targetId: taunt.id };
    await api.moderation.report(contextFor(victim), { ...target, reason: "harassment" });
    const { reports } = await api.moderation.case(contextFor(staff), target);
    expect(reports.map((row) => row.snapshotContent)).toEqual(["reported words"]);
  });

  it("refuses an UNREPORTED message — a moderator holding a bare id must not read private text nobody submitted", async () => {
    const staff = await moderator();
    const sender = await createTestUser();
    const victim = await createTestUser();
    const unreported = await send(contextFor(sender), victim.id, "never reported");

    // The report-only trust boundary (docs/security.md): the case view is the
    // moderator's sole window into DMs, and only a participant's report opens
    // it. An id alone — even a moderator's — reads as missing.
    await expect(
      api.moderation.case(contextFor(staff), { targetType: "message", targetId: unreported.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // Once reported, the same moderator reads the case — including content
    // the sender has since deleted, from the report's own snapshot.
    await api.message.deleteMessage(contextFor(sender), { messageId: unreported.id });
    await api.moderation.report(contextFor(victim), {
      targetType: "message",
      targetId: unreported.id,
      reason: "harassment",
    });
    const detail = await api.moderation.case(contextFor(staff), {
      targetType: "message",
      targetId: unreported.id,
    });
    expect(detail.target.kind).toBe("message");
    if (detail.target.kind === "message") {
      expect(detail.target.evidence[0]?.snapshot.messages.at(-1)?.body).toBe("never reported");
    }
  });

  it("resolves against the sender: reports stamped, audit row on the sender, message link in details", async () => {
    const staff = await moderator();
    const sender = await createTestUser();
    const victim = await createTestUser();
    const taunt = await send(contextFor(sender), victim.id, "resolve me");

    await api.moderation.report(contextFor(victim), {
      targetType: "message",
      targetId: taunt.id,
      reason: "harassment",
    });
    const resolved = await api.moderation.resolve(contextFor(staff), {
      targetType: "message",
      targetId: taunt.id,
      outcome: "actioned",
      note: "warned the sender",
    });
    expect(resolved.resolved).toBe(1);

    const [audit] = await contextFor(staff)
      .db.select()
      .from(moderationAction)
      .where(eq(moderationAction.action, "case_resolved"))
      .limit(1);
    expect(audit?.targetType).toBe("user");
    expect(await readAuditTargetUser(contextFor(staff).db, audit.id)).toBe(sender.id);
    expect(audit?.details).toMatchObject({
      outcome: "actioned",
      messageTargetId: taunt.id,
    });

    // The victim's report was stamped resolved.
    const [stamped] = await contextFor(staff)
      .db.select({ resolvedAt: report.resolvedAt })
      .from(report)
      .where(and(eq(report.targetType, "message"), eq(report.targetId, taunt.id)))
      .limit(1);
    expect(stamped?.resolvedAt).not.toBeNull();
  });
});

describe("the push layer is strictly best-effort", () => {
  it("a direct send tells both people, and survives a notifier outage without an error response", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const told: string[] = [];
    const failing: Context = {
      ...contextFor(sender),
      messageNotifier: {
        notify: (userId) => {
          told.push(userId);
          return Promise.reject(new Error("synthetic hub outage"));
        },
      },
    };

    const sent = await api.message.send(failing, {
      recipientId: recipient.id,
      body: "delivered anyway",
    });
    expect(sent.body).toBe("delivered anyway");
    expect(told.sort()).toEqual([sender.id, recipient.id].sort());

    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(thread.items[0].body).toBe("delivered anyway");
  });
});

describe("message media attachments", () => {
  /** A genuine 2x2 PNG, the same fixture the post-attachment suites use. */
  const MESSAGE_PNG = new Uint8Array(
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
      "base64",
    ),
  );

  const pngFile = (name = "photo.png"): File =>
    new File([MESSAGE_PNG], name, { type: "image/png" });

  /** A minimal but genuinely EBML-tagged WebM header, as MediaRecorder emits. */
  const WEBM_BYTES = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x02, 0x03, 0x04]);
  const voiceFile = (name = "note.webm", type = "audio/webm"): File =>
    new File([WEBM_BYTES], name, { type });

  it("refuses a banned sender before storing its image", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await setUserBan(sender.id, { reason: "spam", expiresAt: null });
    await expect(
      api.message.send(contextFor(await freshSessionFor(sender)), {
        recipientId: recipient.id,
        images: [pngFile()],
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(testStorageObjects.size).toBe(0);
  });

  it("refuses a blocked recipient before storing the image", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await api.moderation.block(contextFor(recipient), { userId: sender.id });
    await expect(
      api.message.send(contextFor(sender), { recipientId: recipient.id, images: [pngFile()] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(testStorageObjects.size).toBe(0);
  });

  it("refuses a non-member of a group before storing the image", async () => {
    const owner = await createTestUser();
    const member = await createTestUser();
    const outsider = await createTestUser();
    const group = await api.message.createGroup(contextFor(owner), {
      name: "Closed",
      recipientIds: [member.id],
    });
    await expect(
      api.message.send(contextFor(outsider), {
        conversationId: group.conversationId,
        images: [pngFile()],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(testStorageObjects.size).toBe(0);
  });

  it("sends no message when storing its image fails", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const bucketDown = {
      ...contextFor(sender),
      storage: { ...testStorage, put: () => Promise.reject(new Error("bucket down")) },
    };
    await expect(
      api.message.send(bucketDown, { recipientId: recipient.id, images: [pngFile()] }),
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(
      await sender.context.db
        .select({ id: messageTable.id })
        .from(messageTable)
        .where(eq(messageTable.senderId, sender.id)),
    ).toEqual([]);
  });

  it("sends an image group with a caption: rows, objects, and the thread projection agree", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      body: "two photos",
      images: [pngFile(), pngFile("b.png")],
    });
    expect(sent.attachments).toHaveLength(2);
    for (const attachment of sent.attachments) {
      expect(attachment.kind).toBe("image");
      expect(attachment.url).toMatch(/^\/media\/messages\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.png$/);
      expect(attachment.width).toBe(2);
      expect(attachment.height).toBe(2);
    }
    // The objects exist under the projected paths.
    for (const attachment of sent.attachments) {
      expect(testStorageObjects.has(attachment.url.slice("/media/".length))).toBe(true);
    }

    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(thread.items[0].attachments).toHaveLength(2);
    expect(thread.items[0].attachments[0].position).toBe(0);
    expect(thread.items[0].attachments[1].position).toBe(1);

    // The inbox preview still carries the caption, not a media marker.
    const inbox = await api.message.conversations(contextFor(recipient));
    const row = inbox.items.find((item) => item.conversationId === sent.conversationId);
    expect(row?.lastMessage?.body).toBe("two photos");
    // The kind rides along even beside a caption; the client prefers the body.
    expect(row?.lastMessage?.mediaKind).toBe("image");
  });

  it("sends a media-only message: empty body is legal beside an attachment, and the preview names the kind", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      images: [pngFile()],
    });
    expect(sent.body).toBe("");

    const inbox = await api.message.conversations(contextFor(recipient));
    const row = inbox.items.find((item) => item.conversationId === sent.conversationId);
    expect(row?.lastMessage?.body).toBe("");
    expect(row?.lastMessage?.mediaKind).toBe("image");
  });

  it("refuses a text-only empty body still — the empty body is legal only beside media", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await sendRefused(sender, { recipientId: recipient.id, body: "" });
  });

  it("refuses image uploads that are not images, writing nothing anywhere", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const objectsBefore = testStorageObjects.size;
    await expect(
      api.message.send(contextFor(sender), {
        recipientId: recipient.id,
        images: [new File(["definitely not a png"], "x.png", { type: "image/png" })],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    // The refused send leaves no conversation for the pair — and therefore no
    // participants or messages of its own — and no object.
    expect((await pairRowCounts(contextFor(sender), sender.id, recipient.id)).conversations).toBe(
      0,
    );
    expect(testStorageObjects.size).toBe(objectsBefore);
  });

  it("refuses mixing media kinds in one message", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await sendRefused(sender, {
      recipientId: recipient.id,
      images: pngFile(),
      voice: voiceFile(),
      voiceDurationMs: "1500",
    });
  });

  it("refuses a voice and an uploaded video in the same message", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const videoId = crypto.randomUUID();
    await sender.context.db.insert(videoTable).values({
      id: videoId,
      authorId: sender.id,
      state: "uploaded",
      byteSize: 100,
      streamCreatorId: `mytuums-test:${videoId}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await sendRefused(sender, {
      recipientId: recipient.id,
      voice: voiceFile(),
      voiceDurationMs: "1500",
      videoId,
    });
    expect((await pairRowCounts(contextFor(sender), sender.id, recipient.id)).conversations).toBe(
      0,
    );
  });

  it("sends a voice note: sniffed type wins, duration is the caller's declared measurement", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      body: "listen",
      voice: voiceFile(),
      voiceDurationMs: 4200,
    });
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].kind).toBe("voice");
    expect(sent.attachments[0].contentType).toBe("audio/webm");
    expect(sent.attachments[0].durationMs).toBe(4200);
    expect(sent.attachments[0].url.endsWith(".webm")).toBe(true);

    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(thread.items[0].attachments[0].durationMs).toBe(4200);
  });

  it("refuses a voice note that is not audio and one that misses its declared duration", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await expect(
      api.message.send(contextFor(sender), {
        recipientId: recipient.id,
        voice: new File([MESSAGE_PNG], "fake.webm", { type: "audio/webm" }),
        voiceDurationMs: 1000,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      api.message.send(contextFor(sender), { recipientId: recipient.id, voice: voiceFile() }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("queues an uploaded video: the message lands now, the video flips to queued, and the job intent commits in the same batch", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    await followUser(recipient.context.db, recipient.id, sender.id);
    const videoId = crypto.randomUUID();
    await sender.context.db.insert(videoTable).values({
      id: videoId,
      authorId: sender.id,
      state: "uploaded",
      byteSize: 123_456,
      streamCreatorId: `mytuums-test:${videoId}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      body: "watch this",
      videoId,
    });
    expect(sent.attachments).toHaveLength(1);
    expect(sent.attachments[0].kind).toBe("video");
    expect(sent.attachments[0].video?.state).toBe("queued");
    expect(sent.attachments[0].url).toBe(`/media/videos/${videoId}/master.m3u8`);

    const [row] = await sender.context.db
      .select()
      .from(videoTable)
      .where(eq(videoTable.id, videoId));
    expect(row.state).toBe("queued");
    const [intent] = await sender.context.db
      .select()
      .from(jobIntent)
      .where(eq(jobIntent.entityId, videoId));
    expect(intent).toMatchObject({ id: `video-${videoId}`, kind: "video", entityId: videoId });

    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(thread.items[0].attachments[0].video?.state).toBe("queued");
  });

  it("dispatches the video job only after a video message commits, never for a text send", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const dispatched: string[] = [];
    const context = {
      ...contextFor(sender),
      videoJobs: {
        dispatch: (id: string) => {
          dispatched.push(id);
          return Promise.resolve(true);
        },
      },
    };

    // A text send owns no video intent, so it dispatches nothing.
    await api.message.send(context, { recipientId: recipient.id, body: "no video" });
    expect(dispatched).toEqual([]);

    const videoId = crypto.randomUUID();
    await sender.context.db.insert(videoTable).values({
      id: videoId,
      authorId: sender.id,
      state: "uploaded",
      byteSize: 123_456,
      streamCreatorId: `mytuums-test:${videoId}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await api.message.send(context, { recipientId: recipient.id, videoId });

    // The dispatch id, sent after the transaction that wrote the intent.
    expect(dispatched).toEqual([`video-${videoId}`]);
  });

  it.each([false, true])(
    "a video cancelled after pre-read leaves conversation state unchanged (hidden: %s)",
    async (hidden) => {
      const sender = await createTestUser();
      const recipient = await createTestUser();
      const context = contextFor(sender);
      if (hidden) {
        const sent = await send(context, recipient.id, "Earlier message");
        await api.message.hide(context, { conversationId: sent.conversationId });
      }
      const before = await pairRowCounts(context, sender.id, recipient.id);
      const id = crypto.randomUUID();
      await context.db.insert(videoTable).values({
        id,
        authorId: sender.id,
        state: "uploaded",
        byteSize: 100,
        streamCreatorId: `mytuums-test:${id}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      });
      // Deterministically land cancellation between the courtesy read and the
      // atomic send; the store's own write still runs afterwards.
      const restore = interceptNextWrite(context.db, async () => {
        await context.db
          .update(videoTable)
          .set({ state: "cancelled" })
          .where(eq(videoTable.id, id));
      });
      try {
        await expect(
          api.message.send(context, { recipientId: recipient.id, videoId: id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        restore();
      }
      expect(await pairRowCounts(context, sender.id, recipient.id)).toEqual(before);
      const participants = await context.db
        .select({ status: conversationParticipant.status })
        .from(conversationParticipant)
        .where(eq(conversationParticipant.userId, sender.id));
      expect(participants).toEqual(hidden ? [{ status: "hidden" }] : []);
    },
  );

  it("refuses a video the caller does not own or that Stream has not accepted fully", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const other = await createTestUser();
    const [foreignId, processingId] = [crypto.randomUUID(), crypto.randomUUID()];
    await other.context.db.insert(videoTable).values({
      id: foreignId,
      authorId: other.id,
      state: "uploaded",
      byteSize: 1,
      streamCreatorId: `mytuums-test:${foreignId}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await sender.context.db.insert(videoTable).values({
      id: processingId,
      authorId: sender.id,
      state: "processing",
      byteSize: 1,
      streamCreatorId: `mytuums-test:${processingId}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await expect(
      api.message.send(contextFor(sender), { recipientId: recipient.id, videoId: foreignId }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      api.message.send(contextFor(sender), { recipientId: recipient.id, videoId: processingId }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("hides a tombstoned message's attachments with its body in the thread", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      images: [pngFile()],
    });
    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    const thread = await api.message.thread(contextFor(recipient), {
      conversationId: sent.conversationId,
    });
    expect(thread.items[0].deletedAt).not.toBeNull();
    expect(thread.items[0].attachments).toHaveLength(0);
  });

  it("gates attachment media: participants yes, strangers and the signed-out no, moderators only through a report", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const stranger = await createTestUser();
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      images: [pngFile()],
    });
    const key = sent.attachments[0].url.slice("/media/".length);

    expect(await canViewMessageMedia(contextFor(sender).db, key, sender.id)).toBe(true);
    expect(await canViewMessageMedia(contextFor(recipient).db, key, recipient.id)).toBe(true);
    expect(await canViewMessageMedia(contextFor(stranger).db, key, stranger.id)).toBe(false);
    expect(await canViewMessageMedia(contextFor(recipient).db, key, null)).toBe(false);

    const staff = await createTestUser();
    await setUserRole(staff.id, "moderator");
    expect(await canViewMessageMedia(contextFor(staff).db, key, staff.id)).toBe(false);
    await api.moderation.report(contextFor(recipient), {
      targetType: "message",
      targetId: sent.id,
      reason: "spam",
    });
    expect(await canViewMessageMedia(contextFor(staff).db, key, staff.id)).toBe(true);

    // A tombstone closes the participant pass; the report keeps the moderator's open.
    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    expect(await canViewMessageMedia(contextFor(sender).db, key, sender.id)).toBe(false);
    expect(await canViewMessageMedia(contextFor(staff).db, key, staff.id)).toBe(true);
  });

  it("retains every image in report evidence after the message is deleted", async () => {
    const sender = await createTestUser();
    const recipient = await createTestUser();
    const sent = await api.message.send(contextFor(sender), {
      recipientId: recipient.id,
      images: [pngFile(), pngFile("second.png")],
    });
    await api.moderation.report(contextFor(recipient), {
      targetType: "message",
      targetId: sent.id,
      reason: "spam",
    });
    const snapshot = await messageReportSnapshot(contextFor(recipient).db, sent.id);
    expect(snapshot?.version).toBe(2);
    if (snapshot?.version !== 2) throw new Error("Expected a v2 message report snapshot.");
    const reported = snapshot.messages.find((entry) => entry.id === sent.id);
    expect(reported?.attachments.map((attachment) => attachment.url)).toEqual(
      sent.attachments.map((attachment) => attachment.url),
    );
    await api.message.deleteMessage(contextFor(sender), { messageId: sent.id });
    const staff = await createTestUser();
    await setUserRole(staff.id, "moderator");
    for (const attachment of sent.attachments) {
      expect(
        await canViewMessageMedia(
          contextFor(staff).db,
          attachment.url.slice("/media/".length),
          staff.id,
        ),
      ).toBe(true);
    }
  });
});

it("retires failed message videos without losing the message or blocking Stream cleanup", async () => {
  const sender = await createTestUser();
  const recipient = await createTestUser();
  const id = crypto.randomUUID();
  const db = sender.context.db;
  await db.insert(videoTable).values({
    id,
    authorId: sender.id,
    state: "uploaded",
    byteSize: 100,
    streamCreatorId: `mytuums-test:${id}`,
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  const sent = await api.message.send(contextFor(sender), {
    recipientId: recipient.id,
    videoId: id,
  });
  await failStreamVideo(db, id);
  await db
    .update(videoCleanup)
    .set({ createdAt: new Date(Date.now() - 2 * 86_400_000) })
    .where(eq(videoCleanup.videoId, id));
  const result = await cleanStreamUploads(db, {
    remove: () => Promise.resolve(),
    findUploads: () => Promise.resolve([]),
  });
  expect(result.deferred).toBe(0);
  expect(await db.select().from(videoTable).where(eq(videoTable.id, id))).toHaveLength(0);
  const thread = await api.message.thread(contextFor(recipient), {
    conversationId: sent.conversationId,
  });
  expect(thread.items[0].attachments[0]).toMatchObject({ kind: "video", video: null });
  expect(
    await db.select().from(messageAttachment).where(eq(messageAttachment.messageId, sent.id)),
  ).toHaveLength(1);
});
