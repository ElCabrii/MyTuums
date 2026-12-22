import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { z } from "zod";

const folder = new URL("../drizzle-pg/", import.meta.url);
const { entries } = z
  .object({ entries: z.array(z.object({ idx: z.number(), when: z.number(), tag: z.string() })) })
  .parse(JSON.parse(readFileSync(new URL("meta/_journal.json", folder), "utf8")));

// Drizzle silently skips a migration dated before the last applied one, or one
// the journal does not list: two branches that each add a migration cause both.
await test("migrations are numbered in a row, each dated after the one before, none left out", () => {
  entries.forEach((entry, index) => {
    assert.equal(entry.idx, index);
    assert.ok(entry.tag.startsWith(`${String(index).padStart(4, "0")}_`), entry.tag);
    assert.ok(
      index === 0 || entry.when > entries[index - 1].when,
      `${entry.tag} is dated too early`,
    );
  });
  assert.deepEqual(
    readdirSync(folder)
      .filter((file) => file.endsWith(".sql"))
      .sort(),
    entries.map((entry) => `${entry.tag}.sql`),
  );
});
