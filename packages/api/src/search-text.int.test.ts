import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "./testing/runtime.js";
import { selectRows } from "./testing/harness.js";
import { containsText, matchesUsernamePrefix } from "./search-text.js";
import { SEARCH_TEXT_CASES } from "./search-text.cases.js";

it.each(SEARCH_TEXT_CASES)(
  "D1 text %j with literal query %j matches %s",
  async (text, query, expected) => {
    const rows = await selectRows<{ matches: number }>(
      db,
      sql`select ${containsText(sql`${text}`, query)} as matches`,
    );
    expect(Boolean(rows[0].matches)).toBe(expected);
  },
);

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
