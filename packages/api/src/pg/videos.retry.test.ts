import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import type { LinkFetchTransport } from "../link-card-http.js";
import type { StreamService } from "../stream.js";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import { resolveLinkCard } from "./link-card.js";
import { purgeLinkCard } from "./moderation.js";
import { cleanStreamUploads, expireStreamUploads } from "./stream-cleanup.js";
import { failStreamVideo } from "./stream-processing.js";
import {
  publishMessageVideo,
  publishStreamVideo,
  recordStreamReady,
} from "./stream-publication.js";
import { createVideoUploads } from "./video-uploads.js";
import { submitVideo } from "./video-lifecycle.js";

/**
 * Every writer is replayed once after its transaction aborts with SQLSTATE
 * 40P01. A trigger raises that error on the first row it sees and lets the
 * retry through, so a writer that does not wrap its work in
 * `withTransactionRetry` fails this file rather than hiding a real deadlock.
 */

let pg: PgTestDatabase;
let db: PgDatabase;
const cleanups: string[] = [];

function fakeStream(): StreamService {
  return {
    creatorId: (id) => `test:${id}`,
    createUpload: (id) =>
      Promise.resolve({
        uid: id.replaceAll("-", "").padEnd(32, "0").slice(0, 32),
        uploadUrl: "https://upload.videodelivery.net/tus/x",
      }),
    status: () =>
      Promise.resolve({
        uploaded: true,
        ready: true,
        failed: false,
        duration: 6,
        width: 640,
        height: 360,
      }),
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.resolve("https://stream.example.test/token"),
    readCaptions: () => Promise.resolve("WEBVTT\n\n"),
    remove: () => Promise.resolve(),
    findUploads: () => Promise.resolve([]),
  };
}

/** Raise 40P01 once, then behave normally; returns the sequence to read attempts. */
async function failOnce(
  table: string,
  event: "before insert" | "before update" | "before delete",
  when?: string,
) {
  const name = `retry_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await pg.pool.query(`create sequence ${name}_seq`);
  const row = event === "before delete" ? "OLD" : "NEW";
  await pg.pool.query(
    `create function ${name}() returns trigger language plpgsql as $$
     begin
       if nextval('public.${name}_seq') = 1 then
         raise exception 'deadlock detected' using errcode = '40P01';
       end if;
       return ${row};
     end $$`,
  );
  await pg.pool.query(
    `create trigger ${name} ${event} on ${table} for each row
     ${when ? `when (${when})` : ""} execute function ${name}()`,
  );
  cleanups.push(`drop sequence ${name}_seq`);
  cleanups.push(`drop function ${name}()`);
  cleanups.push(`drop trigger ${name} on ${table}`);
  return async () => {
    const result = await pg.pool.query<{ last_value: number }>(
      `select last_value from ${name}_seq`,
    );
    return result.rows[0].last_value;
  };
}

async function insertUser(id: string, role = "user") {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, role)
     values ($1, $1, $1 || '@example.test', true, $1, $2)`,
    [id, role],
  );
}

