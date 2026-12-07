import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { readFileSync } from "node:fs";
const d1Fixture: Record<string, unknown[]> = JSON.parse(
  readFileSync(new URL("./search-folding.d1.json", import.meta.url), "utf8"),
);
const d1Queues = new Map<string, unknown[]>();
function d1Answer(key: string): unknown {
  let queue = d1Queues.get(key);
  if (!queue) {
    queue = d1Fixture[key] ?? [];
    d1Queues.set(key, queue);
  }
  const value = queue.shift();
  if (value === undefined) throw new Error(`fixture ${key} exhausted`);
  return value;
}

import { createPgDatabase, type PgDatabase } from "@my-tuums/db";
import { createPgTestDatabase, type PgTestDatabase } from "@my-tuums/db/testing";
import { SEARCH_FOLDING } from "./search-folding.generated.js";
import { containsText as containsTextD1 } from "./search-text.js";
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
    const pgRow = pgResult.rows[0];
    // The D1 answers for this key are frozen in search-folding.d1.json.
    // SAFETY: the cast only adapts the Postgres item union to the cache's page shape; values pass through unchanged.
    const d1Row = d1Answer(`key:${key}`) as {
      self: boolean;
      keyFindsFolded: boolean;
      foldedFindsKey: boolean;
    };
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
