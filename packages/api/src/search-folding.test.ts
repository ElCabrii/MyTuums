import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { closeDb, db } from "./testing/runtime.js";
import { SEARCH_FOLDING } from "./search-folding.generated.js";
import { containsText as containsTextPg } from "./search-text.js";

/**
 * Every folding key the generated dictionary knows, checked on Postgres
 * for whether it finds itself. The bug this pins is folding only
 * the query in JavaScript while the column folds in SQL, which loses
 * characters whose two folds disagree.
 */

const KEYS = [...SEARCH_FOLDING.keys()];

let database: PgDatabase;

beforeAll(() => {
  database = db;
});
afterAll(async () => {
  await closeDb();
});

it("every folding key finds itself on Postgres", async () => {
  const misses: string[] = [];
  for (const key of KEYS) {
    const result = await database.execute<{ found: boolean }>(
      sql`select ${containsTextPg(sql`${key}`, key)} as found`,
    );
    if (!result.rows[0].found) misses.push(key);
  }
  console.log(`self-find misses: ${misses.length}`, misses.slice(0, 20));
  expect(misses).toEqual([]);
});
