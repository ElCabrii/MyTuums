import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { reconcileMedia } from "./reconcile-media.js";
import { beginMediaUpload, cleanupMediaIntents, readMediaReferences } from "./media-intents.js";

/**
 * Media maintenance on Postgres: the reference snapshot covers every table
 * plus pending uploads, account deletion leaves cleanup debt rather than
 * orphans, and the inventory sweep keeps every referenced object.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

function storage(initial: string[] = []) {
  const objects = new Map<string, Uint8Array>(initial.map((key) => [key, new Uint8Array()]));
  const removed: string[] = [];
  return {
    objects,
    removed,
    put: (key: string, bytes: Uint8Array) => {
      objects.set(key, bytes);
      return Promise.resolve();
    },
    remove(key: string) {
      removed.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
    listByPrefix: (prefix: string) =>
      Promise.resolve([...objects.keys()].filter((key) => key.startsWith(prefix))),
    removeMany(keys: string[]) {
      removed.push(...keys);
      for (const key of keys) objects.delete(key);
      return Promise.resolve(keys.length);
    },
  };
}

async function insertUser(id = randomUUID(), image: string | null = null): Promise<string> {
  await pg.pool.query(
    `insert into "user" (id, name, email, email_verified, username, image)
     values ($1, $1, $1 || '@example.test', true, $1, $2)`,
    [id, image],
  );
  return id;
}

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});
beforeEach(async () => {
  await pg.pool.query(
    'truncate table "user", link_card, game, media_intent restart identity cascade',
  );
});

it("reads every table's media path plus pending uploads in the one snapshot", async () => {
  const owner = await insertUser(
    randomUUID(),
    "/media/avatars/a/11111111-1111-4111-8111-111111111111.webp",
  );
  const postId = randomUUID();
  await pg.pool.query(`insert into post (id, author_id, content) values ($1, $2, 'x')`, [
    postId,
    owner,
  ]);
  await pg.pool.query(
    `insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height)
     values ($1, $2, 0, '/media/posts/p/22222222-2222-4222-8222-222222222222.webp',
       'image/webp', 10, 2, 2)`,
    [randomUUID(), postId],
  );
  await pg.pool.query(
    `insert into link_card (id, url, domain, title, image_media_path, fetched_at)
     values ($1, 'https://example.test/x', 'example.test', 'X',
       '/media/link-cards/33333333-3333-4333-8333-333333333333.webp', now())`,
    [randomUUID()],
  );
  await pg.pool.query(
    `insert into game (igdb_id, slug, hashtag_key, name, cover_media_path)
     values (1, 'g', 'g', 'G', '/media/games/44444444-4444-4444-8444-444444444444.jpg')`,
  );
  const upload = await beginMediaUpload(db, "post:pending", [
    "/media/posts/p/55555555-5555-4555-8555-555555555555.webp",
  ]);
  expect(upload).toBeTruthy();

  // Exactly these: an empty profile slot is not a reference.
  const references = (await readMediaReferences(db)).map((row) => row.mediaPath);
  expect(references.sort()).toEqual(
    [
      "/media/avatars/a/11111111-1111-4111-8111-111111111111.webp",
      "/media/posts/p/22222222-2222-4222-8222-222222222222.webp",
      "/media/link-cards/33333333-3333-4333-8333-333333333333.webp",
      "/media/games/44444444-4444-4444-8444-444444444444.jpg",
      "/media/posts/p/55555555-5555-4555-8555-555555555555.webp",
    ].sort(),
  );
});

it("keeps referenced objects and deletes only orphans", async () => {
  const live = "avatars/alice/11111111-1111-4111-8111-111111111111.webp";
  const orphan = "avatars/bob/22222222-2222-4222-8222-222222222222.webp";
  await insertUser(randomUUID(), `/media/${live}`);
  const fake = storage([live, orphan]);
  const result = await reconcileMedia({
    storage: fake,
    readReferences: () => readMediaReferences(db),
  });
  expect(result.deleted).toBe(1);
  expect(fake.objects.has(live)).toBe(true);
  expect(fake.objects.has(orphan)).toBe(false);
});

it("retains profile and post cleanup after the owner's account cascade", async () => {
  const owner = await insertUser();
  const avatar = `avatars/${owner}/11111111-1111-4111-8111-111111111111.webp`;
  await pg.pool.query('update "user" set image = $2 where id = $1', [owner, `/media/${avatar}`]);
  const postId = randomUUID();
  await pg.pool.query(`insert into post (id, author_id, content) values ($1, $2, 'x')`, [
    postId,
    owner,
  ]);
  const postKey = `posts/${owner}/${postId}/22222222-2222-4222-8222-222222222222.png`;
  await pg.pool.query(
    `insert into post_attachment (id, post_id, position, media_path, content_type, byte_size, width, height)
     values ($1, $2, 0, $3, 'image/png', 10, 2, 2)`,
    [randomUUID(), postId, `/media/${postKey}`],
  );
  const fake = storage([avatar, postKey]);
  await pg.pool.query('delete from "user" where id = $1', [owner]);
  expect(await pg.pool.query("select count(*)::int as n from post_attachment")).toMatchObject({
    rows: [{ n: 0 }],
  });
  expect(await pg.pool.query("select count(*)::int as n from media_intent")).toMatchObject({
    rows: [{ n: 2 }],
  });
  expect(await cleanupMediaIntents(db, fake)).toEqual({ completed: 2, failed: 0 });
  expect(fake.objects.size).toBe(0);
});

it("a file PUT that finishes after expiry is cleaned and cannot be published", async () => {
  const fake = storage();
  const scope = "profile:expired";
  const path = "/media/avatars/x/11111111-1111-4111-8111-111111111111.webp";
  const intent = await beginMediaUpload(db, scope, [path]);
  await pg.pool.query(
    "update media_intent set ready_at = now() - interval '1 second' where id = $1",
    [intent],
  );
  await fake.put(path.slice(7), new Uint8Array());
  expect(await cleanupMediaIntents(db, fake, scope)).toEqual({ completed: 1, failed: 0 });
  expect(fake.objects.size).toBe(0);
  expect(
    await pg.pool.query("select count(*)::int as n from media_intent where id = $1", [intent]),
  ).toMatchObject({ rows: [{ n: 0 }] });
});
