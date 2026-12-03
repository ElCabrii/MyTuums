import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { buildRankSnapshot } from "./feed-rank.js";

/**
 * The ranked lifecycle and candidate-limit cases: a failed trim rolls the
 * insert and the global sweep back together, the 200-row like/reply history is
 * read whole, and an exact game token is found beyond a full page of
 * false-positive noise in both candidate arms.
 */

const NOW = new Date();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let pgDb: PgTestDatabase;
let db: PgDatabase;

async function insertUser(id: string): Promise<void> {
  await db.execute(sql`
    insert into "user" (id, name, email, email_verified, username)
    values (${id}, ${id}, ${`${id}@example.test`}, true, ${id})`);
}

async function count(query: string, values: unknown[] = []): Promise<number> {
  const result = await pgDb.pool.query<{ n: number }>(query, values);
  return result.rows[0]?.n ?? 0;
}

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  db = createPgDatabase(pgDb.pool);
  for (const id of ["rank-life-viewer", "rank-life-other", "rank-life-author"]) {
    await insertUser(id);
  }
  await db.execute(sql`
    insert into game (igdb_id, slug, hashtag_key, name) values (9401, 'doom', 'doom', 'DOOM')`);
});

afterAll(async () => {
  await pgDb.drop();
});

it("rolls the snapshot insert and the global sweep back when the viewer trim fails", async () => {
  const viewer = "rank-life-viewer";
  const other = "rank-life-other";
  // A few candidates so the build has a real snapshot.
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    select 'life-post-' || g, 'rank-life-author', 'life post', ${new Date(NOW.getTime() - HOUR)}
    from generate_series(1, 10) as g
    on conflict (id) do nothing`);
  const stale = Array.from({ length: 3 }, () => ({
    id: randomUUID(),
    viewerId: other,
    expiresAt: new Date(NOW.getTime() - HOUR),
  }));
  const live = Array.from({ length: 10 }, () => ({
    id: randomUUID(),
    viewerId: viewer,
    expiresAt: new Date(NOW.getTime() + HOUR),
  }));
  for (const row of [...stale, ...live]) {
    await pgDb.pool.query(
      `insert into feed_rank_snapshot (id, viewer_id, scope, items, has_interests, created_at, expires_at)
       values ($1, $2, 'global', '[]'::jsonb, false, $3, $4)`,
      [row.id, row.viewerId, new Date(NOW.getTime() - 2 * HOUR), row.expiresAt],
    );
  }

  await db.execute(sql`
    create function public.rank_life_reject_trim() returns trigger language plpgsql as $$
    begin raise exception 'injected trim failure'; end; $$`);
  try {
    await db.execute(sql`
      create trigger rank_life_reject_trim before delete on feed_rank_snapshot
      for each row execute function public.rank_life_reject_trim()`);
    await expect(
      buildRankSnapshot(db, {
        viewerId: viewer,
        scope: "global",
        q: undefined,
        gameSlug: undefined,
        now: NOW,
      }),
    ).rejects.toThrow();
  } finally {
    await db.execute(sql`drop trigger rank_life_reject_trim on feed_rank_snapshot`);
    await db.execute(sql`drop function public.rank_life_reject_trim()`);
  }

  expect(await count("select count(*)::int as n from feed_rank_snapshot")).toBe(13);
  expect(
    await count("select count(*)::int as n from feed_rank_snapshot where viewer_id = $1", [other]),
  ).toBe(3);

  const built = await buildRankSnapshot(db, {
    viewerId: viewer,
    scope: "global",
    q: undefined,
    gameSlug: undefined,
    now: NOW,
  });
  expect(
    await count("select count(*)::int as n from feed_rank_snapshot where viewer_id = $1", [other]),
  ).toBe(0);
  expect(
    await count("select count(*)::int as n from feed_rank_snapshot where viewer_id = $1", [viewer]),
  ).toBe(10);
  const ttl = await pgDb.pool.query<{ ok: boolean }>(
    `select expires_at - created_at = interval '30 minutes' as ok
     from feed_rank_snapshot where id = $1`,
    [built.id],
  );
  expect(ttl.rows[0]?.ok).toBe(true);
}, 120_000);

it("reads the full 200-row like and reply history", async () => {
  const viewer = "rank-history-viewer";
  const author = "rank-history-author";
  await insertUser(viewer);
  await insertUser(author);
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    select 'history-root-' || g, ${author}, 'history #thread', ${new Date(NOW.getTime() - HOUR)}
    from generate_series(1, 200) as g`);
  await db.execute(sql`
    insert into post (id, author_id, content, parent_id, created_at)
    select 'history-reply-' || g, ${viewer}, 'history reply', 'history-root-' || g,
      ${new Date(NOW.getTime() - HOUR)}
    from generate_series(1, 200) as g`);
  await db.execute(sql`
    insert into post_like (post_id, user_id, created_at)
    select 'history-root-' || g, ${viewer}, ${new Date(NOW.getTime() - HOUR)}
    from generate_series(1, 200) as g`);

  const built = await buildRankSnapshot(db, {
    viewerId: viewer,
    scope: "global",
    q: "history",
    gameSlug: undefined,
    now: NOW,
  });
  expect(built.hasInterests).toBe(true);
  expect(built.items).toHaveLength(200);
}, 120_000);

it("finds an exact game token beyond a full page of false positives in both arms", async () => {
  const reader = "rank-limit-reader";
  const author = "rank-limit-author";
  await insertUser(reader);
  await insertUser(author);
  const q = "rank-limit-query";
  const qRepost = "rank-limit-repost-query";
  const recent = new Date(NOW.getTime() - HOUR);
  const older = new Date(NOW.getTime() - 2 * HOUR);

  // Authored arm: 500 false positives first, the exact token one page later.
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    select 'limit-noise-' || g, ${author}, ${`${q} #doom2016`}, ${recent}
    from generate_series(1, 500) as g`);
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    values ('limit-exact', ${author}, ${`${q} #DOOM!`}, ${older})`);

  const authored = await buildRankSnapshot(db, {
    viewerId: reader,
    scope: "global",
    q,
    gameSlug: "doom",
    now: NOW,
  });
  expect(authored.items.map((item) => item.postId)).toEqual(["limit-exact"]);
  expect(authored.items[0]?.reposterId).toBeNull();

  // Repost arm: old originals, 500 recent false-positive reposts, the exact
  // original one page later.
  const old = new Date(NOW.getTime() - 40 * DAY);
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    select 'limit-old-noise-' || g, ${author}, ${`${qRepost} #doom2016`}, ${old}
    from generate_series(1, 500) as g`);
  await db.execute(sql`
    insert into post (id, author_id, content, created_at)
    values ('limit-old-exact', ${author}, ${`${qRepost} #DOOM!`}, ${new Date(NOW.getTime() - 41 * DAY)})`);
  await db.execute(sql`
    insert into post_repost (post_id, user_id, created_at)
    select 'limit-old-noise-' || g, ${reader}, ${recent}
    from generate_series(1, 500) as g`);
  await db.execute(sql`
    insert into post_repost (post_id, user_id, created_at)
    values ('limit-old-exact', ${reader}, ${older})`);

  const reposted = await buildRankSnapshot(db, {
    viewerId: reader,
    scope: "global",
    q: qRepost,
    gameSlug: "doom",
    now: NOW,
  });
  expect(reposted.items.map((item) => item.postId)).toEqual(["limit-old-exact"]);
  expect(reposted.items[0]?.reposterId).toBe(reader);
}, 120_000);
