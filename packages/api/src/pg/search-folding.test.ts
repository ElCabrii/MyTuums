import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createPgDatabase, type PgDatabase } from "@my-tuums/db/pg";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/pg/testing";
import { closeDb, db as d1 } from "../testing/runtime.js";
import { SEARCH_FOLDING } from "../search-folding.generated.js";
import { containsText as containsTextD1 } from "../search-text.js";
import { containsText as containsTextPg } from "./search-text.js";

/**
 * Every folding key the generated D1 dictionary knows, checked on both
 * implementations: does it find itself, does it find its folded value, and
 * does the folded value find it. The bug this pins is folding only the query
 * in JavaScript while the column folds in SQL, which loses characters whose
 * two folds disagree.
 */

const KEYS = [...SEARCH_FOLDING.keys()];

function foldedOf(key: string): string {
  return (
    SEARCH_FOLDING.get(key) ?? key.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  ).toLowerCase();
}

let pg: PgTestDatabase;
let database: PgDatabase;

beforeAll(async () => {
  pg = await createPgTestDatabase();
  database = createPgDatabase(pg.pool);
});
afterAll(async () => {
  await pg.drop();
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

it("answers every key the same way as D1, in both directions", async () => {
  const differences: {
    key: string;
    folded: string;
    d1: [boolean, boolean, boolean];
    pg: [boolean, boolean, boolean];
  }[] = [];

  for (const key of KEYS) {
    const folded = foldedOf(key);
    const pgResult = await database.execute<{
      self: boolean;
      keyFindsFolded: boolean;
      foldedFindsKey: boolean;
    }>(sql`select
      ${containsTextPg(sql`${key}`, key)} as "self",
      ${containsTextPg(sql`${key}`, folded)} as "keyFindsFolded",
      ${containsTextPg(sql`${folded}`, key)} as "foldedFindsKey"`);
    const d1Result = await d1.all<{
      self: number;
      keyFindsFolded: number;
      foldedFindsKey: number;
    }>(sql`select
      ${containsTextD1(sql`${key}`, key)} as "self",
      ${containsTextD1(sql`${key}`, folded)} as "keyFindsFolded",
      ${containsTextD1(sql`${folded}`, key)} as "foldedFindsKey"`);

    const pgRow = pgResult.rows[0];
    const d1Row = d1Result[0];
    const pgValues: [boolean, boolean, boolean] = [
      pgRow.self,
      pgRow.keyFindsFolded,
      pgRow.foldedFindsKey,
    ];
    const d1Values: [boolean, boolean, boolean] = [
      Boolean(d1Row.self),
      Boolean(d1Row.keyFindsFolded),
      Boolean(d1Row.foldedFindsKey),
    ];
    if (pgValues.some((value, index) => value !== d1Values[index])) {
      differences.push({ key, folded, d1: d1Values, pg: pgValues });
    }
  }

  console.log(
    `search differences: ${differences.length} of ${KEYS.length}`,
    differences.slice(0, 20),
  );
  expect(differences).toEqual([]);
});
