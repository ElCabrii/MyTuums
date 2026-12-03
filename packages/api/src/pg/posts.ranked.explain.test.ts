import { beforeAll, afterAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db/pg";
import * as pgSchema from "@my-tuums/db/pg/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { buildRankSnapshot, rankContinuation, type LoadedRankSnapshot } from "./feed-rank.js";
import { listPosts } from "./posts.js";

/**
 * The ranked pipeline on a 30,000-post / 5,000-user world, with the planner's
 * own answer and execution time for every statement: the candidate arms, the
 * history reads, the page hydration and the chronological continuation. No
 * statement may scan `post` where D1's indexes cover it, and every candidate
 * arm keeps its `LIMIT`.
 */

const NOW = new Date();
const captured: { query: string; params: unknown[] }[] = [];
let pgDb: PgTestDatabase;
let logged: PgDatabase;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified, username)
    select 'u-' || g, 'User ' || g, 'u-' || g || '@example.test', true, 'u' || g
    from generate_series(1, 5000) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, created_at)
    select 'p-' || g, 'u-' || (1 + g % 5000),
      case when g % 7 = 0 then 'ranked explain #doom' else 'ranked explain ' || g end,
      now() - (g || ' seconds')::interval
    from generate_series(1, 30000) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id, created_at)
    select 'r-' || g, 'u-' || (1 + g % 5000), 'reply ' || g, 'p-' || (1 + g % 30000),
      now() - (g || ' seconds')::interval
    from generate_series(1, 2000) as g`);
  await pgDb.pool.query(`
    insert into follow (follower_id, following_id)
    select 'u-1', 'u-' || (2 + g % 4999) from generate_series(1, 8000) as g
    on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_like (post_id, user_id, created_at)
    select 'p-' || (1 + g % 30000), 'u-' || (1 + g % 5000),
      now() - (g || ' seconds')::interval
    from generate_series(1, 8000) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_repost (post_id, user_id, created_at)
    select 'p-' || (1 + g % 30000), 'u-' || (1 + g % 5000),
      now() - (g || ' seconds')::interval
    from generate_series(1, 8000) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_bookmark (post_id, user_id, created_at)
    select 'p-' || (1 + g % 30000), 'u-' || (1 + g % 5000),
      now() - (g || ' seconds')::interval
    from generate_series(1, 8000) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into game (igdb_id, slug, hashtag_key, name)
    values (9301, 'doom', 'doom', 'DOOM')`);
  await pgDb.pool.query(`
    insert into game_favorite (game_id, user_id)
    select 9301, 'u-' || (1 + g % 5000) from generate_series(1, 5000) as g
    on conflict do nothing`);
  await pgDb.pool.query("analyze");
  logged = drizzle(pgDb.pool, {
    schema: pgSchema,
    logger: {
      logQuery(query, params) {
        captured.push({ query, params: params ?? [] });
      },
    },
  });
});

afterAll(async () => {
  await pgDb.drop();
});

function isSelect(query: string): boolean {
  const text = query.toLowerCase();
  if (text.includes("insert into") || text.includes("update ") || text.includes("delete from")) {
    return false;
  }
  const head = query.trimStart().slice(0, 12).toLowerCase();
  return head.startsWith("select") || head.startsWith("with");
}

async function explainAll(entries: { query: string; params: unknown[] }[]) {
  const plans: { query: string; plan: string; timeMs: string }[] = [];
  for (const entry of entries.filter((item) => isSelect(item.query))) {
    const result = await pgDb.pool.query(`explain analyze ${entry.query}`, entry.params);
    const plan = result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
    const timeMs = /Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? "?";
    plans.push({ query: entry.query, plan, timeMs });
  }
  return plans;
}

it("sources and hydrates the first ranked page without scanning post", async () => {
  captured.length = 0;
  const built = await buildRankSnapshot(logged, {
    viewerId: "u-1",
    scope: "global",
    q: undefined,
    gameSlug: undefined,
    now: NOW,
  });
  await listPosts(logged, {
    feed: "global",
    ranked: true,
    limit: 20,
    snapshotId: built.id,
    viewerId: "u-1",
    now: NOW,
  });

  const plans = await explainAll(captured);
  expect(plans.length).toBeGreaterThan(5);
  for (const entry of plans) {
    console.error(`[ranked first page] ${entry.timeMs} ms :: ${entry.query.slice(0, 90)}`);
    expect(entry.plan, entry.query.slice(0, 120)).not.toMatch(/Seq Scan on post( |$)/);
  }

  // Every candidate arm keeps its LIMIT; the history reads keep theirs.
  const candidateQueries = plans.filter(
    (entry) => entry.query.includes('from "post"') && entry.query.includes("limit"),
  );
  expect(candidateQueries.length).toBeGreaterThan(0);
  for (const entry of candidateQueries) {
    expect(entry.plan, entry.query.slice(0, 120)).toContain("Limit");
  }
});

it("continues past the snapshot through both event arms without scanning post", async () => {
  const built = await buildRankSnapshot(pgDb.database, {
    viewerId: "u-1",
    scope: "global",
    q: undefined,
    gameSlug: undefined,
    now: NOW,
  });
  const snapshot: LoadedRankSnapshot = {
    id: built.id,
    createdAt: built.createdAt,
    scope: "global",
    q: null,
    gameSlug: null,
    gameHashtagKey: built.gameHashtagKey,
    items: built.items,
    hasInterests: built.hasInterests,
    expiresAt: built.expiresAt,
  };

  captured.length = 0;
  await rankContinuation(logged, { viewerId: "u-1", snapshot, after: undefined, limit: 50 });
  const plans = await explainAll(captured);
  expect(plans).toHaveLength(1);
  for (const entry of plans) {
    console.error(`[ranked continuation] ${entry.timeMs} ms :: ${entry.query.slice(0, 90)}`);
    expect(entry.plan, entry.query.slice(0, 120)).not.toMatch(/Seq Scan on post( |$)/);
    expect(entry.plan.split("\n")[0] ?? "").toContain("Limit");
  }
}, 120_000);
