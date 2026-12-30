import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "./testing/runtime.js";
import { selectRows } from "./testing/harness.js";
import {
  containsIndexed,
  containsPostText,
  containsText,
  matchesUsernamePrefix,
} from "./search-text.js";
import { SEARCH_TEXT_CASES } from "./search-text.cases.js";

it.each(SEARCH_TEXT_CASES)(
  "text %j with literal query %j matches %s",
  async (text, query, expected) => {
    const rows = await selectRows<{ matches: boolean; post: boolean }>(
      db,
      sql`select ${containsText(sql`${text}`, query)} as matches,
        ${containsPostText(sql`${text}`, query)} as post`,
    );
    expect(rows[0]).toEqual({ matches: expected, post: expected });
  },
);

// Without three of them the index hands over every post, which is slower than not using it.
it.each([
  ["abc", true],
  ["e\u0301e\u0301e\u0301", true],
  ["हिन्दी", true],
  ["ab", false],
  ["a\u0301\u0301", false],
  ["²³¹", false],
])("post text %j has the three letters or digits the index needs: %s", async (query, indexed) => {
  const plan = await db.execute<{ "QUERY PLAN": string }>(
    sql`explain (costs off) select 1 from post where ${containsPostText(sql`content`, query)}`,
  );
  expect(plan.rows.some((row) => row["QUERY PLAN"].includes("~~"))).toBe(indexed);
});

it.each([
  ["marie_martin", "Marie_M", true],
  ["marie_martin", "márie", true],
  ["marie_martin", "ie_ma", true],
  ["marieamartin", "ie_ma", false],
  ["marie_martin", "ma%tin", false],
  ["marie_martin", "дмитрий", false],
  ["strasse", "straße", true],
])("handle %j with query %j matches %s", async (handle, query, expected) => {
  const [row] = await selectRows<{ matches: boolean }>(
    db,
    sql`select ${containsIndexed(sql`${handle}::text`, query)} as matches`,
  );
  expect(row).toEqual({ matches: expected });
});

it("handles use a literal lowercase prefix, with no substring or wildcard expansion", async () => {
  const rows = await selectRows<{ matching: number; wildcard: number; substring: number }>(
    db,
    sql`
    select (case when ${matchesUsernamePrefix(sql`'al_user'`, "AL_")} then 1 else 0 end) as matching,
      (case when ${matchesUsernamePrefix(sql`'alice'`, "AL_")} then 1 else 0 end) as wildcard,
      (case when ${matchesUsernamePrefix(sql`'xxal_user'`, "AL_")} then 1 else 0 end) as substring`,
  );
  expect(rows[0]).toEqual({ matching: 1, wildcard: 0, substring: 0 });
});

// Both only show as slow searches. An inlinable SQL function looks free to the
// planner, which then folds every post before the ranked feeds' cheap joins.
it("keeps the fold's planner cost, and folds the bound query once", async () => {
  const definition = await db.execute(
    sql`select l.lanname, p.provolatile, p.proparallel, p.procost, p.proconfig
      from pg_proc p join pg_language l on l.oid = p.prolang
      where p.oid = 'public.mytuums_search_fold(text)'::regprocedure`,
  );
  expect(definition.rows).toEqual([
    { lanname: "plpgsql", provolatile: "i", proparallel: "s", procost: 100, proconfig: null },
  ]);

  const plan = await db.execute<{ "QUERY PLAN": string }>(
    sql`explain (costs off) select 1 from game where ${containsText(sql`name`, "zelda")}`,
  );
  expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("InitPlan");
});
