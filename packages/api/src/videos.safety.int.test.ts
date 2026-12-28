import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { resolveLinkCard } from "./link-card.js";
import { cleanupMediaIntents } from "./media-intents.js";
import { failStreamVideo } from "./stream-processing.js";
import { publishStreamVideo } from "./stream-publication.js";
import { waitForBlocked } from "./testing/locks.js";
import { VideoLifecycleError } from "./video-lifecycle.js";
import { createVideoUploads } from "./video-uploads.js";

/** What the lead's review of videos, jobs and link cards found. */

const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP4y8AARAwQCgAfrgP19hgqWQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
let pgDb: PgTestDatabase;
let db: PgDatabase;

async function rows<Row extends object>(text: string, values: unknown[] = []): Promise<Row[]> {
  return (await pgDb.pool.query<Row>(text, values)).rows;
}

async function user(): Promise<string> {
  const id = randomUUID();
  await rows(
    `insert into "user" (id, name, email, email_verified) values ($1, $1, $1 || '@x.test', true)`,
    [id],
  );
  return id;
}

/** A processed video waiting to be published as a post. */
async function readyVideo(authorId: string): Promise<string> {
  const id = randomUUID();
  await rows(
    `insert into video (id, author_id, state, byte_size, stream_creator_id, stream_uid, playback_width,
       playback_height, playback_duration_seconds, playback_caption_language, expires_at)
     values ($1, $2, 'ready', 5, 'c', replace($1, '-', ''), 640, 360, 4.5, 'en', now() + interval '1 hour')`,
    [id, authorId],
  );
  await rows(
    `insert into video_submission (video_id, author_id, post_id, content, is_private)
     values ($1, $2, $3, 'hi', false)`,
    [id, authorId, randomUUID()],
  );
  return id;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const uploads = () =>
  createVideoUploads(
    db,
    {
      creatorId: (id) => `c${id}`,
      createUpload: (id) =>
        Promise.resolve({ uid: id.replaceAll("-", ""), uploadUrl: "https://upload.test" }),
      status: () => Promise.resolve(null),
      remove: () => Promise.resolve(),
      findUploads: () => Promise.resolve([]),
      uploadCaptions: () => Promise.resolve(),
      signedVideoUrl: () => Promise.resolve(""),
      readCaptions: () => Promise.resolve(""),
    },
    { dispatch: () => Promise.resolve(true) },
  );

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
});

afterAll(async () => {
  await pgDb.drop();
});

it("forgets how to play a video that failed or was cancelled", async () => {
  const author = await user();
  const [failed, cancelled] = [await readyVideo(author), await readyVideo(author)];
  await failStreamVideo(db, failed);
  await uploads().cancel(cancelled, author);
  expect(
    await rows(
      `select state, playback_width, playback_height, playback_duration_seconds, playback_caption_language
       from video where id = any($1) order by state`,
      [[failed, cancelled]],
    ),
  ).toEqual(
    ["cancelled", "failed"].map((state) => ({
      state,
      playback_width: null,
      playback_height: null,
      playback_duration_seconds: null,
      playback_caption_language: null,
    })),
  );
});

it("refuses an upload from an account that is gone", async () => {
  await expect(uploads().begin(randomUUID(), 10)).rejects.toBeInstanceOf(VideoLifecycleError);
});

it("answers cleanly and keeps a cleanup record when the account goes during video work", async () => {
  for (let round = 0; round < 80; round += 1) {
    const author = await user();
    const video = await readyVideo(author);
    const work = [
      () => publishStreamVideo(db, video),
      () => failStreamVideo(db, video),
      () => uploads().cancel(video, author),
      () => uploads().begin(author, 5),
    ][round % 4];
    const running = work().then(
      () => null,
      (error: Error) => error,
    );
    await pause(round % 7);
    await rows(`delete from "user" where id = $1`, [author]);
    const refusal = await running;
    if (refusal) expect(refusal).toBeInstanceOf(VideoLifecycleError);
    expect(
      await rows(
        `select state from video where id = $1
           and not exists (select 1 from video_cleanup where video_id = $1)`,
        [video],
      ),
    ).toEqual([]);
  }
});

/** Resolves one card with an image; its upload runs out of time `readyIn` after the file is stored. */
function resolveCardWithImage(url: string, readyIn: string) {
  const files = new Set<string>();
  const storage = {
    put: async (key: string) => {
      files.add(key);
      await rows("update media_intent set ready_at = clock_timestamp() + $1::interval", [readyIn]);
    },
    remove: (key: string) => {
      files.delete(key);
      return Promise.resolve();
    },
  };
  const linkTransport = {
    lookup: () => Promise.resolve(["93.184.216.34"]),
    fetch: (target: URL) =>
      Promise.resolve(
        target.pathname === "/cover.png"
          ? new Response(png, { headers: { "content-type": "image/png" } })
          : new Response(
              '<meta property="og:title" content="T"><meta property="og:image" content="/cover.png">',
              { headers: { "content-type": "text/html" } },
            ),
      ),
  };
  return { files, storage, resolving: resolveLinkCard({ db, storage, linkTransport }, url) };
}

it("keeps the image of a link card being saved when its upload runs out of time", async () => {
  await rows(`create function hold_card() returns trigger language plpgsql as
    $$ begin perform pg_advisory_xact_lock(7); return new; end $$`);
  await rows(`create trigger hold_card before insert on link_card
    for each row execute function hold_card()`);
  const gate = await pgDb.connect();
  let saving: ReturnType<typeof resolveCardWithImage> | undefined;
  try {
    // In a transaction: PgBouncer would lend a session lock's connection to the save.
    await gate.query("begin");
    await gate.query("select pg_advisory_xact_lock(7)");
    saving = resolveCardWithImage("https://example.com/saving", "2 seconds");
    await waitForBlocked(pgDb.pool);
    while ((await rows("select 1 from media_intent where ready_at > clock_timestamp()")).length > 0)
      await pause(20);
    expect(await cleanupMediaIntents(db, saving.storage)).toEqual({ completed: 0, failed: 0 });
    await gate.query("commit");
    const card = await saving.resolving;
    expect(card?.imageUrl).toBe(`/media/${[...saving.files][0]}`);
    expect(saving.files.size).toBe(1);
  } finally {
    await gate.query("rollback").catch(() => undefined);
    gate.release(true);
    await saving?.resolving.catch(() => undefined);
  }
});

it("does not save a link card whose image upload already ran out of time", async () => {
  const { files, resolving } = resolveCardWithImage("https://example.com/late", "-1 seconds");
  expect(await resolving).toBeNull();
  expect(await rows("select 1 from link_card where url = 'https://example.com/late'")).toEqual([]);
  expect(files.size).toBe(0);
});