async function insertVideo(input: {
  id: string;
  authorId: string;
  state: string;
  expiresAt?: Date;
  submission?: { postId: string };
}) {
  await pg.pool.query(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid,
       playback_width, playback_height, playback_duration_seconds, expires_at)
     values ($1, $2, $3, 10, 'creator', $4, $5, $6, $7, $8)`,
    [
      input.id,
      input.authorId,
      input.state,
      input.id.replaceAll("-", ""),
      input.state === "ready" ? 640 : null,
      input.state === "ready" ? 360 : null,
      input.state === "ready" ? 6 : null,
      input.expiresAt ?? new Date(Date.now() + 600_000),
    ],
  );
  if (input.submission) {
    await pg.pool.query(
      `insert into video_submission (video_id, author_id, post_id, content, is_private)
       values ($1, $2, $3, 'draft', true)`,
      [input.id, input.authorId, input.submission.postId],
    );
  }
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
afterEach(async () => {
  while (cleanups.length) await pg.pool.query(cleanups.pop()!);
  await pg.pool.query(
    'truncate table "user", video, video_cleanup, video_submission, media_intent, link_card, job_intent restart identity cascade',
  );
});

it("retries submit after a 40P01 inside the transaction", async () => {
  const author = randomUUID();
  const videoId = randomUUID();
  await insertUser(author);
  await insertVideo({ id: videoId, authorId: author, state: "uploaded" });
  const attempts = await failOnce("video_submission", "before insert");
  const result = await submitVideo(
    db,
    { dispatch: () => Promise.resolve(false) },
    {
      videoId,
      authorId: author,
      content: "retry",
      parentId: null,
      quotedPostId: null,
      isPrivate: true,
      caption: null,
      captionLanguage: null,
    },
  );
  expect(result.status).toBe("pending");
  expect(await attempts()).toBe(2);
});

it("retries begin after a 40P01 inside the transaction", async () => {
  const author = randomUUID();
  await insertUser(author);
  const attempts = await failOnce("video", "before insert");
  const uploads = createVideoUploads(db, fakeStream(), { dispatch: () => Promise.resolve(false) });
  const started = await uploads.begin(author, 10);
  expect(started.id).toBeTruthy();
  expect(await attempts()).toBe(2);
});

it("retries cancel and finish after a 40P01 on the video update", async () => {
  const author = randomUUID();
  await insertUser(author);
  const cancelId = randomUUID();
  await insertVideo({ id: cancelId, authorId: author, state: "uploading" });
  const attempts = await failOnce("video", "before update", "new.state is distinct from old.state");
  const uploads = createVideoUploads(db, fakeStream(), { dispatch: () => Promise.resolve(false) });
  await uploads.cancel(cancelId, author);
  expect(await attempts()).toBeGreaterThanOrEqual(2);

  const finishId = randomUUID();
  await insertVideo({ id: finishId, authorId: author, state: "uploading" });
  const finishAttempts = await failOnce(
    "video",
    "before update",
    "new.state is distinct from old.state",
  );
  expect((await uploads.finish(finishId, author)).state).toBe("uploaded");
  expect(await finishAttempts()).toBe(2);
});

it("retries readiness and failure after a 40P01", async () => {
  const author = randomUUID();
  await insertUser(author);
  const readyId = randomUUID();
  await insertVideo({
    id: readyId,
    authorId: author,
    state: "queued",
    submission: { postId: randomUUID() },
  });
  const readyAttempts = await failOnce(
    "video",
    "before update",
    "new.state is distinct from old.state",
  );
  expect(
    await recordStreamReady(db, readyId, readyId.replaceAll("-", ""), {
      width: 640,
      height: 360,
      duration: 6,
      captionLanguage: null,
    }),
  ).toBe(true);
  expect(await readyAttempts()).toBe(2);

  const failId = randomUUID();
  await insertVideo({
    id: failId,
    authorId: author,
    state: "processing",
    submission: { postId: randomUUID() },
  });
  const failAttempts = await failOnce(
    "video",
    "before update",
    "new.state is distinct from old.state",
  );
  expect(await failStreamVideo(db, failId)).toBe(true);
  expect(await failAttempts()).toBe(2);
});

it("retries publication after a 40P01 on the post insert", async () => {
  const author = randomUUID();
  const videoId = randomUUID();
  await insertUser(author);
  await insertVideo({
    id: videoId,
    authorId: author,
    state: "ready",
    submission: { postId: randomUUID() },
  });
  const attempts = await failOnce("post", "before insert");
  expect(await publishStreamVideo(db, videoId)).toBe(true);
  expect(await attempts()).toBe(2);
});

it("retries a message video publication after a 40P01", async () => {
  const sender = randomUUID();
  const recipient = randomUUID();
  const conversationId = randomUUID();
  const messageId = randomUUID();
  const videoId = randomUUID();
  await insertUser(sender);
  await insertUser(recipient);
  await pg.pool.query(
    `insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')`,
    [conversationId, ...[sender, recipient].sort()],
  );
  await pg.pool.query(
    `insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, '')`,
    [messageId, conversationId, sender],
  );
  await insertVideo({ id: videoId, authorId: sender, state: "ready" });
  await pg.pool.query(
    `insert into message_attachment (id, message_id, position, kind, media_path, content_type, video_id, byte_size)
     values ($1, $2, 0, 'video', $3, 'application/vnd.apple.mpegurl', $4, 10)`,
    [randomUUID(), messageId, `/media/videos/${videoId}/master.m3u8`, videoId],
  );
  const attempts = await failOnce("video", "before update", "new.state is distinct from old.state");
  expect(await publishMessageVideo(db, videoId)).toBe(true);
  expect(await attempts()).toBe(2);
});

