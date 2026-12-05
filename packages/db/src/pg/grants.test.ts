import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import pg from "pg";
import {
  createPgAppRole,
  createPgTestDatabase,
  type PgAppRole,
  type PgTestDatabase,
} from "./testing.js";

let database: PgTestDatabase;
const roles: PgAppRole[] = [];
before(async () => {
  database = await createPgTestDatabase();
});
after(async () => {
  // The database owns the grants, so it must go before the role can.
  await database.drop();
  for (const role of roles) await role.drop();
});

void test("the app role carries a server-side statement and idle-in-transaction timeout", async () => {
  const appRole = await createPgAppRole(database);
  roles.push(appRole);
  const { rows } = await database.pool.query<{ setconfig: string[] | null }>(
    `select s.setconfig from pg_db_role_setting s
     join pg_roles r on r.oid = s.setrole
     where r.rolname = $1`,
    [appRole.role],
  );
  const settings = (rows[0]?.setconfig ?? []).join(",");
  assert.ok(
    settings.includes("statement_timeout=30s"),
    `the role must carry statement_timeout=30s, got: ${settings}`,
  );
  assert.ok(
    settings.includes("idle_in_transaction_session_timeout=30s"),
    `the role must carry idle_in_transaction_session_timeout=30s, got: ${settings}`,
  );
});

void test("a query longer than 30 seconds is cut off by the server for the app role", async () => {
  const appRole = await createPgAppRole(database);
  roles.push(appRole);
  const client = new pg.Client({ connectionString: appRole.url });
  await client.connect();
  const started = Date.now();
  try {
    await assert.rejects(
      client.query("select pg_sleep(35)"),
      (error: { code?: string }) => error.code === "57014",
      "the server must cancel the statement, not let it run to 35 seconds",
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 29_000 && elapsed < 35_000, `the query ended after ${elapsed} ms`);
  } finally {
    await client.end().catch(() => {});
  }
});
