import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { z } from "zod";
import { runPgMigrate } from "./migrate.js";

/** Drizzle sends `{ text }`, the runner itself a string. */
const statementSchema = z.union([
  z.string(),
  z.object({ text: z.string() }).transform((q) => q.text),
]);

/** Runs the committed migrations against a stand-in connection. */
function migrate(t: TestContext, answer: (statement: string) => Promise<{ rows: never[] }>) {
  t.mock.method(pg.Client.prototype, "connect", () => Promise.resolve());
  t.mock.method(pg.Client.prototype, "end", () => Promise.resolve());
  t.mock.method(pg.Client.prototype, "query", (query: z.input<typeof statementSchema>) =>
    answer(statementSchema.parse(query)),
  );
  const host = "127.0.0.1";
  return runPgMigrate({
    target: { url: `postgres://${host}/x_test`, host, database: "x_test", direct: true },
    environment: "test",
    confirm: () => Promise.resolve(host),
    log: () => {},
  });
}

// Wave 5E: DDL waiting behind a long query made every later query on that table wait as well.
await test("migrations give up on a blocked table, but still wait for another run", async (t) => {
  const sent: string[] = [];
  await migrate(t, (statement) => {
    sent.push(statement);
    return Promise.resolve({ rows: [] });
  });
  const first = (pattern: RegExp) => sent.findIndex((statement) => pattern.test(statement));
  const limit = first(/^set lock_timeout = '10s'$/i);
  // Set any earlier, it would also cut short the wait for the run that holds this lock.
  assert.equal(limit, first(/pg_advisory_lock/) + 1);
  // Under that lock as well: until then another run can still change what this one reads.
  const ledger = first(/to_regclass/);
  assert.ok(limit < ledger && ledger < first(/create|alter|drop/i));
});

await test("a migration that gave up says why and that nothing was applied", async (t) => {
  const blocked = Object.assign(new Error("canceling statement due to lock timeout"), {
    code: "55P03",
  });
  const migration = migrate(t, (statement) =>
    /alter table/i.test(statement) ? Promise.reject(blocked) : Promise.resolve({ rows: [] }),
  );
  await assert.rejects(migration, /waited 10s for a table .* No migration was applied/);
});