it("retries upload expiry and media cleanup after a 40P01", async () => {
  const author = randomUUID();
  const videoId = randomUUID();
  await insertUser(author);
  await insertVideo({
    id: videoId,
    authorId: author,
    state: "uploading",
    expiresAt: new Date(0),
  });
  const expireAttempts = await failOnce(
    "video",
    "before update",
    "new.state is distinct from old.state",
  );
  expect(await expireStreamUploads(db)).toBe(1);
  expect(await expireAttempts()).toBe(2);

  const key = `posts/${author}/${randomUUID()}/${randomUUID()}.png`;
  const intent = await beginMediaUpload(db, "retry", [`/media/${key}`]);
  await pg.pool.query(
    "update media_intent set ready_at = now() - interval '1 second' where id = $1",
    [intent],
  );
  const removed: string[] = [];
  const cleanupAttempts = await failOnce("media_intent", "before update");
  expect(
    await cleanupMediaIntents(db, {
      remove(value) {
        removed.push(value);
        return Promise.resolve();
      },
    }),
  ).toEqual({ completed: 1, failed: 0 });
  expect(removed).toContain(key);
  expect(await cleanupAttempts()).toBe(2);
});

it("retries a link-card fetch and a purge after a 40P01", async () => {
  const moderator = randomUUID();
  await insertUser(moderator, "moderator");
  const transport: LinkFetchTransport = {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: () =>
      Promise.resolve(
        new Response('<meta property="og:title" content="T">', {
          headers: { "content-type": "text/html" },
        }),
      ),
  };
  const fetchAttempts = await failOnce("link_card", "before insert");
  const card = await resolveLinkCard(
    { db, storage: null, linkTransport: transport },
    "https://retry.test/x",
  );
  expect(card?.title).toBe("T");
  expect(await fetchAttempts()).toBe(2);

  const purgeAttempts = await failOnce("link_card", "before update");
  await purgeLinkCard(db, null, {
    url: "https://retry.test/x",
    actorId: moderator,
    reason: "test",
  });
  expect(await purgeAttempts()).toBe(2);
});

it("retries the Stream cleanup claim after a 40P01", async () => {
  const videoId = randomUUID();
  await pg.pool.query(
    `insert into video (id, state, byte_size, stream_creator_id, expires_at)
     values ($1, 'cancelled', 10, 'creator', now() + interval '1 day')`,
    [videoId],
  );
  await pg.pool.query(
    `insert into video_cleanup (video_id, stream_uid, created_at, next_attempt_at)
     values ($1, null, now() - interval '2 days', now() - interval '1 second')`,
    [videoId],
  );
  const attempts = await failOnce("video_cleanup", "before delete");
  expect(await cleanStreamUploads(db, fakeStream())).toMatchObject({ cleaned: 1 });
  expect(await attempts()).toBe(2);
});

it("does not retry a non-retryable failure", async () => {
  const author = randomUUID();
  await insertUser(author);
  await pg.pool.query(
    `create function reject_not_retryable() returns trigger language plpgsql as $$
     begin raise exception 'check violation' using errcode = '23514'; end $$`,
  );
  await pg.pool.query(
    `create trigger reject_not_retryable before insert on video_submission
     for each row execute function reject_not_retryable()`,
  );
  cleanups.push("drop function reject_not_retryable()");
  cleanups.push("drop trigger reject_not_retryable on video_submission");
  const videoId = randomUUID();
  await insertVideo({ id: videoId, authorId: author, state: "uploaded" });
  await expect(
    submitVideo(
      db,
      { dispatch: () => Promise.resolve(false) },
      {
        videoId,
        authorId: author,
        content: "no retry",
        parentId: null,
        quotedPostId: null,
        isPrivate: true,
        caption: null,
        captionLanguage: null,
      },
    ),
  ).rejects.toThrow();
  expect(await pg.pool.query("select count(*)::int as n from video_submission")).toMatchObject({
    rows: [{ n: 0 }],
  });
  expect(await pg.pool.query("select state from video where id = $1", [videoId])).toMatchObject({
    rows: [{ state: "uploaded" }],
  });
});
