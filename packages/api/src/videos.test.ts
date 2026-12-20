import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { VIDEO_MAX_BYTES } from "./constants.js";
import type { StreamService } from "./stream.js";
import { StreamError } from "./stream.js";
import { createVideoUploads, type VideoUploads } from "./video-uploads.js";
import { cleanStreamUploads, expireStreamUploads } from "./stream-cleanup.js";
import { advanceStreamVideo, type StreamProcessor } from "./stream-job.js";
import { expireStreamProcessing, failStreamVideo } from "./stream-processing.js";
import { publishStreamVideo, recordStreamReady } from "./stream-publication.js";
import { submitVideo } from "./video-lifecycle.js";

/**
 * The video surface on Postgres: upload ownership and limits, explicit
 * submission, processing, publication and Stream cleanup. Every case has two
 * real connections available; the claims and leases are what stop the races
 * the D1 batch used to make impossible.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

const TIMESTAMP = "date_trunc('milliseconds', clock_timestamp())";

async function insertUser(id = randomUUID()): Promise<string> {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username)
     values ($1, $1, $1 || '@example.test', true, $1)`,
    [id],
  );
  return id;
}

async function insertVideo(input: {
  authorId: string | null;
  state?: string;
  streamUid?: string | null;
  expiresAt?: Date;
  byteSize?: number;
  postId?: string | null;
}): Promise<string> {
  const id = randomUUID();
  await pg.pool.query(
    `insert into video (id, author_id, post_id, state, byte_size, stream_creator_id,
       stream_uid, upload_url, expires_at)
     values ($1, $2, $3, $4, $5, 'creator', $6, $7, $8)`,
    [
      id,
      input.authorId,
      input.postId ?? null,
      input.state ?? "uploaded",
      input.byteSize ?? 10,
      input.streamUid === undefined ? id.replaceAll("-", "") : input.streamUid,
      "https://upload.example.test",
      input.expiresAt ?? new Date(Date.now() + 86_400_000),
    ],
  );
  return id;
}

async function insertSubmission(
  videoId: string,
  authorId: string,
  overrides: {
    content?: string;
    caption?: string | null;
    postId?: string;
    parentId?: string | null;
  } = {},
) {
  const postId = overrides.postId ?? randomUUID();
  await pg.pool.query(
    `insert into video_submission (video_id, author_id, post_id, content, parent_id,
       is_private, caption, caption_language, created_at)
     values ($1, $2, $3, $4, $5, true, $6, $7, ${TIMESTAMP})`,
    [
      videoId,
      authorId,
      postId,
      overrides.content ?? "Private pending text",
      overrides.parentId ?? null,
      overrides.caption ?? null,
      overrides.caption === undefined || overrides.caption === null ? null : "en",
    ],
  );
  return postId;
}

async function insertPost(authorId: string, content = "a post"): Promise<string> {
  const id = randomUUID();
  await pg.pool.query(`insert into post (id, author_id, content) values ($1, $2, $3)`, [
    id,
    authorId,
    content,
  ]);
  return id;
}

function scalar<T>(query: string, params: unknown[] = []): Promise<T> {
  return pg.pool.query<{ value: T }>(query, params).then((result) => result.rows[0].value);
}

function provider() {
  const objects = new Map<string, { owner: string; uploaded: boolean }>();
  const stream: StreamService = {
    creatorId: (id) => `mytuums-test:${id}`,
    createUpload(id) {
      const uid = randomUUID().replaceAll("-", "");
      objects.set(uid, { owner: id, uploaded: false });
      return Promise.resolve({ uid, uploadUrl: `https://upload.videodelivery.net/tus/${uid}` });
    },
    status(id, uid) {
      const object = objects.get(uid);
      if (object && object.owner !== id) return Promise.reject(new Error("Wrong owner"));
      return Promise.resolve(
        object
          ? {
              uploaded: object.uploaded,
              ready: false,
              failed: false,
              duration: -1,
              width: 0,
              height: 0,
            }
          : null,
      );
    },
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.reject(new Error("Unexpected playback operation")),
    readCaptions: () => Promise.reject(new Error("Unexpected caption operation")),
    remove(id, uid) {
      if (objects.get(uid)?.owner !== id && objects.has(uid))
        return Promise.reject(new Error("Wrong owner"));
      objects.delete(uid);
      return Promise.resolve();
    },
    findUploads: (id) =>
      Promise.resolve([...objects].filter(([, object]) => object.owner === id).map(([uid]) => uid)),
  };
  const uploads: VideoUploads = createVideoUploads(db, stream, {
    dispatch: () => Promise.resolve(false),
  });
  return { objects, stream, uploads };
}

const ready = {
  uploaded: true,
  ready: true,
  failed: false,
  duration: 6,
  width: 640,
  height: 360,
  captionLanguage: null,
};
const processor: StreamProcessor = {
  status: () => Promise.resolve(ready),
  uploadCaptions: () => Promise.resolve(),
};

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query(
    'truncate table "user", video_cleanup, media_intent, job_intent, link_card, game restart identity cascade',
  );
});

describe("upload lifecycle", () => {
  it("keeps the resumable capability owner-only and requires explicit submission", async () => {
    const owner = await insertUser();
    const other = await insertUser();
    const { objects, uploads } = provider();
    const upload = await uploads.begin(owner, VIDEO_MAX_BYTES);
    const status = await uploads.status(upload.id, owner);
    expect(status.uploadUrl).toMatch(/^https:\/\/upload.videodelivery.net\/tus\//);
    expect(status.expiresAt.getTime() - Date.now()).toBeGreaterThan(86_390_000);
    await expect(uploads.status(upload.id, other)).rejects.toMatchObject({ reason: "not_found" });
    await expect(uploads.finish(upload.id, other)).rejects.toMatchObject({ reason: "not_found" });
    await expect(uploads.cancel(upload.id, other)).rejects.toMatchObject({ reason: "not_found" });
    await expect(uploads.finish(upload.id, owner)).rejects.toMatchObject({ reason: "not_ready" });
    for (const value of objects.values()) value.uploaded = true;
    expect(await uploads.finish(upload.id, owner)).toEqual({ id: upload.id, state: "uploaded" });
    expect((await uploads.status(upload.id, owner)).uploadUrl).toBeNull();
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
    const submission = await uploads.submit({
      videoId: upload.id,
      authorId: owner,
      content: "Confirmed",
      parentId: null,
      quotedPostId: null,
      isPrivate: false,
      caption: null,
      captionLanguage: null,
    });
    expect(submission.status).toBe("pending");
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(1);
  });

  it("rolls back cancellation if cleanup cannot be recorded and retries failed deletion", async () => {
    const owner = await insertUser();
    const { stream, uploads, objects } = provider();
    const upload = await uploads.begin(owner, 10);
    await pg.pool.query(`create function reject_stream_cleanup_test() returns trigger
      language plpgsql as $$ begin raise exception 'injected cleanup failure'; end $$`);
    await pg.pool.query(`create trigger reject_stream_cleanup_test before insert on video_cleanup
      for each row execute function reject_stream_cleanup_test()`);
    try {
      await expect(uploads.cancel(upload.id, owner)).rejects.toThrow();
    } finally {
      await pg.pool.query("drop trigger reject_stream_cleanup_test on video_cleanup");
      await pg.pool.query("drop function reject_stream_cleanup_test()");
    }
    expect((await uploads.status(upload.id, owner)).state).toBe("uploading");
    await uploads.cancel(upload.id, owner);
    await uploads.cancel(upload.id, owner);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(1);
    expect(
      await scalar("select upload_url as value from video where id = $1", [upload.id]),
    ).toBeNull();
    const failed = await cleanStreamUploads(db, {
      ...stream,
      remove: () => Promise.reject(new Error("Unavailable")),
    });
    expect(failed.deferred).toBe(1);
    expect(objects.size).toBe(1);
    await pg.pool.query("update video_cleanup set next_attempt_at = now() - interval '1 second'");
    await cleanStreamUploads(db, stream);
    expect(objects.size).toBe(0);
    // A quiet tombstone still protects against late visibility.
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(1);
  });

  it("retains a late provider UID when account deletion wins during upload creation", async () => {
    const owner = await insertUser();
    const fake = provider();
    const create = fake.stream.createUpload.bind(fake.stream);
    const uploads = createVideoUploads(
      db,
      {
        ...fake.stream,
        async createUpload(...args) {
          await pg.pool.query('delete from "user" where id = $1', [owner]);
          return create(...args);
        },
      },
      { dispatch: () => Promise.resolve(false) },
    );
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "unavailable" });
    const debt = await pg.pool.query<{ stream_uid: string }>(
      "select stream_uid from video_cleanup",
    );
    expect(debt.rows[0]?.stream_uid).toBe([...fake.objects.keys()][0]);
    await cleanStreamUploads(db, fake.stream);
    expect(fake.objects.size).toBe(0);
    await pg.pool.query(
      "update video_cleanup set created_at = now() - interval '2 days', next_attempt_at = now() - interval '1 second'",
    );
    await cleanStreamUploads(db, fake.stream);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(0);
    expect(await scalar("select count(*)::int as value from video")).toBe(0);
  });

  it("reaps a provider creation that appears after its first empty scan", async () => {
    const owner = await insertUser();
    const fake = provider();
    let delayedOwner = "";
    const uploads = createVideoUploads(
      db,
      {
        ...fake.stream,
        createUpload(id) {
          delayedOwner = id;
          return Promise.reject(new Error("Creation acknowledgement lost"));
        },
      },
      { dispatch: () => Promise.resolve(false) },
    );
    await expect(uploads.begin(owner, 10)).rejects.toThrow();
    await cleanStreamUploads(db, fake.stream);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(1);
    fake.objects.set("a".repeat(32), { owner: delayedOwner, uploaded: true });
    await pg.pool.query("update video_cleanup set next_attempt_at = now() - interval '1 second'");
    await cleanStreamUploads(db, fake.stream);
    expect(fake.objects.size).toBe(0);
  });

  it("expires abandoned uploads and cannot resurrect cancellation during completion", async () => {
    const owner = await insertUser();
    const fake = provider();
    const expired = await fake.uploads.begin(owner, 10);
    await pg.pool.query("update video set expires_at = now() - interval '1 second' where id = $1", [
      expired.id,
    ]);
    expect(await expireStreamUploads(db)).toBe(1);
    await expect(fake.uploads.status(expired.id, owner)).rejects.toMatchObject({
      reason: "unavailable",
    });
    const upload = await fake.uploads.begin(owner, 10);
    const uploads = createVideoUploads(
      db,
      {
        ...fake.stream,
        async status() {
          await fake.uploads.cancel(upload.id, owner);
          return { uploaded: true, ready: false, failed: false, duration: -1, width: 0, height: 0 };
        },
      },
      { dispatch: () => Promise.resolve(false) },
    );
    await expect(uploads.finish(upload.id, owner)).rejects.toMatchObject({ reason: "unavailable" });
    expect(await scalar("select state as value from video where id = $1", [upload.id])).toBe(
      "cancelled",
    );
  });

  it("allows three unposted uploads and frees a place when one is posted, cancelled or expires", async () => {
    const owner = await insertUser();
    const other = await insertUser();
    const { objects, uploads } = provider();
    const first = await uploads.begin(owner, 10);
    const second = await uploads.begin(owner, 10);
    const third = await uploads.begin(owner, 10);
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "limit" });
    expect(objects.size).toBe(3);
    expect(
      await scalar("select count(*)::int as value from video where author_id = $1", [owner]),
    ).toBe(3);
    await uploads.begin(other, 10);
    await uploads.cancel(first.id, owner);
    await uploads.begin(owner, 10);
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "limit" });
    for (const object of objects.values()) object.uploaded = true;
    await uploads.finish(second.id, owner);
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "limit" });
    await pg.pool.query("update video set state = 'queued' where id = $1", [second.id]);
    await uploads.begin(owner, 10);
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "limit" });
    await pg.pool.query("update video set expires_at = now() - interval '1 second' where id = $1", [
      third.id,
    ]);
    await uploads.begin(owner, 10);
  });

  it("lets only three of many simultaneous uploads through", async () => {
    const owner = await insertUser();
    const { objects, uploads } = provider();
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => uploads.begin(owner, 10)),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(3);
    for (const result of results.filter((result) => result.status === "rejected"))
      expect(result.reason).toMatchObject({ reason: "limit" });
    expect(await scalar("select count(*)::int as value from video")).toBe(3);
    expect(objects.size).toBe(3);
  });

  it("does not let failed provider requests hold a place, and keeps their cleanup", async () => {
    const owner = await insertUser();
    const fake = provider();
    let failing = true;
    const uploads = createVideoUploads(
      db,
      {
        ...fake.stream,
        createUpload: (...args) =>
          failing
            ? Promise.reject(new Error("Creation acknowledgement lost"))
            : fake.stream.createUpload(...args),
      },
      { dispatch: () => Promise.resolve(false) },
    );
    for (let attempt = 0; attempt < 4; attempt++)
      await expect(uploads.begin(owner, 10)).rejects.toThrow("lost");
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(4);
    failing = false;
    for (let attempt = 0; attempt < 3; attempt++) await uploads.begin(owner, 10);
    await expect(uploads.begin(owner, 10)).rejects.toMatchObject({ reason: "limit" });
  });
});

describe("submission and publication", () => {
  it("commits one private submission and recoverable dispatch across concurrent retries", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, byteSize: 10 });
    const args = {
      videoId,
      authorId: owner,
      content: "Private pending text",
      parentId: null,
      quotedPostId: null,
      isPrivate: true,
      caption: "Private caption",
      captionLanguage: "en",
    };
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        submitVideo(db, { dispatch: () => Promise.reject(new Error("Unavailable")) }, args),
      ),
    );
    expect(new Set(results.map((result) => result.id)).size).toBe(1);
    expect(results.every((result) => result.status === "pending")).toBe(true);
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(1);
    const jobs = await pg.pool.query<{ id: string; kind: string; dispatched_at: Date | null }>(
      "select id, kind, dispatched_at from job_intent",
    );
    expect(jobs.rows).toMatchObject([{ id: `video-${videoId}`, kind: "video" }]);
    expect(jobs.rows[0]?.dispatched_at).toBeNull();
    expect(JSON.stringify(jobs.rows)).not.toContain("Private pending text");
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "queued",
    );
  });

  it("rolls back pending text and state when the dispatch obligation cannot be recorded", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, byteSize: 10 });
    await pg.pool.query(`create function reject_job_intent_test() returns trigger
      language plpgsql as $$ begin raise exception 'injected dispatch record failure'; end $$`);
    await pg.pool.query(`create trigger reject_job_intent_test before insert on job_intent
      for each row execute function reject_job_intent_test()`);
    try {
      await expect(
        submitVideo(
          db,
          { dispatch: () => Promise.resolve(false) },
          {
            videoId,
            authorId: owner,
            content: "Private pending text",
            parentId: null,
            quotedPostId: null,
            isPrivate: true,
            caption: null,
            captionLanguage: null,
          },
        ),
      ).rejects.toThrow();
    } finally {
      await pg.pool.query("drop trigger reject_job_intent_test on job_intent");
      await pg.pool.query("drop function reject_job_intent_test()");
    }
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "uploaded",
    );
    expect(await scalar("select count(*)::int as value from job_intent")).toBe(0);
  });

  it("publishes one post, attachment and reply notice across duplicate delivery", async () => {
    const author = await insertUser();
    const target = await insertUser();
    const parent = await insertPost(target);
    const videoId = await insertVideo({ authorId: author, state: "queued" });
    const postId = await insertSubmission(videoId, author, {
      content: "Confirmed private draft",
      parentId: parent,
    });
    expect(
      await recordStreamReady(db, videoId, "a".repeat(32), {
        ...ready,
        captionLanguage: null,
      }),
    ).toBe(false);
    expect(
      await recordStreamReady(db, videoId, videoId.replaceAll("-", ""), {
        ...ready,
        captionLanguage: null,
      }),
    ).toBe(true);
    const results = await Promise.all(Array.from({ length: 5 }, () => publish(videoId)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await pg.pool.query("select * from post where id = $1", [postId])).toMatchObject({
      rows: [{ author_id: author, content: "Confirmed private draft", parent_id: parent }],
    });
    expect(await pg.pool.query("select * from post_attachment")).toMatchObject({
      rows: [{ post_id: postId, video_id: videoId, width: 640, height: 360, byte_size: 10 }],
    });
    expect(await pg.pool.query("select * from notification")).toMatchObject({
      rows: [{ type: "reply", recipient_id: target, actor_id: author, post_id: postId }],
    });
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "published",
    );
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(0);
  });

  it.each([
    "author-ban",
    "target-ban",
    "target-private",
    "post-private",
    "block-author",
    "block-target",
    "missing-target",
  ] as const)(
    "rechecks %s at publication and fails privately with recoverable cleanup",
    async (change) => {
      const author = await insertUser();
      const target = await insertUser();
      const parent = await insertPost(target);
      const videoId = await insertVideo({ authorId: author, state: "queued" });
      const postId = await insertSubmission(videoId, author, { parentId: parent });
      await recordStreamReady(db, videoId, videoId.replaceAll("-", ""), {
        ...ready,
        captionLanguage: null,
      });
      if (change === "author-ban" || change === "target-ban")
        await pg.pool.query('update "user" set banned = true where id = $1', [
          change === "author-ban" ? author : target,
        ]);
      if (change === "target-private")
        await pg.pool.query('update "user" set is_private = true where id = $1', [target]);
      if (change === "post-private")
        await pg.pool.query("update post set is_private = true where id = $1", [parent]);
      if (change === "block-author")
        await pg.pool.query("insert into user_block (blocker_id, blocked_id) values ($1, $2)", [
          author,
          target,
        ]);
      if (change === "block-target")
        await pg.pool.query("insert into user_block (blocker_id, blocked_id) values ($1, $2)", [
          target,
          author,
        ]);
      if (change === "missing-target")
        await pg.pool.query('delete from "user" where id = $1', [target]);
      expect(await publish(videoId)).toBe(false);
      expect(await scalar("select count(*)::int as value from post where id = $1", [postId])).toBe(
        0,
      );
      expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
        "failed",
      );
      expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
      expect(await pg.pool.query("select * from notification")).toMatchObject({
        rows: [{ type: "video_failed", recipient_id: author }],
      });
      expect(await pg.pool.query("select * from video_cleanup")).toMatchObject({
        rows: [{ video_id: videoId }],
      });
    },
  );

  it("keeps tombstone replies valid and suppresses self-notifications", async () => {
    const author = await insertUser();
    const parent = await insertPost(author);
    const videoId = await insertVideo({ authorId: author, state: "queued" });
    await insertSubmission(videoId, author, { parentId: parent });
    await recordStreamReady(db, videoId, videoId.replaceAll("-", ""), {
      ...ready,
      captionLanguage: null,
    });
    await pg.pool.query(`update post set removed_at = ${TIMESTAMP} where id = $1`, [parent]);
    expect(await publish(videoId)).toBe(true);
    expect(await scalar("select count(*)::int as value from notification")).toBe(0);
  });

  it("refuses expired, cancelled and account-deleted work without resurrecting text", async () => {
    const owner = await insertUser();
    const expired = await insertVideo({ authorId: owner, state: "queued" });
    await insertSubmission(expired, owner);
    await recordStreamReady(db, expired, expired.replaceAll("-", ""), {
      ...ready,
      captionLanguage: null,
    });
    await pg.pool.query("update video set expires_at = now() - interval '1 second' where id = $1", [
      expired,
    ]);
    expect(await publish(expired)).toBe(false);
    expect(await scalar("select count(*)::int as value from notification")).toBe(1);

    const cancelled = await insertVideo({ authorId: owner, state: "queued" });
    await insertSubmission(cancelled, owner);
    await recordStreamReady(db, cancelled, cancelled.replaceAll("-", ""), {
      ...ready,
      captionLanguage: null,
    });
    await pg.pool.query("update video set state = 'cancelled' where id = $1", [cancelled]);
    await pg.pool.query("delete from video_submission where video_id = $1", [cancelled]);
    expect(await publish(cancelled)).toBe(false);

    const orphan = await insertVideo({ authorId: owner, state: "queued" });
    await insertSubmission(orphan, owner);
    await pg.pool.query('delete from "user" where id = $1', [owner]);
    expect(
      await recordStreamReady(db, orphan, orphan.replaceAll("-", ""), {
        ...ready,
        captionLanguage: null,
      }),
    ).toBe(false);
    expect(await publish(orphan)).toBe(false);
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(3);
  });

  it("rejects malformed Stream metadata before any write", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "queued" });
    await insertSubmission(videoId, owner);
    await expect(
      recordStreamReady(db, videoId, videoId.replaceAll("-", ""), { ...ready, width: 1.5 }),
    ).rejects.toThrow();
    await expect(
      recordStreamReady(db, videoId, videoId.replaceAll("-", ""), { ...ready, duration: 301 }),
    ).rejects.toThrow();
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "queued",
    );
  });
});

describe("processing and cleanup", () => {
  it("commits one failure notice and private-text erasure across concurrent retries", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "processing" });
    await insertSubmission(videoId, owner, { caption: "Private captions" });
    const results = await Promise.all(
      Array.from({ length: 4 }, () => failStreamVideo(db, videoId)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "failed",
    );
    expect(await pg.pool.query("select * from notification")).toMatchObject({
      rows: [{ type: "video_failed", recipient_id: owner, video_id: videoId }],
    });
    expect(await pg.pool.query("select * from video_cleanup")).toMatchObject({
      rows: [{ video_id: videoId }],
    });
  });

  it("preserves pending text when the failure notice cannot be recorded", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "processing" });
    await insertSubmission(videoId, owner, { caption: "Private captions" });
    await pg.pool.query(`create function reject_notice_test() returns trigger
      language plpgsql as $$ begin raise exception 'injected failure'; end $$`);
    await pg.pool.query(`create trigger reject_notice_test before insert on notification
      for each row execute function reject_notice_test()`);
    try {
      await expect(failStreamVideo(db, videoId)).rejects.toThrow();
    } finally {
      await pg.pool.query("drop trigger reject_notice_test on notification");
      await pg.pool.query("drop function reject_notice_test()");
    }
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "processing",
    );
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(1);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(0);
  });

  it("uses the stored deadline and cannot fail cancellation or notify a deleted account", async () => {
    const owner = await insertUser();
    const active = await insertVideo({ authorId: owner, state: "processing" });
    const expired = await insertVideo({
      authorId: owner,
      state: "processing",
      expiresAt: new Date(0),
    });
    const cancelled = await insertVideo({
      authorId: owner,
      state: "processing",
      expiresAt: new Date(0),
    });
    await insertSubmission(cancelled, owner);
    await pg.pool.query("update video set state = 'cancelled' where id = $1", [cancelled]);
    await pg.pool.query("delete from video_submission where video_id = $1", [cancelled]);
    expect(await failStreamVideo(db, active, true)).toBe(false);
    expect(await expireStreamProcessing(db)).toEqual({ scanned: 1, failed: 1 });
    expect(await failStreamVideo(db, cancelled)).toBe(false);
    await pg.pool.query('delete from "user" where id = $1', [owner]);
    expect(await failStreamVideo(db, active)).toBe(true);
    expect(await scalar("select count(*)::int as value from notification")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(3);
    expect(await scalar("select count(*)::int as value from video where id = $1", [expired])).toBe(
      1,
    );
  });

  it("bounds each recovery pass and keeps overdue work due for the next pass", async () => {
    const owner = await insertUser();
    const ids: string[] = [];
    for (let index = 0; index < 51; index += 1) {
      ids.push(await insertVideo({ authorId: owner, state: "queued", expiresAt: new Date(0) }));
    }
    expect(await expireStreamProcessing(db)).toEqual({ scanned: 50, failed: 50 });
    expect(await expireStreamProcessing(db)).toEqual({ scanned: 1, failed: 1 });
    expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(51);
  });

  it("keeps processing private until ready and publishes exactly once on retry", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "queued" });
    const postId = await insertSubmission(videoId, owner, {
      caption: "WEBVTT\n\n00:00.000 --> 00:01.000\nPrivate captions",
    });
    expect(
      await advanceStreamVideo(
        db,
        { ...processor, status: () => Promise.resolve({ ...ready, ready: false }) },
        videoId,
      ),
    ).toBe("waiting");
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await pg.pool.query("select * from post where id = $1", [postId])).toMatchObject({
      rows: [{ content: "Private pending text", is_private: true }],
    });
    expect(
      await pg.pool.query("select state, playback_caption_language from video where id = $1", [
        videoId,
      ]),
    ).toMatchObject({ rows: [{ state: "published", playback_caption_language: "en" }] });
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(0);
  });

  it("retries an ambiguous caption upload without publishing an incomplete video", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "queued" });
    const text = "WEBVTT\n\n00:00.000 --> 00:01.000\nPrivate captions";
    await insertSubmission(videoId, owner, { caption: text });
    let saved = "";
    await expect(
      advanceStreamVideo(
        db,
        {
          ...processor,
          uploadCaptions: (_id, _uid, _language, caption) => {
            saved = caption;
            return Promise.reject(
              new Error("The video provider could not complete this operation."),
            );
          },
        },
        videoId,
      ),
    ).rejects.toThrow();
    expect(saved).toBe(text);
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(1);
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await scalar("select count(*)::int as value from post")).toBe(1);
  });

  it.each(["cancel", "delete-account", "expire"] as const)(
    "rechecks %s after provider I/O before sending captions",
    async (change) => {
      const owner = await insertUser();
      const videoId = await insertVideo({ authorId: owner, state: "queued" });
      await insertSubmission(videoId, owner, { caption: "WEBVTT\n\nPrivate captions" });
      let sent = false;
      const result = await advanceStreamVideo(
        db,
        {
          ...processor,
          status: async () => {
            if (change === "delete-account")
              await pg.pool.query('delete from "user" where id = $1', [owner]);
            else
              await pg.pool.query(
                `update video set ${change === "cancel" ? "state = 'cancelled'" : "expires_at = now() - interval '1 second'"} where id = $1`,
                [videoId],
              );
            return ready;
          },
          uploadCaptions: () => {
            sent = true;
            return Promise.resolve();
          },
        },
        videoId,
      );
      expect(result).toBe("done");
      expect(sent).toBe(false);
      expect(await scalar("select count(*)::int as value from post")).toBe(0);
      expect(await scalar("select count(*)::int as value from video_cleanup")).toBe(1);
    },
  );

  it("fails untrusted provider answers instead of retrying them", async () => {
    const owner = await insertUser();
    for (const reason of ["ownership", "not_private", "invalid_response"] as const) {
      const videoId = await insertVideo({ authorId: owner, state: "queued" });
      await insertSubmission(videoId, owner);
      expect(
        await advanceStreamVideo(
          db,
          { ...processor, status: () => Promise.reject(new StreamError(reason)) },
          videoId,
        ),
      ).toBe("done");
      expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
        "failed",
      );
      expect(
        await scalar("select count(*)::int as value from video_submission where video_id = $1", [
          videoId,
        ]),
      ).toBe(0);
    }
  });

  it("retains work after a transient failure but enforces the deadline before the next request", async () => {
    const owner = await insertUser();
    const videoId = await insertVideo({ authorId: owner, state: "queued" });
    await insertSubmission(videoId, owner);
    await expect(
      advanceStreamVideo(
        db,
        { ...processor, status: () => Promise.reject(new StreamError("unavailable")) },
        videoId,
      ),
    ).rejects.toThrow();
    expect(await scalar("select count(*)::int as value from video_submission")).toBe(1);
    await pg.pool.query("update video set expires_at = now() - interval '1 second' where id = $1", [
      videoId,
    ]);
    let reached = false;
    expect(
      await advanceStreamVideo(
        db,
        {
          status: () => {
            reached = true;
            return Promise.reject(new Error("must not run"));
          },
          uploadCaptions: () => Promise.reject(new Error("must not run")),
        },
        videoId,
      ),
    ).toBe("done");
    expect(reached).toBe(false);
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "failed",
    );
  });

  it("publishes a message video in place and never notifies", async () => {
    const sender = await insertUser();
    const recipient = await insertUser();
    const [userA, userB] = sender < recipient ? [sender, recipient] : [recipient, sender];
    const conversationId = randomUUID();
    const messageId = randomUUID();
    const videoId = randomUUID();
    await pg.pool.query(
      `insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')`,
      [conversationId, userA, userB],
    );
    await pg.pool.query(
      `insert into conversation_participant (conversation_id, user_id, status, membership)
       values ($1, $2, 'active', 'joined'), ($1, $3, 'active', 'joined')`,
      [conversationId, sender, recipient],
    );
    await pg.pool.query(
      `insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, '')`,
      [messageId, conversationId, sender],
    );
    await pg.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, 'creator', $3, now() + interval '30 minutes')`,
      [videoId, sender, videoId.replaceAll("-", "")],
    );
    await pg.pool.query(
      `insert into message_attachment (id, message_id, position, kind, media_path, content_type, video_id, byte_size)
       values ($1, $2, 0, 'video', $3, 'application/vnd.apple.mpegurl', $4, 10)`,
      [randomUUID(), messageId, `/media/videos/${videoId}/master.m3u8`, videoId],
    );
    expect(
      await advanceStreamVideo(
        db,
        { ...processor, status: () => Promise.resolve({ ...ready, ready: false }) },
        videoId,
      ),
    ).toBe("waiting");
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await scalar("select count(*)::int as value from post")).toBe(0);
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "published",
    );
    expect(await scalar("select count(*)::int as value from notification")).toBe(0);
  });

  it("fails a message video without a notice, and a missing attachment commits deleted", async () => {
    const sender = await insertUser();
    const recipient = await insertUser();
    const conversationId = randomUUID();
    await pg.pool.query(
      `insert into conversation (id, user_a_id, user_b_id, kind) values ($1, $2, $3, 'direct')`,
      [conversationId, ...[sender, recipient].sort()],
    );
    const messageId = randomUUID();
    await pg.pool.query(
      `insert into message (id, conversation_id, sender_id, body) values ($1, $2, $3, '')`,
      [messageId, conversationId, sender],
    );
    const videoId = randomUUID();
    await pg.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, 'queued', 10, 'creator', $3, now() + interval '30 minutes')`,
      [videoId, sender, videoId.replaceAll("-", "")],
    );
    const attachmentId = randomUUID();
    await pg.pool.query(
      `insert into message_attachment (id, message_id, position, kind, media_path, content_type, video_id, byte_size)
       values ($1, $2, 0, 'video', $3, 'application/vnd.apple.mpegurl', $4, 10)`,
      [attachmentId, messageId, `/media/videos/${videoId}/master.m3u8`, videoId],
    );
    expect(await advanceStreamVideo(db, processor, videoId)).toBe("done");
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "published",
    );
    await pg.pool.query("delete from message_attachment where id = $1", [attachmentId]);
    expect(await scalar("select state as value from video where id = $1", [videoId])).toBe(
      "deleted",
    );
  });
});

function publish(videoId: string) {
  return publishStreamVideo(db, videoId);
}
