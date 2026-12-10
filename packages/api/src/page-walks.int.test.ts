import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conversation, followRequest, user } from "@my-tuums/db/schema";
import { closeDb, db } from "./testing/runtime.js";
import { appRouter } from "./router.js";
import { contextFor, createTestUser, truncateAll } from "./testing/harness.js";
import { followUser } from "./follow-lifecycle.js";
import { listFollowRequests } from "./users.js";

beforeAll(async () => {
  await truncateAll();
});

afterAll(async () => {
  await truncateAll();
  await closeDb();
});

/** The house total order every page below must walk: (time desc, id desc). */
function expectedOrder(entries: { id: string; at: number }[]): string[] {
  return [...entries]
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    .map((entry) => entry.id);
}

/** Walks `limit: 2` pages to exhaustion and returns the ids in order. */
async function walkPages(
  fetchPage: (cursor?: string) => Promise<{
    items: { id: string }[];
    nextCursor: string | null;
  }>,
): Promise<string[]> {
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await fetchPage(cursor);
    seen.push(...page.items.map((item) => item.id));
    cursor = page.nextCursor ?? undefined;
    pages += 1;
    if (pages > 10) throw new Error("keyset walk did not terminate");
  } while (cursor);
  return seen;
}

/**
 * Several rows share one clock reading in each list, because that is what
 * breaks a keyset walk that forgets its id tie-breaker: the page boundary
 * lands inside a tie and the same row comes back (or one is skipped). Each
 * list has seven rows, so page boundaries fall on ties more than once.
 */
const TIMES = [3_000, 3_000, 2_000, 2_000, 1_000, 1_000, 500];

describe("keyset page walks", () => {
  it("walks message.conversations exactly once, in order, across shared timestamps", async () => {
    const viewer = await createTestUser();
    const conversations: { id: string; at: number }[] = [];
    for (const [index, at] of TIMES.entries()) {
      const other = await createTestUser();
      const sent = await call(
        appRouter.message.send,
        { recipientId: other.id, body: `to ${index}` },
        { context: contextFor(viewer) },
      );
      await db
        .update(conversation)
        .set({ lastMessageAt: new Date(at) })
        .where(eq(conversation.id, sent.conversationId));
      conversations.push({ id: sent.conversationId, at });
    }

    const seen = await walkPages(async (cursor) => {
      const page = await call(
        appRouter.message.conversations,
        { cursor, limit: 2 },
        { context: contextFor(viewer) },
      );
      return {
        items: page.items.map((item) => ({ id: item.conversationId })),
        nextCursor: page.nextCursor,
      };
    });

    expect(seen).toEqual(expectedOrder(conversations));
    expect(new Set(seen).size).toBe(7);
  });

  it("walks message.requests exactly once, in order, across shared timestamps", async () => {
    const viewer = await createTestUser();
    const requests: { id: string; at: number }[] = [];
    for (const [index, at] of TIMES.entries()) {
      const sender = await createTestUser();
      const sent = await call(
        appRouter.message.send,
        { recipientId: viewer.id, body: `request ${index}` },
        { context: contextFor(sender) },
      );
      await db
        .update(conversation)
        .set({ lastMessageAt: new Date(at) })
        .where(eq(conversation.id, sent.conversationId));
      requests.push({ id: sent.conversationId, at });
    }

    const seen = await walkPages(async (cursor) => {
      const page = await call(
        appRouter.message.requests,
        { cursor, limit: 2 },
        { context: contextFor(viewer) },
      );
      return {
        items: page.items.map((item) => ({ id: item.conversationId })),
        nextCursor: page.nextCursor,
      };
    });

    expect(seen).toEqual(expectedOrder(requests));
    expect(new Set(seen).size).toBe(7);
  });

  it("walks the follow-request inbox exactly once, in order, across shared timestamps", async () => {
    const target = await createTestUser();
    await db.update(user).set({ isPrivate: true }).where(eq(user.id, target.id));
    const requesters: { id: string; at: number }[] = [];
    for (const at of TIMES) {
      const requester = await createTestUser();
      await followUser(requester.context.db, requester.id, target.id);
      await db
        .update(followRequest)
        .set({ createdAt: new Date(at) })
        .where(eq(followRequest.requesterId, requester.id));
      requesters.push({ id: requester.id, at });
    }

    const seen = await walkPages(async (cursor) => {
      const page = await listFollowRequests(target.context.db, {
        viewerId: target.id,
        cursor: cursor,
        limit: 2,
      });
      return {
        items: page.items.map((item) => ({ id: item.id })),
        nextCursor: page.nextCursor,
      };
    });

    expect(seen).toEqual(expectedOrder(requesters));
    expect(new Set(seen).size).toBe(7);
  });
});
