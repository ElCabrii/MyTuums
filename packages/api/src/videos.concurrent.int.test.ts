import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { beginMediaUpload, cleanupMediaIntents } from "./media-intents.js";
import { publishPost } from "./post-publication.js";
import { publishStreamVideo, recordStreamReady } from "./stream-publication.js";
import { expireStreamProcessing, failStreamVideo } from "./stream-processing.js";
import { createVideoUploads } from "./video-uploads.js";
import { submitVideo } from "./video-lifecycle.js";
import { createJobDispatcher } from "./jobs.js";
import { resolveLinkCard } from "./link-card.js";
import { purgeLinkCard } from "./moderation.js";
import type { LinkFetchTransport } from "./link-card-http.js";
import { withTransactionRetry } from "./transactions.js";
import type { StreamService } from "./stream.js";
import { waitForBlocked } from "./testing/locks.js";

/**
 * Writes at the same time, 100 rounds each, on two real connections. Each
 * round sets up a fresh row, starts both writers together, then checks that
 * the forbidden outcome never happened. A test that merely accepts "one row"
 * would miss a lost update, so every assertion names the state that must not
 * coexist.
 */

const ROUNDS = 100;
let pg: PgTestDatabase;

const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function fakeStream(): StreamService {
  return {
    creatorId: (id) => `test:${id}`,
    createUpload: (id) =>
      Promise.resolve({
        uid: id.replaceAll("-", "").padEnd(32, "0").slice(0, 32),
        uploadUrl: `https://upload.videodelivery.net/tus/${id}`,
      }),
    status: () => Promise.resolve(null),
    uploadCaptions: () => Promise.resolve(),
    signedVideoUrl: () => Promise.resolve("https://stream.example.test/token"),
    readCaptions: () => Promise.resolve("WEBVTT\n\n"),
    remove: () => Promise.resolve(),
    findUploads: () => Promise.resolve([]),
  };
}

type Conn = { db: PgDatabase; release: () => void };

async function connect(): Promise<Conn> {
  const client = await pg.connect();
  return { db: drizzle(client, { schema: pgSchema }), release: () => client.release(true) };
}

async function insertUser(id: string, options: { banned?: boolean; role?: string } = {}) {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, banned, role)
     values ($1, $1, $1 || '@example.test', true, $1, $2, $3)`,
    [id, options.banned ?? false, options.role ?? "user"],
  );
}

async function insertPost(id: string, authorId: string, content = "post") {
  await pg.pool.query(`insert into post (id, author_id, content) values ($1, $2, $3)`, [
    id,
    authorId,
    content,
  ]);
}

async function seedVideo(input: {
  id: string;
  authorId: string;
  state: "ready" | "queued" | "processing" | "uploading" | "uploaded";
  submission?: { postId: string; content?: string; parentId?: string | null };
  expiresAt?: Date;
}) {
  const uid = input.id.replaceAll("-", "");
  if (input.state === "ready") {
    await pg.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid,
         playback_width, playback_height, playback_duration_seconds, expires_at)
       values ($1, $2, 'ready', 10, 'creator', $3, 640, 360, 6, $4)`,
      [input.id, input.authorId, uid, input.expiresAt ?? new Date(Date.now() + 600_000)],
    );
  } else {
    await pg.pool.query(
      `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, expires_at)
       values ($1, $2, $3, 10, 'creator', $4, $5)`,
      [
        input.id,
        input.authorId,
        input.state,
        uid,
        input.expiresAt ?? new Date(Date.now() + 600_000),
      ],
    );
  }
  if (input.submission) {
    await pg.pool.query(
      `insert into video_submission (video_id, author_id, post_id, content, parent_id, is_private)
       values ($1, $2, $3, $4, $5, true)`,
      [
        input.id,
        input.authorId,
        input.submission.postId,
        input.submission.content ?? "draft",
        input.submission.parentId ?? null,
      ],
    );
  }
  return uid;
}

async function race<T, U>(first: () => Promise<T>, second: () => Promise<U>) {
  return Promise.allSettled([first(), second()]);
}

function count(query: string, params: unknown[] = []): Promise<number> {
  return pg.pool.query<{ n: number }>(query, params).then((result) => result.rows[0].n);
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
});
afterAll(async () => {
  await pg.drop();
});

