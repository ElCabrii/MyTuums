import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { containsText, matchesUsernamePrefix } from "./search-text.js";
import { SEARCH_TEXT_CASES } from "../search-text.cases.js";

/**
 * Every D1 search case, run against `public.mytuums_search_fold`. The two
 * lists are the same array on purpose: a case added for D1 is a case the
 * Postgres port must answer identically.
 */

let pg: PgTestDatabase;
let db: PgDatabase;

beforeAll(async () => {
  pg = await createPgTestDatabase();
  db = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
});

it.each(SEARCH_TEXT_CASES)(
  "Postgres text %j with literal query %j matches %s",
  async (text, query, expected) => {
    const result = await db.execute<{ matches: boolean }>(
      sql`select ${containsText(sql`${text}`, query)} as matches`,
    );
    expect(Boolean(result.rows[0].matches)).toBe(expected);
  },
);

it("handles use a literal lowercase prefix, with no substring or wildcard expansion", async () => {
  const result = await db.execute<{ matching: boolean; wildcard: boolean; substring: boolean }>(sql`
    select (${matchesUsernamePrefix(sql`'al_user'`, "AL_")}) as matching,
      (${matchesUsernamePrefix(sql`'alice'`, "AL_")}) as wildcard,
      (${matchesUsernamePrefix(sql`'xxal_user'`, "AL_")}) as substring`);
  expect(result.rows[0]).toEqual({ matching: true, wildcard: false, substring: false });
});
