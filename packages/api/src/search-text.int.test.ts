import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "./testing/runtime.js";
import { containsText, matchesUsernamePrefix } from "./search-text.js";
import { SEARCH_TEXT_CASES } from "./search-text.cases.js";

it.each(SEARCH_TEXT_CASES)(
  "D1 text %j with literal query %j matches %s",
  async (text, query, expected) => {
    const rows = await db.all<{ matches: number }>(
      sql`select ${containsText(sql`${text}`, query)} as matches`,
    );
    expect(Boolean(rows[0].matches)).toBe(expected);
  },
);

it("handles use a literal lowercase prefix, with no substring or wildcard expansion", async () => {
  const rows = await db.all<{ matching: number; wildcard: number; substring: number }>(sql`
    select (${matchesUsernamePrefix(sql`'al_user'`, "AL_")}) as matching,
      (${matchesUsernamePrefix(sql`'alice'`, "AL_")}) as wildcard, (${matchesUsernamePrefix(sql`'xxal_user'`, "AL_")}) as substring`);
  expect(rows[0]).toEqual({ matching: 1, wildcard: 0, substring: 0 });
});
