import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { createDatabase } from "@my-tuums/db";
import { post as d1Post, user as d1User } from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db } from "../testing/runtime.js";
import { contextFor, createTestUser, truncateAll, type TestUser } from "../testing/harness.js";
import { appRouter } from "../router.js";
import { getThread, listPosts } from "./posts.js";
import { publishPost } from "./post-publication.js";
import { addPostReaction } from "./post-reactions.js";
import { countingD1, countingPg } from "./counting.js";

/** Round trips per call on both implementations, BEGIN and COMMIT included. */

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let author: TestUser;
const ids = { root: "", reply1: "", reply2: "", reply3: "", target: "" };

async function copyUser(testUser: TestUser): Promise<void> {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, testUser.id));
  await pgDatabase.insert(pgSchema.user).values({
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
  });
}

async function insertPost(
  id: string,
  content: string,
  parentId: string | null,
  createdAt: Date,
): Promise<void> {
  const values = {
    id,
    authorId: author.id,
    content,
    parentId,
    createdAt,
  };
  await db.insert(d1Post).values(values);
  await pgDatabase.insert(pgSchema.post).values(values);
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  author = await createTestUser({ username: "trip-author" });
  await copyUser(author);
  for (const key of ["root", "reply1", "reply2", "reply3", "target"] as const) {
    ids[key] = randomUUID();
  }
  const base = Date.UTC(2026, 0, 1);
  await insertPost(ids.root, "root", null, new Date(base));
  await insertPost(ids.reply1, "reply one", ids.root, new Date(base + 1000));
  await insertPost(ids.reply2, "reply two", ids.reply1, new Date(base + 2000));
  await insertPost(ids.reply3, "reply three", ids.reply2, new Date(base + 3000));
  await insertPost(ids.target, "like target", null, new Date(base + 4000));
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

it("reports the trips for every post call on both implementations", async () => {
  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  const pgCounter = await countingPg(pgDb);
  const trips: { call: string; d1: number; pg: number }[] = [];

  const pair = async <A, B>(name: string, d1Run: () => Promise<A>, pgRun: () => Promise<B>) => {
    await d1Run();
    const d1Count = d1.take();
    await pgRun();
    const pgCount = pgCounter.take();
    trips.push({ call: name, d1: d1Count, pg: pgCount });
  };

  try {
    await pair(
      "create text",
      () =>
        call(
          appRouter.post.create,
          { content: "trip create text" },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () =>
        publishPost(pgCounter.db, {
          postId: randomUUID(),
          authorId: author.id,
          content: "trip create text",
          parentId: null,
          quotedPostId: null,
          isPrivate: false,
          attachments: [],
        }),
    );

    await pair(
      "reply",
      () =>
        call(
          appRouter.post.create,
          { content: "trip reply", parentId: ids.root },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () =>
        publishPost(pgCounter.db, {
          postId: randomUUID(),
          authorId: author.id,
          content: "trip reply",
          parentId: ids.root,
          quotedPostId: null,
          isPrivate: false,
          attachments: [],
        }),
    );

    await pair(
      "like",
      () =>
        call(
          appRouter.post.like,
          { postId: ids.target },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () => addPostReaction(pgCounter.db, { postId: ids.target, actorId: author.id, kind: "like" }),
    );

    await pair(
      "thread",
      () =>
        call(
          appRouter.post.thread,
          { postId: ids.reply3 },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () => getThread(pgCounter.db, { postId: ids.reply3, viewerId: author.id }),
    );

    await pair(
      "list global",
      () =>
        call(
          appRouter.post.list,
          { feed: "global", limit: 20 },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () => listPosts(pgCounter.db, { feed: "global", limit: 20, viewerId: author.id }),
    );

    await pair(
      "list bookmarks",
      () =>
        call(
          appRouter.post.list,
          { feed: "bookmarks", limit: 20 },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () => listPosts(pgCounter.db, { feed: "bookmarks", limit: 20, viewerId: author.id }),
    );

    console.log("post trips (D1 vs Postgres):", JSON.stringify(trips));

    const byName = new Map(trips.map((trip) => [trip.call, trip.pg]));
    expect(byName.get("create text")).toBeLessThanOrEqual(4);
    expect(byName.get("reply")).toBeLessThanOrEqual(5);
    expect(byName.get("like")).toBeLessThanOrEqual(5);
    expect(byName.get("thread")).toBeLessThanOrEqual(3);
    expect(byName.get("list global")).toBeLessThanOrEqual(4);
    expect(byName.get("list bookmarks")).toBeLessThanOrEqual(4);
  } finally {
    pgCounter.close();
  }
}, 60_000);
