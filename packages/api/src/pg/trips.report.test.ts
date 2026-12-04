import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, it } from "vitest";
import { call } from "@orpc/server";
import { eq } from "drizzle-orm";
import { createAuth } from "@my-tuums/auth";
import { createPgAuth } from "@my-tuums/auth/pg";
import { createDatabase } from "@my-tuums/db";
import {
  conversation as d1Conversation,
  conversationParticipant as d1Participant,
  follow as d1Follow,
  post as d1Post,
  postAttachment as d1Attachment,
  user as d1User,
} from "@my-tuums/db/schema";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db, webOrigin } from "../testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  truncateAll,
  type TestUser,
} from "../testing/harness.js";
import { appRouter } from "../router.js";
import { getThread, listPosts } from "./posts.js";
import { addPostReaction } from "./post-reactions.js";
import { canViewPostMedia } from "./post-media.js";
import { sendMessage } from "./messages.js";
import { countingD1, countingPg } from "./counting.js";

/**
 * The database statements one request makes, on D1 and Postgres, for the
 * endpoints the plan names. The session lookup is counted on its own.
 */

const secret = "vitest-integration-secret-at-least-32-chars";

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
let author: TestUser;
let viewer: TestUser;
let rootId: string;
let targetId: string;
let conversationId: string;
const mediaPath = "/media/posts/trip/attachment.png";

async function copyUser(person: TestUser) {
  const [row] = await db.select().from(d1User).where(eq(d1User.id, person.id));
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
    banned: row.banned,
    banReason: row.banReason,
    banExpires: row.banExpires,
    dateOfBirth: row.dateOfBirth,
    legalAcceptedAt: row.legalAcceptedAt,
    legalVersion: row.legalVersion,
    isPrivate: row.isPrivate,
  });
}

async function post(id: string, content: string, parentId: string | null, at: Date) {
  const values = { id, authorId: author.id, content, parentId, createdAt: at };
  await db.insert(d1Post).values(values);
  await pgDatabase.insert(pgSchema.post).values(values);
}

async function participant(userId: string) {
  const values = {
    conversationId,
    userId,
    status: "active" as const,
    membership: "joined" as const,
  };
  await db.insert(d1Participant).values(values);
  await pgDatabase.insert(pgSchema.conversationParticipant).values(values);
}

beforeAll(async () => {
  await truncateAll();
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  author = await createTestUser({ username: "trip-report-a" });
  viewer = await createTestUser({ username: "trip-report-b" });
  await copyUser(author);
  await copyUser(viewer);
  rootId = randomUUID();
  targetId = randomUUID();
  conversationId = randomUUID();
  const base = Date.UTC(2026, 5, 1);
  await post(rootId, "trip root", null, new Date(base));
  await post(targetId, "trip target", null, new Date(base + 1000));
  await post(randomUUID(), "trip reply", rootId, new Date(base + 2000));

  const attachment = {
    id: randomUUID(),
    postId: rootId,
    position: 0,
    mediaPath,
    contentType: "image/png",
    byteSize: 10,
    width: 1,
    height: 1,
  };
  await db.insert(d1Attachment).values(attachment);
  await pgDatabase.insert(pgSchema.postAttachment).values(attachment);

  const pair = [author.id, viewer.id].sort();
  const conversation = {
    id: conversationId,
    userAId: pair[0]!,
    userBId: pair[1]!,
    kind: "direct" as const,
  };
  await db.insert(d1Conversation).values(conversation);
  await pgDatabase.insert(pgSchema.conversation).values(conversation);
  await participant(author.id);
  await participant(viewer.id);
  for (const [followerId, followingId] of [
    [author.id, viewer.id],
    [viewer.id, author.id],
  ] as const) {
    await db.insert(d1Follow).values({ followerId, followingId }).onConflictDoNothing();
    await pgDatabase
      .insert(pgSchema.follow)
      .values({ followerId, followingId })
      .onConflictDoNothing();
  }
});

