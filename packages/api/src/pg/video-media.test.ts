import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import type { StreamService } from "../stream.js";
import type { VideoMediaTiming } from "../video-media.js";
import { resolveVideoMedia } from "./video-media.js";

/** `resolveVideoMedia` on Postgres: every token, poster, preview and caption passes the post or message authorizer, and a provider round-trip cannot outlive a visibility change. */

let pg: PgTestDatabase;
let db: PgDatabase;

function stream(
  overrides: Partial<StreamService> = {},
): Pick<StreamService, "signedVideoUrl" | "readCaptions"> {
  return {
    signedVideoUrl: () => Promise.resolve("https://stream.example.test/token"),
    readCaptions: () => Promise.resolve("WEBVTT\n\n00:00.000 --> 00:01.000\nhello"),
    ...overrides,
  };
}

async function insertUser(id = randomUUID()): Promise<string> {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username)
     values ($1, $1, $1 || '@example.test', true, $1)`,
    [id],
  );
  return id;
}

async function insertPublishedVideo(options: {
  authorId: string;
  postId?: string | null;
  messageId?: string | null;
  published?: boolean;
}): Promise<string> {
  const id = randomUUID();
  await pg.pool.query(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid,
       playback_width, playback_height, playback_duration_seconds, playback_caption_language,
       expires_at)
     values ($1, $2, $3, 10, 'creator', $4, 640, 360, 6, 'en', now() + interval '30 minutes')`,
    [
      id,
      options.authorId,
      options.published === false ? "ready" : "published",
      id.replaceAll("-", ""),
    ],
  );
  if (options.postId) {
    await pg.pool.query(
      `insert into post_attachment (id, post_id, position, media_path, content_type, video_id, byte_size, width, height)
       values ($1, $2, 0, $3, 'application/vnd.apple.mpegurl', $4, 10, 640, 360)`,
      [randomUUID(), options.postId, `/media/videos/${id}/master.m3u8`, id],
    );
  }
  if (options.messageId) {
    await pg.pool.query(
      `insert into message_attachment (id, message_id, position, kind, media_path, content_type, video_id, byte_size)
       values ($1, $2, 0, 'video', $3, 'application/vnd.apple.mpegurl', $4, 10)`,
      [randomUUID(), options.messageId, `/media/videos/${id}/master.m3u8`, id],
    );
  }
  return id;
}

async function insertPost(authorId: string): Promise<string> {
  const id = randomUUID();
  await pg.pool.query(`insert into post (id, author_id, content) values ($1, $2, 'post')`, [
    id,
    authorId,
  ]);
  return id;
}

async function insertMessage(senderId: string, recipientId: string): Promise<string> {
  const [a, b] = senderId < recipientId ? [senderId, recipientId] : [recipientId, senderId];
  const conversationId = randomUUID();
  const messageId = randomUUID();
  await pg.pool.query(
    `insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')`,
    [conversationId, a, b],
  );
  await pg.pool.query(
    `insert into conversation_participant (conversation_id, user_id, status, membership)
     values ($1, $2, 'active', 'joined'), ($1, $3, 'active', 'joined')`,
    [conversationId, senderId, recipientId],
  );
  await pg.pool.query(
    `insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, '')`,
    [messageId, conversationId, senderId],
  );
  return messageId;
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query('truncate table "user", user_block restart identity cascade');
});

it("gates every post resource on current visibility and never serves an unpublished video", async () => {
  const author = await insertUser();
  const viewer = await insertUser();
  const postId = await insertPost(author);
  const videoId = await insertPublishedVideo({ authorId: author, postId });
  expect(await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, viewer)).toEqual({
    url: "https://stream.example.test/token",
  });
  expect(await resolveVideoMedia(db, stream(), `videos/${videoId}/cover.jpg`, viewer)).toBeTruthy();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/preview-0.jpg`, viewer),
  ).toBeTruthy();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/preview-1.jpg`, viewer),
  ).toBeNull();
  const captions = await resolveVideoMedia(db, stream(), `videos/${videoId}/captions.vtt`, viewer);
  expect(captions).toMatchObject({ contentType: "text/vtt" });

  await pg.pool.query("update post set removed_at = now() where author_id = $1", [author]);
  expect(await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, viewer)).toBeNull();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, author),
  ).toBeTruthy();

  const unpublished = await insertPublishedVideo({
    authorId: author,
    postId: await insertPost(author),
    published: false,
  });
  expect(
    await resolveVideoMedia(db, stream(), `videos/${unpublished}/master.m3u8`, author),
  ).toBeNull();
});

it("rechecks after the provider round-trip, so a block commits before the token is returned", async () => {
  const author = await insertUser();
  const viewer = await insertUser();
  const videoId = await insertPublishedVideo({
    authorId: author,
    postId: await insertPost(author),
  });
  let blocked = false;
  const observed: VideoMediaTiming[] = [];
  const result = await resolveVideoMedia(
    db,
    stream({
      async signedVideoUrl() {
        if (!blocked) {
          await pg.pool.query("insert into user_block (blocker_id, blocked_id) values ($1, $2)", [
            author,
            viewer,
          ]);
          blocked = true;
        }
        return "https://stream.example.test/token";
      },
    }),
    `videos/${videoId}/master.m3u8`,
    viewer,
    (timing) => observed.push(timing),
  );
  expect(result).toBeNull();
  expect(observed.at(-1)?.reauthorizeMs).toBeGreaterThanOrEqual(0);
});

it("gates a message video on the conversation's participants, never publicly", async () => {
  const sender = await insertUser();
  const recipient = await insertUser();
  const stranger = await insertUser();
  const messageId = await insertMessage(sender, recipient);
  const videoId = await insertPublishedVideo({ authorId: sender, messageId });
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, recipient),
  ).toBeTruthy();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, stranger),
  ).toBeNull();
  expect(await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, null)).toBeNull();

  await pg.pool.query("update message set deleted_at = now() where id = $1", [messageId]);
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/master.m3u8`, recipient),
  ).toBeNull();
});

it("builds a bounded preview index and refuses odd or past-duration preview times", async () => {
  const author = await insertUser();
  const videoId = await insertPublishedVideo({
    authorId: author,
    postId: await insertPost(author),
  });
  const previews = await resolveVideoMedia(db, stream(), `videos/${videoId}/previews.vtt`, author);
  expect(previews).toMatchObject({ contentType: "text/vtt" });
  if (previews && "body" in previews) {
    expect(previews.body).toContain("/media/videos/");
    expect(previews.body.split("-->").length).toBe(4);
  }
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/preview-6.jpg`, author),
  ).toBeNull();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${videoId}/preview-03.jpg`, author),
  ).toBeNull();
  expect(
    await resolveVideoMedia(db, stream(), `videos/${randomUUID()}/master.m3u8`, author),
  ).toBeNull();
});
