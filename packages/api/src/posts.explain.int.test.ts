import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { listPosts, type PostListInput } from "./posts.js";
import { searchPosts } from "./search.js";

/**
 * 30,000 posts and the planner's own answer for every main list: the
 * chronological home feeds, a profile feed, a reply list and the bookmarks
 * page must seek their index, never scan `post`. Reply continuations reach
 * children through the same parent index (a lateral LIMIT per node), so they
 * are checked too.
 */

let pgDb: PgTestDatabase;

const captured: { query: string; params: unknown[] }[] = [];
let logged: PgDatabase;

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified, username)
    select 'u-' || g, 'User ' || g, 'u-' || g || '@example.test', true, 'u' || g
    from generate_series(1, 300) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, created_at)
    select 'p-' || g, 'u-' || (1 + g % 200),
      'post ' || g || case when g % 1000 = 0 then ' #doom' when g % 10 = 0 then ' #common' else '' end,
      now() - (g || ' seconds')::interval
    from generate_series(1, 30000) as g`);
  await pgDb.pool.query(`
    insert into game (igdb_id, slug, hashtag_key, name)
    values (1, 'doom', 'doom', 'DOOM'), (2, 'common', 'common', 'Common')`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id, created_at)
    select 'r-' || g, 'u-' || (1 + g % 200), 'reply ' || g, 'p-1',
      now() - (g || ' seconds')::interval
    from generate_series(1, 500) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id, created_at)
    select 'g-' || g, 'u-' || (1 + g % 200), 'grandchild ' || g, 'r-1',
      now() - (g || ' seconds')::interval
    from generate_series(1, 200) as g`);
  // A 4,000-node tree under one direct reply, for the descending budget.
  await pgDb.pool.query(`
    insert into post (id, author_id, content) values
      ('tree-focus', 'u-1', 'tree focus'), ('tree-root', 'u-1', 'tree root')`);
  await pgDb.pool.query(`
    update post set parent_id = 'tree-focus' where id = 'tree-root'`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id)
    select 'tree-1-' || g, 'u-1', 'tree level 1', 'tree-root'
    from generate_series(1, 50) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id)
    select 'tree-2-' || g, 'u-1', 'tree level 2',
      'tree-1-' || (1 + (g % 50))
    from generate_series(1, 2500) as g`);
  await pgDb.pool.query(`
    insert into post (id, author_id, content, parent_id)
    select 'tree-3-' || g, 'u-1', 'tree level 3',
      'tree-2-' || (1 + (g % 29))
    from generate_series(1, 1450) as g`);
  await pgDb.pool.query(`
    insert into follow (follower_id, following_id)
    select 'u-1', 'u-' || (2 + g % 199) from generate_series(1, 199) as g
    on conflict do nothing`);
  await pgDb.pool.query(`
    insert into post_bookmark (post_id, user_id, created_at)
    select 'p-' || (1 + g % 30000), 'u-1', now() - (g || ' seconds')::interval
    from generate_series(1, 500) as g on conflict do nothing`);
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

async function listAndExplain(input: PostListInput) {
  captured.length = 0;
  await listPosts(logged, { ...input, viewerId: "u-1" });
  return explainCaptured(JSON.stringify(input));
}

async function explainCaptured(label: string) {
  const postQueries = captured.filter(
    (entry) => entry.query.includes('from "post"') || entry.query.includes('join "post"'),
  );
  expect(postQueries.length, label).toBeGreaterThan(0);

  const plans: string[] = [];
  for (const entry of postQueries) {
    const result = await pgDb.pool.query(`explain ${entry.query}`, entry.params);
    plans.push(result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n"));
  }
  return plans.join("\n");
}

/** What the recursive reply query really did for one request. */
async function analyzeReplyWalk(input: PostListInput & { viewerId: string }) {
  captured.length = 0;
  await listPosts(logged, input);
  const entry = captured.find((query) => query.query.includes("with recursive roots"));
  if (!entry) throw new Error("the request did not issue its recursive query");
  const result = await pgDb.pool.query(`explain analyze ${entry.query}`, entry.params);
  return result.rows.map((row: Record<string, string>) => row["QUERY PLAN"]).join("\n");
}

it("the chronological home feeds walk post_created_idx", async () => {
  for (const feed of ["global", "following"] as const) {
    const plan = await listAndExplain({ feed, limit: 20 });
    expect(plan, feed).not.toMatch(/Seq Scan on post( |$)/);
  }
});

// Issue #574. A common word on the index fetches and sorts every match: without the statistics of
// migration 0023 (`post_search_stats`, which drizzle-kit cannot see) that is the plan it gets.
it("a text search uses post_search_idx for a rare word only", async () => {
  const search = async (q: string) => {
    captured.length = 0;
    await searchPosts(logged, { q, viewerId: "u-1" });
    return explainCaptured(q);
  };
  for (const q of ["29999", "nothing"]) expect(await search(q)).toContain("on post_search_idx");
  expect(await listAndExplain({ feed: "global", q: "29999", limit: 20 })).toContain(
    "on post_search_idx",
  );

  // "é" has no three letters in a row, so the index could only hand over every post.
  for (const q of ["post", "é"]) {
    const plan = await search(q);
    expect(plan).not.toContain("post_search_idx");
    expect(plan).toContain("post_created_idx");
  }
});

it.each(["doom", "common"])("a game feed looks #%s up in post_hashtags_idx", async (gameSlug) => {
  for (const input of [{ feed: "global" }, { feed: "discover", ranked: true }] as const) {
    const plan = await listAndExplain({ ...input, gameSlug, limit: 20 });
    expect(plan).toContain("Bitmap Index Scan on post_hashtags_idx");
    expect(plan).not.toMatch(/Seq Scan on post( |$)/);
  }
});

it("a profile feed walks post_author_created_idx", async () => {
  const plan = await listAndExplain({ authorId: "u-5", kind: "all", limit: 20 });
  expect(plan).not.toMatch(/Seq Scan on post( |$)/);
});

it("a reply list walks post_parent_created_idx", async () => {
  const plan = await listAndExplain({ parentId: "p-1", limit: 20 });
  expect(plan).not.toMatch(/Seq Scan on post( |$)/);
});

it("the bookmarks page walks post_bookmark_user_created_idx", async () => {
  const plan = await listAndExplain({ feed: "bookmarks", limit: 20 });
  expect(plan).not.toMatch(/Seq Scan on post( |$)/);
});

it("a reply continuation reaches children through post_parent_created_idx", async () => {
  const plan = await listAndExplain({ continuationRootId: "r-1", limit: 3 });
  expect(plan).not.toMatch(/Seq Scan on post( |$)/);
});

it("a 4,000-reply continuation stops at the descending budget", async () => {
  const plan = await analyzeReplyWalk({
    continuationRootId: "tree-root",
    limit: 3,
    viewerId: "u-1",
  });
  const top = plan.split("\n")[0] ?? "";
  console.error(
    `4,000-reply continuation plan (first lines):\n${plan.split("\n").slice(0, 10).join("\n")}`,
  );
  expect(top).toContain("Limit");
  expect(top).toMatch(/actual time=[^)]*rows=1000/);
  expect(plan).not.toMatch(/rows=4000/);
});

it("the replies of a hidden post are listed without walking the tree below them", async () => {
  await pgDb.pool.query("update post set is_private = true where id = 'tree-focus'");
  const input = { parentId: "tree-focus", limit: 3 };
  expect(await analyzeReplyWalk({ ...input, viewerId: "u-1" })).toMatch(
    /Recursive Union .*rows=1000/,
  );
  expect(await analyzeReplyWalk({ ...input, viewerId: "u-250" })).toMatch(
    /Recursive Union .*never executed/,
  );
});
