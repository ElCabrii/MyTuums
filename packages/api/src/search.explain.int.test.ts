import { afterAll, beforeAll, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/node-postgres";
import * as pgSchema from "@my-tuums/db/schema";
import type { PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { searchModerationUsers } from "./moderation.js";
import { searchTypeahead, searchUsers } from "./search.js";

/** 5,000 accounts and the planner's own answer for every search of people. */

let pgDb: PgTestDatabase;
let logged: PgDatabase;
const captured: { query: string; params: unknown[] }[] = [];

beforeAll(async () => {
  pgDb = await createPgTestDatabase();
  await pgDb.pool.query(`
    insert into "user" (id, name, email, email_verified, username)
    select 'u-' || g, 'Player ' || g, 'u-' || g || '@example.test', true, 'handle' || g
    from generate_series(1, 5000) as g`);
  await pgDb.pool.query(`update "user" set role = 'staff' where id = 'u-1'`);
  await pgDb.pool.query("analyze");
  logged = drizzle(pgDb.pool, {
    schema: pgSchema,
    logger: {
      logQuery(query, params) {
        captured.push({ query, params });
      },
    },
  });
});

afterAll(async () => {
  await pgDb.drop();
});

const searches: [string, (q: string) => Promise<object>][] = [
  ["the results page", (q) => searchUsers(logged, { q, viewerId: "u-1" })],
  ["the header's suggestions", (q) => searchTypeahead(logged, { q, viewerId: "u-1" })],
  ["the moderators' lookup", (q) => searchModerationUsers(logged, q, "u-1")],
];

// Issue #574. One arm without an index is enough to make Postgres read every account.
it.each(searches)("%s looks a rare name up and reads no other account", async (_, search) => {
  const plan = async (q: string) => {
    captured.length = 0;
    await search(q);
    // The last one: the moderators' lookup reads the caller's role first.
    const { query, params } = captured[captured.length - 1];
    const { rows } = await pgDb.pool.query<{ "QUERY PLAN": string }>(`explain ${query}`, params);
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  };
  for (const q of ["4999", "nobody"]) {
    const found = await plan(q);
    expect(found, q).toContain("on user_name_search_idx");
    expect(found, q).toContain("on user_username_search_idx");
    expect(found, q).not.toContain('Seq Scan on "user"');
  }
  // Without three letters in a row the index could only hand over every account.
  for (const q of ["99", "é"]) expect(await plan(q), q).not.toContain("search_idx");
});
