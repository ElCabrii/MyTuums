import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { applyAppGrants } from "./grants.js";
import { createPgAppRole, createPgTestDatabase } from "./testing/index.js";

void test("the app login keeps CONNECT, and only that, once PUBLIC loses it", async () => {
  const database = await createPgTestDatabase();
  const app = await createPgAppRole(database);
  const outsider = `mytuums_out_${randomUUID().slice(0, 8)}`;
  const client = await database.connect();
  try {
    await client.query(`revoke all on database "${database.name}" from public`);
    await applyAppGrants(client, { appRole: app.role });

    const { rows } = await client.query<{ privilege: string }>(
      `select acl.privilege_type as privilege from pg_database, aclexplode(datacl) as acl
       where datname = current_database() and acl.grantee = $1::regrole`,
      [app.role],
    );
    assert.deepEqual(rows, [{ privilege: "CONNECT" }]);
    const login = new pg.Client({ connectionString: app.url });
    await login.connect();
    await login.query('select count(*) from "user"');
    await login.end();

    // Run by a login that may not grant CONNECT, Postgres only warns: the check must refuse.
    await client.query(`create role ${outsider} nologin`);
    await client.query(`grant create on database "${database.name}" to ${outsider}`);
    await client.query(`revoke connect on database "${database.name}" from ${app.role}`);
    await client.query(`set role ${outsider}`);
    await assert.rejects(applyAppGrants(client, { appRole: app.role }), /must grant CONNECT/);
    await client.query("reset role");
  } finally {
    client.release();
    await database.drop();
    await app.drop();
  }
});
