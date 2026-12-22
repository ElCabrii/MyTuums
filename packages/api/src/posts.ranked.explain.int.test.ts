import { beforeAll, afterAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgDatabase } from "@my-tuums/db";
import * as pgSchema from "@my-tuums/db/schema";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { buildRankSnapshot, rankContinuation, type LoadedRankSnapshot } from "./feed-rank.js";
import { listPosts } from "./posts.js";

/**
 * The ranked pipeline on a 3,000-post / 500-user / 6,000-repost world, with the
 * planner's own answer for every statement: the candidate arms, the history
 * reads, the page hydration and the chronological continuation. Times are
 * printed, not asserted; the asserted properties are that every candidate arm
 * keeps its LIMIT and that a continuation page reads a page's worth of rows,
 * not the tables.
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
    from generate_series(1, 500) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, created_at)
    select 'p-' || g, 'u-' || (1 + g % 500),
      case when g % 7 = 0 then 'ranked explain #doom' else 'ranked explain ' || g end,
      now() - (g || ' seconds')::interval
    from generate_series(1, 3000) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id, created_at)
    select 'r-' || g, 'u-' || (1 + g % 500), 'reply ' || g, 'p-' || (1 + g % 3000),
      now() - (g || ' seconds')::interval
    from generate_series(1, 200) as g`);
  await pgDb.pool.query(`
    insert into follow (follower_id, following_id)
    select 'u-1', 'u-' || (2 + g % 499) from generate_series(1, 800) as g
    on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_like (post_id, user_id, created_at)
    select 'p-' || (1 + g % 3000), 'u-' || (1 + g % 500),
      now() - (g || ' seconds')::interval
    from generate_series(1, 800) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_repost (post_id, user_id, created_at)
    select 'p-' || (2 * (1 + (g - 1) % 1500)), 'u-' || (1 + (g - 1) / 1500),
      now() - ((g % 3000) || ' seconds')::interval
    from generate_series(1, 6000) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_bookmark (post_id, user_id, created_at)
    select 'p-' || (1 + g % 3000), 'u-' || (1 + g % 500),
      now() - (g || ' seconds')::interval
    from generate_series(1, 800) as g on conflict do nothing`);
  await pgDb.pool.query(`
    insert into game (igdb_id, slug, hashtag_key, name)
    values (9301, 'doom', 'doom', 'DOOM')`);
  await pgDb.pool.query(`
    insert into game_favorite (game_id, user_id)
    select 9301, 'u-' || (1 + g % 500) from generate_series(1, 500) as g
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

it("sources and hydrates the first ranked page", async () => {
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
    if (Number(entry.timeMs) > 100) console.error(entry.plan);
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

interface PlanNode {
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
}

/** Every `post` and `post_repost` row a plan looked at, kept or not. */
function eventRowsRead(node: PlanNode): number {
  const own = ["post", "post_repost"].includes(node["Relation Name"] ?? "")
    ? (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"]
    : 0;
  return (node.Plans ?? []).reduce((total, child) => total + eventRowsRead(child), own);
}

it.each(["global", "following", "discover"] as const)(
  "%s continues past the snapshot without reading every post and repost",
  async (scope) => {
    const built = await buildRankSnapshot(pgDb.database, {
      viewerId: "u-1",
      scope,
      q: undefined,
      gameSlug: undefined,
      now: NOW,
    });
    const snapshot: LoadedRankSnapshot = { ...built, scope, q: null, gameSlug: null };
    const last = built.items.map((item) => item.eventAt).sort()[0];
    expect(last).toBeDefined();

    captured.length = 0;
    const page = await rankContinuation(logged, {
      viewerId: "u-1",
      snapshot,
      after: { eventAt: last, postId: "" },
      limit: 10,
    });
    expect(page).toHaveLength(10);
    expect(captured).toHaveLength(1);
    // A world this small is cheap to read whole, so the planner may do that.
    // With whole-table plans priced out, the plan shows whether the query can
    // stop early at all: a sort or window over every event still reads them all.
    const client = await pgDb.connect();
    let result;
    try {
      await client.query(`set enable_seqscan = off; set enable_sort = off;
        set enable_hashjoin = off; set enable_mergejoin = off`);
      result = await client.query<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        `explain (analyze, format json) ${captured[0].query}`,
        captured[0].params,
      );
    } finally {
      client.release(true);
    }
    const read = eventRowsRead(result.rows[0]["QUERY PLAN"][0].Plan);
    console.error(`[ranked continuation] ${scope} read ${read} of 9,200 rows`);
    expect(read).toBeLessThan(1_000);
  },
  120_000,
);
