import assert from "node:assert/strict";
import { test } from "node:test";
import { assertHostedTarget, readPgEnvironments, resolvePgTarget } from "./target.js";

await test("hosted tools open only Core's database, never another one on the same branch", () => {
  const environments = readPgEnvironments();
  for (const environment of ["preview", "production"] as const) {
    const record = environments[environment];
    const check = (database: string) => {
      const url = `postgres://owner.${record.branch}:do-not-print@${record.host}/${database}?sslmode=require`;
      assertHostedTarget(environment, resolvePgTarget({ DATABASE_URL: url }), record);
    };
    assert.doesNotThrow(() => check("postgres"));
    for (const other of ["mytuums_gaming", "Postgres", "postgres_old", "postgres%2F"]) {
      assert.throws(
        () => check(other),
        (error: Error) =>
          /postgres database/.test(error.message) && !error.message.includes("do-not-print"),
        other,
      );
    }
  }
});
