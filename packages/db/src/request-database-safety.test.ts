import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createRequestDatabase } from "./request-database.js";
import { assertLocalDatabaseUrl, pgTestAdminUrl } from "./testing/index.js";

await test("a dropped connection fails the query without crashing the process", async (t) => {
  const name = `drop_${process.pid}`;
  const request = createRequestDatabase(pgTestAdminUrl(), { applicationName: name });
  t.after(() => request.close().catch(() => {}));
  const { db } = request;
  await db.execute(sql`select 1`);
  const admin = new pg.Client({ connectionString: pgTestAdminUrl() });
  await admin.connect();
  await admin.query(
    "select pg_terminate_backend(pid) from pg_stat_activity where application_name = $1",
    [name],
  );
  await admin.end();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(db.execute(sql`select 1`));
  await request.close();
});

await test("a closed request cannot open a new connection", async (t) => {
  for (const used of [true, false]) {
    const request = createRequestDatabase(pgTestAdminUrl());
    t.after(() => request.close().catch(() => {}));
    if (used) await request.db.execute(sql`select 1`);
    await request.close();
    await request.close();
    await assert.rejects(request.db.execute(sql`select 1`), (error: Error) =>
      /already closed/.test(String(error.cause)),
    );
  }
});

await test("a test URL cannot name another host in its query", () => {
  for (const url of [
    "postgres://u:p@localhost/postgres?host=db.example.com",
    "postgres://u:p@127.0.0.1/postgres?port=1",
    "postgres://u:p@db.example.com/postgres",
  ])
    assert.throws(() => assertLocalDatabaseUrl(url), /refusing/);
  assert.doesNotThrow(() => assertLocalDatabaseUrl("postgres://u:p@127.0.0.1:55432/postgres"));
});
