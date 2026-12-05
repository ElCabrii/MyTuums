import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseUrlError, readDatabaseUrl } from "./database-url.js";

void test("a missing, non-postgres or hostless URL is refused", () => {
  for (const env of [
    {},
    { DATABASE_URL: "mysql://user:pass@db.example.test/mytuums" },
    { DATABASE_URL: "postgres://" },
    { DATABASE_URL: "postgres://user:pass@/mytuums" },
    { DATABASE_URL: "not a url" },
  ]) {
    assert.throws(() => readDatabaseUrl(env), DatabaseUrlError);
  }
});

void test("a hosted database must use TLS on the pooled port", () => {
  const pooled = "postgres://user:pass@db.example.test:6432/mytuums";
  assert.throws(() => readDatabaseUrl({ DATABASE_URL: pooled }), DatabaseUrlError);
  assert.throws(
    () => readDatabaseUrl({ DATABASE_URL: `${pooled}?sslmode=disable` }),
    DatabaseUrlError,
  );
  assert.throws(
    () =>
      readDatabaseUrl({
        DATABASE_URL: "postgres://user:pass@db.example.test:5432/mytuums?sslmode=require",
      }),
    DatabaseUrlError,
  );
  // No port means the direct 5432 default.
  assert.throws(
    () =>
      readDatabaseUrl({
        DATABASE_URL: "postgres://user:pass@db.example.test/mytuums?sslmode=require",
      }),
    DatabaseUrlError,
  );
  assert.equal(
    readDatabaseUrl({ DATABASE_URL: `${pooled}?sslmode=require` }),
    `${pooled}?sslmode=require`,
  );
  assert.equal(
    readDatabaseUrl({ DATABASE_URL: `${pooled}?sslmode=verify-full` }),
    `${pooled}?sslmode=verify-full`,
  );
});

void test("a loopback URL is used as-is for dev and tests", () => {
  for (const url of [
    "postgres://user:pass@127.0.0.1:55436/mytuums_test",
    "postgres://user:pass@localhost:5432/mytuums_test",
    "postgres://user:pass@[::1]:5432/mytuums_test",
  ]) {
    assert.equal(readDatabaseUrl({ DATABASE_URL: url }), url);
  }
});
