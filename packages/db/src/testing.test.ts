import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createPgTestDatabase, dropStalePgTestDatabases } from "./testing/index.js";

// Wave 5E: `pnpm db:test:setup` in one worktree force-dropped the databases another one was using.
void test("setup drops the leftovers of its own checkout and no other database", async () => {
  const run = randomUUID().slice(0, 8);
  const leftover = await createPgTestDatabase(`mytuums_${run}a_x_test`);
  const live = await createPgTestDatabase(`mytuums_${run}b_x_test`);
  try {
    await live.pool.query("select 1");
    await dropStalePgTestDatabases(`mytuums_${run}a_`);
    const { rows } = await live.pool.query<{ datname: string }>(
      "select datname from pg_database where starts_with(datname, $1)",
      [`mytuums_${run}`],
    );
    assert.deepEqual(rows, [{ datname: live.name }]);
  } finally {
    await leftover.drop();
    await live.drop();
  }
});
