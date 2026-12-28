import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createMatchCardTokenSigner } from "./match-card.js";
import { createSteamGameCardTokenSigner } from "./steam-game-card.js";
import { getThread, listPosts } from "./posts.js";
import { publishPost } from "./post-publication.js";
import { addPostBookmark, addPostReaction, removePostReaction } from "./post-reactions.js";
import { createPost } from "./post-service.js";
import { countingPg } from "./testing/counting.js";

/** Round trips per post call, BEGIN and COMMIT included. */

let pgDb: PgTestDatabase;
let pgDatabase: PgDatabase;
const authorId = "trip-author";
const ids = { root: "", reply1: "", reply2: "", reply3: "", target: "" };

async function insertPost(
  id: string,
  content: string,
  parentId: string | null,
  createdAt: Date,
): Promise<void> {
  await pgDatabase.insert(pgSchema.post).values({ id, authorId, content, parentId, createdAt });
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  pgDatabase = createPgDatabase(pgDb.pool);
  await pgDatabase.insert(pgSchema.user).values({
    id: authorId,
    name: authorId,
    email: `${authorId}@example.test`,
    emailVerified: true,
    username: authorId,
  });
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
  await pgDb.drop();
});

it("keeps every post call within its round-trip ceiling", async () => {
  const counter = await countingPg(pgDb);
  const trips: { call: string; pg: number }[] = [];

  const measure = async <T>(name: string, run: () => Promise<T>) => {
    await run();
    trips.push({ call: name, pg: counter.take() });
  };

  try {
    await measure("create text", () =>
      publishPost(counter.db, {
        postId: randomUUID(),
        authorId,
        content: "trip create text",
        parentId: null,
        quotedPostId: null,
        isPrivate: false,
        attachments: [],
      }),
    );

    await measure("reply", () =>
      publishPost(counter.db, {
        postId: randomUUID(),
        authorId,
        content: "trip reply",
        parentId: ids.root,
        quotedPostId: null,
        isPrivate: false,
        attachments: [],
      }),
    );

    const [author] = await pgDatabase.select().from(pgSchema.user);
    if (!author) throw new Error("no author");
    const secret = "trips-test-secret-of-at-least-32-chars";
    const services = {
      db: counter.db,
      storage: null,
      videoUploads: null,
      matchCardToken: createMatchCardTokenSigner(secret),
      steamGameCardToken: createSteamGameCardTokenSigner(secret),
    };
    await measure("reply (service)", () =>
      createPost(services, author, {
        content: "trip reply through the service",
        parentId: ids.root,
        isPrivate: false,
        attachments: [],
      }),
    );

    const target = { postId: ids.target, actorId: authorId };
    await measure("like", () => addPostReaction(counter.db, { ...target, kind: "like" }));
    await measure("unlike", () => removePostReaction(counter.db, { ...target, kind: "like" }));
    await measure("bookmark", () => addPostBookmark(counter.db, ids.target, authorId));

    await measure("thread", () =>
      getThread(counter.db, { postId: ids.reply3, viewerId: authorId }),
    );

    await measure("list global", () =>
      listPosts(counter.db, { feed: "global", limit: 20, viewerId: authorId }),
    );

    await measure("list bookmarks", () =>
      listPosts(counter.db, { feed: "bookmarks", limit: 20, viewerId: authorId }),
    );

    console.log("post trips:", JSON.stringify(trips));

    const byName = new Map(trips.map((trip) => [trip.call, trip.pg]));
    expect(byName.get("create text")).toBeLessThanOrEqual(4);
    expect(byName.get("reply")).toBeLessThanOrEqual(5);
    // The same reply: publication's locks are the only check of a text.
    expect(byName.get("reply (service)")).toBe(byName.get("reply"));
    expect(byName.get("like")).toBeLessThanOrEqual(5);
    expect(byName.get("unlike")).toBeLessThanOrEqual(1);
    expect(byName.get("bookmark")).toBeLessThanOrEqual(1);
    expect(byName.get("thread")).toBeLessThanOrEqual(1);
    expect(byName.get("list global")).toBeLessThanOrEqual(2);
    expect(byName.get("list bookmarks")).toBeLessThanOrEqual(1);
  } finally {
    counter.close();
  }
}, 60_000);
