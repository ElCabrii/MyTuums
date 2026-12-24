import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import * as pg from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { createAppealTokenSigner } from "./appeal-token.js";
import type { EmailSender } from "./context.js";
import { countingPg } from "./testing/counting.js";
import { banUserEffect, removePostEffect, suspendUserEffect } from "./moderation-actions.js";
import { openAppeal } from "./appeal-intake.js";
import { listModerationQueue } from "./moderation-queue.js";
import { reportContent } from "./moderation.js";

/** Round trips per call on Postgres, BEGIN and COMMIT included. */

let pgDb: PgTestDatabase;
let db: PgDatabase;
const signer = createAppealTokenSigner("moderation-trips-secret-32-characters");
const emailSender: EmailSender = { send: () => Promise.resolve() };
const context = (database: PgDatabase) => ({
  db: database,
  emailSender,
  webOrigin: "http://localhost:3001",
  appealToken: signer,
  requestId: "trips",
});

async function user(id: string, role = "user") {
  await pgDb.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1,$1,$1||'@x.test',true,$1,$2) on conflict (id) do nothing`,
    [id, role],
  );
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  await user("t-admin", "admin");
  await user("t-mod", "moderator");
  await user("t-user");
  await user("t-suspend");
  await pgDb.pool.query(`insert into post (id, author_id, content) values ($1, 't-user', 'trip')`, [
    randomUUID(),
  ]);
});
afterAll(async () => {
  await pgDb.drop();
});

it("reports trips per moderation call", async () => {
  const counter = await countingPg(pgDb);
  const trips: { call: string; pg: number }[] = [];
  const measure = async <T>(name: string, run: () => Promise<T>) => {
    await run();
    trips.push({ call: name, pg: counter.take() });
  };
  try {
    const postId = randomUUID();
    await pgDb.pool.query(
      `insert into post (id, author_id, content) values ($1, 't-user', 'trip')`,
      [postId],
    );
    await measure("report", () =>
      reportContent(counter.db, {
        reporterId: "t-user",
        targetType: "post",
        targetId: postId,
        reason: "spam",
      }),
    );
    await measure("ban", () =>
      banUserEffect(context(counter.db), {
        userId: "t-user",
        actorId: "t-admin",
        actorRole: "admin",
        reason: "trip",
      }),
    );
    await measure("remove", () =>
      removePostEffect(context(counter.db), {
        postId,
        actorId: "t-admin",
        actorRole: "admin",
        reason: "trip",
      }),
    );
    await measure("suspend", () =>
      suspendUserEffect(context(counter.db), {
        userId: "t-suspend",
        actorId: "t-admin",
        actorRole: "admin",
        reason: "trip",
        durationSeconds: 3600,
      }),
    );
    const target = `t-appeal-${randomUUID()}`;
    await user(target);
    const ban = await banUserEffect(context(counter.db), {
      userId: target,
      actorId: "t-admin",
      actorRole: "admin",
      reason: "trip",
    });
    counter.take();
    const [action] = await db
      .select()
      .from(pg.moderationAction)
      .where(eq(pg.moderationAction.targetId, target))
      .limit(1);
    if (!action) throw new Error("no action");
    const token = await signer.sign({
      purpose: "appeal",
      actionId: action.id,
      userId: target,
      nonce: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
    });
    await measure("appeal", () =>
      openAppeal(counter.db, { token, reason: "please review this", appealToken: signer }),
    );
    void ban;
    await measure("queue page", () =>
      listModerationQueue(counter.db, { viewerId: "t-admin", limit: 20 }),
    );
    console.log("moderation trips:", JSON.stringify(trips));
    const by = new Map(trips.map((trip) => [trip.call, trip.pg]));
    expect(by.get("report")).toBeLessThanOrEqual(6);
    expect(by.get("ban")).toBeLessThanOrEqual(4);
    expect(by.get("remove")).toBeLessThanOrEqual(6);
    expect(by.get("suspend")).toBeLessThanOrEqual(4);
    expect(by.get("appeal")).toBeLessThanOrEqual(5);
    // One role gate + the two queue halves + the page preview query.
    expect(by.get("queue page")).toBeLessThanOrEqual(4);
  } finally {
    counter.close();
  }
}, 60_000);
