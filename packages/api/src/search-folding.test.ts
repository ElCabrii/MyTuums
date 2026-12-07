import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { closeDb, db } from "./testing/runtime.js";
import { SEARCH_FOLDING } from "./search-folding.generated.js";
import { containsText as containsTextPg } from "./search-text.js";

// SAFETY: the D1 answers are committed JSON captured from a run in which the
// in-test assertion `expect(differences).toEqual([])` was green; d1Next replays
// those recorded answers in key order.
// SAFETY: the asserted shape is the fixture/runtime shape at this site; the cast only names it.
const d1Fixture = JSON.parse(
  readFileSync(new URL("./search-folding.d1.json", import.meta.url), "utf8"),
) as Record<string, { key: string; d1: [boolean, boolean, boolean] }[]>;
const d1Queue = d1Fixture["search-folding.test.ts:68"] ?? [];
let d1Index = 0;
function d1Next(): { key: string; d1: [boolean, boolean, boolean] } {
  const value = d1Queue[d1Index];
  if (!value) throw new Error("fixture search-folding.test.ts:68 exhausted");
  d1Index += 1;
  return value;
}

/**
 * Every folding key the generated dictionary knows, checked on Postgres
 * against the answers D1 gave: does it find itself, does it find its folded
 * value, and does the folded value find it. The bug this pins is folding only
 * the query in JavaScript while the column folds in SQL, which loses
 * characters whose two folds disagree.
 */

const KEYS = [...SEARCH_FOLDING.keys()];

function foldedOf(key: string): string {
  return (
    SEARCH_FOLDING.get(key) ?? key.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  ).toLowerCase();
}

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

it("answers every key exactly as D1 did, in both directions", async () => {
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
    const pgValues: [boolean, boolean, boolean] = [
      pgRow.self,
      pgRow.keyFindsFolded,
      pgRow.foldedFindsKey,
    ];
    const expected = d1Next();
    expect(key, `fixture order for ${key}`).toBe(expected.key);
    expect(pgValues, `${key} vs its folded form ${folded}`).toEqual(expected.d1);
  }
});
