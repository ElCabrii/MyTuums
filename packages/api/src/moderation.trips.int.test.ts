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
import { getModerationCase, listModerationQueue } from "./moderation-queue.js";
import { buildMessageReportSnapshot } from "./message-report.js";
import { sendMessage } from "./messages.js";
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

it("lists each open reason once, first reported first, and none from resolved reports", async () => {
  const targetId = randomUUID();
  await Promise.all(["q-1", "q-2", "q-3", "q-4"].map((id) => user(id)));
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  await db.insert(pg.report).values(
    [
      { reporterId: "q-1", reason: "nsfw", createdAt: day(1), resolvedAt: day(2) },
      { reporterId: "q-2", reason: "spam", createdAt: day(3) },
      { reporterId: "q-3", reason: "harassment", createdAt: day(4) },
      { reporterId: "q-4", reason: "spam", createdAt: day(5) },
    ].map((row) => ({ ...row, targetType: "post" as const, targetId })),
  );
  const { items } = await listModerationQueue(db, { viewerId: "t-mod", limit: 50 });
  expect(items.find((item) => item.targetId === targetId)).toMatchObject({
    reportCount: 3,
    reasons: ["spam", "harassment"],
    newestAt: day(5),
  });
});

it("refreshes the videos of every report of a message case in one lookup", async () => {
  await Promise.all(["v-sender", "v-friend", "v-other", "v-old"].map((id) => user(id)));
  const videoId = randomUUID();
  await pgDb.pool.query(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, expires_at)
     values ($1, 'v-sender', 'uploaded', 4096, $2, clock_timestamp() + interval '1 hour')`,
    [videoId, `test:${videoId}`],
  );
  const { id: targetId } = await sendMessage(db, {
    senderId: "v-sender",
    recipientId: "v-friend",
    body: "watch",
    videoId,
  });
  const snapshot = await buildMessageReportSnapshot(db, targetId);
  if (snapshot?.version !== 2) throw new Error("no snapshot");
  const [reported] = snapshot.messages;
  const { attachments, ...textOnly } = reported;
  expect(attachments[0].video?.state).toBe("queued");
  const legacy = { ...snapshot, version: 1 as const, messages: [textOnly] };

  const target = { targetType: "message" as const, targetId };
  const file = (reporterId: string, snapshotJson: typeof snapshot | typeof legacy) =>
    db.insert(pg.report).values({ ...target, reporterId, reason: "spam", snapshotJson });
  await file("v-friend", snapshot);
  await pgDb.pool.query(
    `update video set playback_width = 640, playback_height = 360, playback_duration_seconds = 7
     where id = $1`,
    [videoId],
  );

  const counter = await countingPg(pgDb);
  try {
    await getModerationCase(counter.db, target, "t-mod");
    const oneReport = counter.take();
    await file("v-other", snapshot);
    await file("v-old", legacy);
    const found = await getModerationCase(counter.db, target, "t-mod");
    expect(counter.take()).toBe(oneReport);

    if (found.target.kind !== "message") throw new Error("not a message case");
    const evidence = new Map(found.target.evidence.map((item) => [item.reporterId, item.snapshot]));
    const refreshed = { width: 640, height: 360, video: { state: "queued", duration: 7 } };
    for (const reporterId of ["v-friend", "v-other"])
      expect(evidence.get(reporterId)?.messages).toMatchObject([{ attachments: [refreshed] }]);
    expect(evidence.get("v-old")).toEqual(legacy);
  } finally {
    counter.close();
  }
});
