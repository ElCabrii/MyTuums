import { call } from "@orpc/server";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@my-tuums/db/schema";
import { follow, post, postRepost } from "@my-tuums/db/schema";
import { beforeEach, expect, it } from "vitest";
import { appRouter } from "./router.js";
import { db } from "./testing/runtime.js";
import { contextFor, createTestUser, truncateAll } from "./testing/harness.js";

beforeEach(truncateAll);

it("the continuation query reaches both event arms through their indexes", async () => {
  const viewer = await createTestUser();
  const followed = await createTestUser();
  await db.insert(follow).values({ followerId: viewer.id, followingId: followed.id });
  const rows = await db
    .insert(post)
    .values(
      Array.from({ length: 6 }, (_, index) => ({
        authorId: followed.id,
        content: `Old post ${index}`,
        createdAt: new Date(Date.UTC(2020, 0, index + 1)),
      })),
    )
    .returning({ id: post.id });
  await db.insert(postRepost).values(
    rows.slice(0, 3).map((row, index) => ({
      postId: row.id,
      userId: followed.id,
      createdAt: new Date(Date.UTC(2020, 1, index + 1)),
    })),
  );

  const captured: { sql: string; params: unknown[] }[] = [];
  const loggedDb = drizzle(db.$client, {
    schema,
    logger: { logQuery: (sql, params) => captured.push({ sql, params }) },
  });
  const input = { feed: "following", ranked: true, limit: 1 } as const;
  const first = await call(appRouter.post.list, input, {
    context: { ...contextFor(viewer), db: loggedDb },
  });
  await call(
    appRouter.post.list,
    { ...input, cursor: first.nextCursor ?? undefined },
    { context: { ...contextFor(viewer), db: loggedDb } },
  );

  const continuation = captured.find((query) => query.sql.includes("rank_continuation_events"));
  if (!continuation) throw new Error("the ranked feed did not issue a continuation query");
  const plan = await db.$client
    .prepare(`explain query plan ${continuation.sql}`)
    .bind(...continuation.params)
    .all<{ detail: string }>();
  const details = plan.results.map((row) => row.detail);
  // The authored arm is bounded by the snapshot time through the top-level
  // post index; the repost arm joins originals through the repost key. Neither
  // arm is a full table scan (the window over the merged events is).
  expect(details).toContain(
    "SEARCH post USING INDEX post_parent_created_idx (parent_id=? AND created_at<?)",
  );
  expect(
    details.some((detail) =>
      detail.startsWith("SEARCH post_repost USING INDEX sqlite_autoindex_post_repost_1"),
    ),
  ).toBe(true);
  expect(details.some((detail) => detail.startsWith("SCAN post_repost"))).toBe(false);
  expect(details.some((detail) => detail.startsWith("SCAN post "))).toBe(false);
});