afterAll(async () => {
  await truncateAll();
  await pgDb.drop();
  await closeDb();
});

it("reports statements per request on D1 and Postgres", async () => {
  const d1 = countingD1(db.$client);
  const d1Db = createDatabase(d1.binding);
  const pgCounter = await countingPg(pgDb);
  const allow = {
    consume: () => Promise.resolve({ allowed: true, retryAfter: null }),
    get: () => Promise.resolve(null),
    set: () => Promise.resolve(),
  };
  const d1Auth = createAuth({
    db: d1Db,
    origin: webOrigin,
    secret,
    sendEmail: () => Promise.resolve(),
  });
  const pgAuth = createPgAuth({
    db: pgCounter.db,
    origin: webOrigin,
    secret,
    rateLimitStorage: allow,
  });
  const cookie = `better-auth.session_token=${author.sessionCookie}`;
  const headers = new Headers({ cookie });
  const rows: { call: string; d1: number; pg: number }[] = [];

  const pair = async <A, B>(name: string, d1Run: () => Promise<A>, pgRun: () => Promise<B>) => {
    await d1Run();
    const d1Count = d1.take();
    await pgRun();
    rows.push({ call: name, d1: d1Count, pg: pgCounter.take() });
  };

  try {
    await pair(
      "session read",
      () => d1Auth.api.getSession({ headers }),
      () => pgAuth.api.getSession({ headers }),
    );
    await pair(
      "signed-out post page",
      async () => {
        await call(
          appRouter.post.thread,
          { postId: rootId },
          { context: { ...anonContext, db: d1Db } },
        );
        await call(
          appRouter.post.list,
          { parentId: rootId },
          { context: { ...anonContext, db: d1Db } },
        );
      },
      async () => {
        await getThread(pgCounter.db, { postId: rootId, viewerId: null });
        await listPosts(pgCounter.db, { parentId: rootId, viewerId: null, limit: 20 });
      },
    );
    await pair(
      "home feed page 1",
      () =>
        call(
          appRouter.post.list,
          { feed: "global", limit: 20 },
          { context: { ...contextFor(viewer), db: d1Db } },
        ),
      () => listPosts(pgCounter.db, { feed: "global", limit: 20, viewerId: viewer.id }),
    );
    await pair(
      "thread",
      () =>
        call(
          appRouter.post.thread,
          { postId: rootId },
          { context: { ...contextFor(viewer), db: d1Db } },
        ),
      () => getThread(pgCounter.db, { postId: rootId, viewerId: viewer.id }),
    );
    await pair(
      "send message",
      () =>
        call(
          appRouter.message.send,
          { recipientId: viewer.id, body: "trip message" },
          { context: { ...contextFor(author), db: d1Db } },
        ),
      () =>
        sendMessage(pgCounter.db, {
          senderId: author.id,
          recipientId: viewer.id,
          body: "trip message",
        }),
    );
    await pair(
      "like",
      () =>
        call(
          appRouter.post.like,
          { postId: targetId },
          { context: { ...contextFor(viewer), db: d1Db } },
        ),
      () => addPostReaction(pgCounter.db, { postId: targetId, actorId: viewer.id, kind: "like" }),
    );
    await pair(
      "/media image",
      async () => {
        // The Node-side D1 binding proxy cannot bind the authorizer's role
        // array; the workerd media route is covered by native-rpc-media.
        try {
          await canViewPostMedia(d1Db, mediaPath.slice("/media/".length), viewer.id);
        } catch {
          return;
        }
      },
      () => canViewPostMedia(pgCounter.db, mediaPath.slice("/media/".length), viewer.id),
    );

    console.log("request trips (D1 vs Postgres):", JSON.stringify(rows));
    for (const row of rows) {
      if (row.d1 < 1) throw new Error(`${row.call}: D1 made no statement.`);
      if (row.pg < 1) throw new Error(`${row.call}: Postgres made no statement.`);
    }
  } finally {
    pgCounter.close();
  }
}, 60_000);
