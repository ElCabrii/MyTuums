import { expect, it } from "vitest";
import { call } from "@orpc/server";
import { desc, eq } from "drizzle-orm";
import { moderationAction as d1Action } from "@my-tuums/db/schema";
import { createDatabase } from "@my-tuums/db";
import { closeDb, db } from "../testing/runtime.js";
import {
  anonContext,
  contextFor,
  createTestUser,
  freshSessionFor,
  seedPosts,
  setUserRole,
  truncateAll,
} from "../testing/harness.js";
import { createRateLimiter } from "../rate-limit.js";
import { appRouter } from "../router.js";
import { countingD1 } from "./counting.js";

/** D1's own round trips for the moderation calls Postgres is measured against. */

it("reports D1 trips for report, ban, remove, appeal and queue", async () => {
  await truncateAll();
  const admin = await freshSessionFor(
    await (async () => {
      const person = await createTestUser();
      await setUserRole(person.id, "admin");
      return person;
    })(),
  );
  const mod = await freshSessionFor(
    await (async () => {
      const person = await createTestUser();
      await setUserRole(person.id, "moderator");
      return person;
    })(),
  );
  const reporter = await createTestUser();
  const banTarget = await createTestUser();
  const author = await createTestUser();
  const [post] = await seedPosts(author.id, 1);

  const counter = countingD1(db.$client);
  const database = createDatabase(counter.binding);
  const ctx = (person: typeof reporter) => ({
    ...contextFor(person, createRateLimiter()),
    db: database,
  });

  const trips: { call: string; d1: number }[] = [];
  const measure = async <T>(name: string, run: () => Promise<T>) => {
    counter.take();
    await run();
    trips.push({ call: name, d1: counter.take() });
  };

  try {
    await measure("report", () =>
      call(
        appRouter.moderation.report,
        { targetType: "post", targetId: post.id, reason: "spam" },
        { context: ctx(reporter) },
      ),
    );
    await measure("ban", () =>
      call(
        appRouter.moderation.banUser,
        { userId: banTarget.id, reason: "trip" },
        { context: ctx(admin) },
      ),
    );
    await measure("remove", () =>
      call(
        appRouter.moderation.removePost,
        { postId: post.id, reason: "trip" },
        { context: ctx(mod) },
      ),
    );
    const [action] = await db
      .select()
      .from(d1Action)
      .where(eq(d1Action.action, "user_banned"))
      .orderBy(desc(d1Action.createdAt))
      .limit(1);
    const token = await contextFor(admin).appealToken.sign({
      purpose: "appeal",
      actionId: action.id,
      userId: banTarget.id,
      nonce: crypto.randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    await measure("appeal", () =>
      call(
        appRouter.moderation.appealOpen,
        { token, reason: "please review this" },
        { context: { ...anonContext, db: database, rateLimiter: createRateLimiter() } },
      ),
    );
    await measure("queue", () =>
      call(appRouter.moderation.queue, { limit: 20 }, { context: ctx(mod) }),
    );
    console.log("D1 moderation trips:", JSON.stringify(trips));
    expect(trips).toHaveLength(5);
  } finally {
    await truncateAll();
    await closeDb();
  }
}, 60_000);