it("two publishes create exactly one post and one attachment", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      await seedVideo({
        id: videoId,
        authorId: author,
        state: "ready",
        submission: { postId },
      });
      const results = await race(
        () => publishStreamVideo(one.db, videoId),
        () => publishStreamVideo(two.db, videoId),
      );
      const successes = results.filter(
        (result) => result.status === "fulfilled" && result.value === true,
      );
      expect(successes.length, `round ${round}`).toBe(1);
      expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(1);
      expect(
        await count("select count(*)::int as n from post_attachment where video_id = $1", [
          videoId,
        ]),
      ).toBe(1);
      expect(
        await count("select count(*)::int as n from video_submission where video_id = $1", [
          videoId,
        ]),
      ).toBe(0);
      expect(
        await count("select count(*)::int as n from video_cleanup where video_id = $1", [videoId]),
      ).toBe(0);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("publish vs cancel never leaves a published post for a cancelled video", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  const uploads = createVideoUploads(one.db, fakeStream(), {
    dispatch: () => Promise.resolve(false),
  });
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      await seedVideo({ id: videoId, authorId: author, state: "ready", submission: { postId } });
      const results = await race(
        () => publishStreamVideo(one.db, videoId),
        () => uploads.cancel(videoId, author),
      );
      const published = results[0]?.status === "fulfilled" && results[0].value === true;
      const row = await pg.pool.query<{ state: string }>("select state from video where id = $1", [
        videoId,
      ]);
      const posts = await count("select count(*)::int as n from post where id = $1", [postId]);
      expect(posts <= 1).toBe(true);
      expect(published).toBe(posts === 1);
      expect(row.rows[0].state).toBe(published ? "published" : "cancelled");
      expect(
        await count("select count(*)::int as n from video_cleanup where video_id = $1", [videoId]),
      ).toBe(published ? 0 : 1);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("publish vs expire never publishes an expired video", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      await seedVideo({
        id: videoId,
        authorId: author,
        state: "ready",
        submission: { postId },
        expiresAt: new Date(Date.now() + 5),
      });
      const results = await race(
        () => publishStreamVideo(one.db, videoId),
        () => expireStreamProcessing(two.db),
      );
      const row = await pg.pool.query<{ state: string }>("select state from video where id = $1", [
        videoId,
      ]);
      const posts = await count("select count(*)::int as n from post where id = $1", [postId]);
      expect(posts).toBeLessThanOrEqual(1);
      if (row.rows[0].state === "failed") expect(posts).toBe(0);
      if (posts === 1) expect(row.rows[0].state).toBe("published");
      expect(results.length).toBe(2);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("publish vs deleting the reply target leaves no orphan reply", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const target = randomUUID();
      const parentId = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      await insertUser(target);
      await insertPost(parentId, target);
      await seedVideo({
        id: videoId,
        authorId: author,
        state: "ready",
        submission: { postId, parentId },
      });
      const results = await race(
        () => publishStreamVideo(one.db, videoId),
        () =>
          withTransactionRetry(() =>
            two.db.transaction(async (tx) => {
              await tx.execute(sql`delete from post where id = ${parentId}`);
            }),
          ),
      );
      // A target deleted under the publisher is a clean refusal, never a raw
      // foreign-key error escaping the transaction.
      expect(results[0].status, `round ${round}`).toBe("fulfilled");
      expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(0);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("publish vs ban: a ban committed while the publisher waits refuses the post", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < 20; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      await seedVideo({ id: videoId, authorId: author, state: "ready", submission: { postId } });
      const client = await pg.connect();
      try {
        await client.query("begin");
        await client.query('update "user" set banned = true where id = $1', [author]);
        const publishing = publishStreamVideo(one.db, videoId);
        await waitForBlocked(pg.pool);
        await client.query("commit");
        expect(await publishing).toBe(false);
      } finally {
        client.release(true);
      }
      expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(0);
      expect(
        await pg.pool
          .query<{ state: string }>("select state from video where id = $1", [videoId])
          .then((result) => result.rows[0].state),
      ).toBe("failed");
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("two webhooks record readiness once", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      await insertUser(author);
      const uid = await seedVideo({
        id: videoId,
        authorId: author,
        state: "queued",
        submission: { postId: randomUUID() },
      });
      const results = await race(
        () =>
          recordStreamReady(one.db, videoId, uid, {
            width: 640,
            height: 360,
            duration: 6,
            captionLanguage: null,
          }),
        () =>
          recordStreamReady(two.db, videoId, uid, {
            width: 640,
            height: 360,
            duration: 6,
            captionLanguage: null,
          }),
      );
      expect(
        results.filter((result) => result.status === "fulfilled" && result.value === true).length,
        `round ${round}`,
      ).toBe(1);
      expect(
        await pg.pool
          .query<{ state: string }>("select state from video where id = $1", [videoId])
          .then((result) => result.rows[0].state),
      ).toBe("ready");
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("webhook vs cancel never records readiness for a cancelled video", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  const uploads = createVideoUploads(one.db, fakeStream(), {
    dispatch: () => Promise.resolve(false),
  });
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      await insertUser(author);
      const uid = await seedVideo({
        id: videoId,
        authorId: author,
        state: "queued",
        submission: { postId: randomUUID() },
      });
      const results = await race(
        () =>
          recordStreamReady(one.db, videoId, uid, {
            width: 640,
            height: 360,
            duration: 6,
            captionLanguage: null,
          }),
        () => uploads.cancel(videoId, author),
      );
      const ready = results[0]?.status === "fulfilled" && results[0].value === true;
      const state = await pg.pool
        .query<{ state: string }>("select state from video where id = $1", [videoId])
        .then((result) => result.rows[0].state);
      expect(["ready", "cancelled"]).toContain(state);
      if (state === "ready") expect(ready).toBe(true);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("two job workers leave one intent and a stable dispatched state", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const jobId = `video-${randomUUID()}`;
      const videoId = randomUUID();
      await pg.pool.query(
        `insert into job_intent (id, kind, entity_id, next_attempt_at) values ($1, 'video', $2, now() - interval '1 second')`,
        [jobId, videoId],
      );
      const instances = new Set<string>();
      const binding = {
        create(options: { id?: string }) {
          if (options?.id) instances.add(options.id);
          return Promise.reject(new Error("durable instance exists"));
        },
        get(id: string) {
          return Promise.resolve({
            status: () =>
              Promise.resolve({
                status: instances.has(id) ? ("running" as const) : ("unknown" as const),
              }),
          });
        },
      };
      const results = await race(
        () => createJobDispatcher(one.db, { video: binding }).recover(),
        () => createJobDispatcher(two.db, { video: binding }).recover(),
      );
      for (const result of results)
        if (result.status === "rejected") expect(result.reason).not.toBeDefined();
      expect(instances.size).toBe(1);
      expect(await count("select count(*)::int as n from job_intent where id = $1", [jobId])).toBe(
        1,
      );
      expect(
        await pg.pool
          .query<{ dispatched_at: Date | null }>(
            "select dispatched_at from job_intent where id = $1",
            [jobId],
          )
          .then((result) => result.rows[0].dispatched_at),
      ).not.toBeNull();
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("two cleaners remove a media file once, and a late cleaner skips the claim", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const key = `posts/late/${randomUUID()}/${randomUUID()}.png`;
      const intent = await beginMediaUpload(one.db, "late", [`/media/${key}`]);
      await pg.pool.query(
        "update media_intent set ready_at = now() - interval '1 second' where id = $1",
        [intent],
      );
      const removed: string[] = [];
      const storage = {
        remove(value: string) {
          removed.push(value);
          return Promise.resolve();
        },
      };
      await race(
        () => cleanupMediaIntents(one.db, storage),
        () => cleanupMediaIntents(two.db, storage),
      );
      expect(removed.filter((value) => value === key)).toHaveLength(1);
      expect(
        await count("select count(*)::int as n from media_intent where id = $1", [intent]),
      ).toBe(0);
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("upload cleanup vs publish never deletes a published file", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const postId = randomUUID();
      const key = `posts/${author}/${postId}/${randomUUID()}.png`;
      await insertUser(author);
      const intent = await beginMediaUpload(one.db, `post:${postId}`, [`/media/${key}`]);
      await pg.pool.query(
        "update media_intent set ready_at = now() - interval '1 second' where id = $1",
        [intent],
      );
      const removed: string[] = [];
      const storage = {
        remove(value: string) {
          removed.push(value);
          return Promise.resolve();
        },
      };
      const results = await race(
        () =>
          publishPost(one.db, {
            postId,
            authorId: author,
            content: "image",
            parentId: null,
            quotedPostId: null,
            isPrivate: false,
            imageUpload: true,
            attachments: [
              {
                postId,
                position: 0,
                mediaPath: `/media/${key}`,
                contentType: "image/png",
                byteSize: 10,
                width: 2,
                height: 2,
              },
            ],
          }),
        () => cleanupMediaIntents(two.db, storage),
      );
      const published = results[0]?.status === "fulfilled";
      if (published) {
        expect(removed).not.toContain(key);
        expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(1);
      } else {
        expect(await count("select count(*)::int as n from post where id = $1", [postId])).toBe(0);
      }
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("link fetch vs purge always ends purged", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  const transport: LinkFetchTransport = {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: () =>
      Promise.resolve(
        new Response('<meta property="og:title" content="Fetched">', {
          headers: { "content-type": "text/html" },
        }),
      ),
  };
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const url = `https://example.test/${round}`;
      const moderator = randomUUID();
      await insertUser(moderator, { role: "moderator" });
      await pg.pool.query(
        `insert into link_card (id, url, domain, title, fetched_at)
         values ($1, $2, 'example.test', 'Old', now() - interval '8 days')`,
        [randomUUID(), url],
      );
      await race(
        () => resolveLinkCard({ db: one.db, storage: null, linkTransport: transport }, url),
        () => purgeLinkCard(two.db, null, { url, actorId: moderator, reason: "test" }),
      );
      const row = await pg.pool
        .query<{ title: string | null; image_media_path: string | null; purged_at: Date | null }>(
          "select title, image_media_path, purged_at from link_card where url = $1",
          [url],
        )
        .then((result) => result.rows[0]);
      expect(row.title).toBeNull();
      expect(row.image_media_path).toBeNull();
      expect(row.purged_at).not.toBeNull();
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("two link fetches keep one card and clean the losing image", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  const transport: LinkFetchTransport = {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: (target) =>
      Promise.resolve(
        target.pathname === "/cover.png"
          ? new Response(PNG, { headers: { "content-type": "image/png" } })
          : new Response(
              '<meta property="og:title" content="T"><meta property="og:image" content="/cover.png">',
              { headers: { "content-type": "text/html" } },
            ),
      ),
  };
  try {
    for (let round = 0; round < 20; round += 1) {
      const url = `https://two.example.test/${round}`;
      const objects = new Map<string, Uint8Array>();
      const storage = {
        objects,
        put(key: string, bytes: Uint8Array) {
          objects.set(key, bytes);
          return Promise.resolve();
        },
        remove(key: string) {
          objects.delete(key);
          return Promise.resolve();
        },
      };
      await race(
        () => resolveLinkCard({ db: one.db, storage, linkTransport: transport }, url),
        () => resolveLinkCard({ db: two.db, storage, linkTransport: transport }, url),
      );
      expect(await count("select count(*)::int as n from link_card where url = $1", [url])).toBe(1);
      await pg.pool.query("update media_intent set ready_at = now() - interval '1 second'");
      await cleanupMediaIntents(one.db, storage);
      const row = await pg.pool
        .query<{ image_media_path: string | null }>(
          "select image_media_path from link_card where url = $1",
          [url],
        )
        .then((result) => result.rows[0]);
      // The winner's image is the only object left (or none when the insert lost the race).
      if (row.image_media_path) {
        expect([...objects.keys()]).toEqual([row.image_media_path.slice(7)]);
      } else {
        expect(objects.size).toBe(0);
      }
    }
  } finally {
    one.release();
    two.release();
  }
}, 120_000);

it("account deletion vs every writer leaves no owned row without cleanup", async () => {
  const [one, two] = await Promise.all([connect(), connect()]);
  try {
    for (let round = 0; round < ROUNDS; round += 1) {
      const author = randomUUID();
      const videoId = randomUUID();
      const postId = randomUUID();
      await insertUser(author);
      const uid = await seedVideo({
        id: videoId,
        authorId: author,
        state: round % 2 === 0 ? "ready" : "queued",
        submission: { postId },
      });
      const uploads = createVideoUploads(one.db, fakeStream(), {
        dispatch: () => Promise.resolve(false),
      });
      const writer = round % 6;
      const deletion = withTransactionRetry(() =>
        two.db.transaction(async (tx) => {
          await tx.execute(sql`delete from "user" where id = ${author}`);
        }),
      );
      type WriteOutcome =
        | boolean
        | void
        | { id: string; byteSize: number; expiresAt: Date }
        | { id: string; status: string };
      const write: () => Promise<WriteOutcome> =
        writer === 0
          ? () => publishStreamVideo(one.db, videoId)
          : writer === 1
            ? () => uploads.cancel(videoId, author)
            : writer === 2
              ? () =>
                  recordStreamReady(one.db, videoId, uid, {
                    width: 640,
                    height: 360,
                    duration: 6,
                    captionLanguage: null,
                  })
              : writer === 3
                ? () => failStreamVideo(one.db, videoId)
                : writer === 4
                  ? () => uploads.begin(author, 10)
                  : () =>
                      submitVideo(
                        one.db,
                        { dispatch: () => Promise.resolve(false) },
                        {
                          videoId,
                          authorId: author,
                          content: "race",
                          parentId: null,
                          quotedPostId: null,
                          isPrivate: true,
                          caption: null,
                          captionLanguage: null,
                        },
                      );
      await race(write, () => deletion);
      expect(await count('select count(*)::int as n from "user" where id = $1', [author])).toBe(0);
      expect(
        await count("select count(*)::int as n from video where author_id = $1", [author]),
      ).toBe(0);
      expect(
        await count("select count(*)::int as n from video_submission where author_id = $1", [
          author,
        ]),
      ).toBe(0);
      expect(
        await count("select count(*)::int as n from post where author_id = $1", [author]),
      ).toBe(0);
      // Every video that ever carried a Stream creator left an ownerless cleanup tombstone.
      expect(
        await count("select count(*)::int as n from video_cleanup where video_id = $1", [videoId]),
      ).toBeGreaterThan(0);
    }
  } finally {
    one.release();
    two.release();
  }
}, 180_000);
