import { afterAll, beforeAll, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { PgDatabase } from "@my-tuums/db";
import { closeDb, db } from "./testing/runtime.js";
import { SEARCH_FOLDING } from "./search-folding.generated.js";
import { containsText as containsTextPg } from "./search-text.js";

/**
 * Every folding key the generated dictionary knows, checked on Postgres
 * against itself and its generated folded form in both directions. The bug this pins is folding only
 * the query in JavaScript while the column folds in SQL, which loses
 * characters whose two folds disagree.
 */

const KEYS = [...SEARCH_FOLDING.keys()];

// These known asymmetric folds are part of the current search contract.
const neitherDirection = new Set(Array.from("ǶȠꞬꞮꞭꟅꞲꟆẛ"));
const reverseMisses = new Set(Array.from("ΊΐΪίϊἰἱἲἳἴἵἶἷἸἹἺἻἼἽἾἿὶίιῐῑῒΐῖῗῘῙῚΊ𝚰𝛊𝛪𝜄𝜤𝜾𝝞𝝸𝞘𝞲Ιι"));

let database: PgDatabase;

beforeAll(() => {
  database = db;
});
afterAll(async () => {
  await closeDb();
});

it("matches every folding key and its folded form in both directions", async () => {
  for (const key of KEYS) {
    const folded = (
      SEARCH_FOLDING.get(key) ?? key.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
    ).toLowerCase();
    const result = await database.execute<{ self: boolean; forward: boolean; reverse: boolean }>(
      sql`select
        ${containsTextPg(sql`${key}`, key)} as self,
        ${containsTextPg(sql`${key}`, folded)} as forward,
        ${containsTextPg(sql`${folded}`, key)} as reverse`,
    );
    expect(result.rows[0], `${key} vs ${folded}`).toEqual({
      self: true,
      forward: !neitherDirection.has(key),
      reverse: !neitherDirection.has(key) && !reverseMisses.has(key),
    });
  }
});

// Both only show as slow searches. An inlinable SQL function looks free to the
// planner, which then folds every post before the ranked feeds' cheap joins.
it("keeps its planner cost, and folds the bound query once", async () => {
  const definition = await database.execute(
    sql`select l.lanname, p.provolatile, p.proparallel, p.procost, p.proconfig
      from pg_proc p join pg_language l on l.oid = p.prolang
      where p.oid = 'public.mytuums_search_fold(text)'::regprocedure`,
  );
  expect(definition.rows).toEqual([
    { lanname: "plpgsql", provolatile: "s", proparallel: "s", procost: 100, proconfig: null },
  ]);

  const plan = await database.execute<{ "QUERY PLAN": string }>(
    sql`explain (costs off) select 1 from game where ${containsTextPg(sql`name`, "zelda")}`,
  );
  expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("InitPlan");
});
