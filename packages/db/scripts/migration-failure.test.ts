import assert from "node:assert/strict";
import { test } from "node:test";
import { MigrationFailedError } from "../src/migrate.js";
import { describeMigrationFailure } from "./migration-failure.js";

// Every field the driver might fill: only the tag and a database code may escape.
const secrets = {
  message: "INSERT INTO user (email) VALUES ('a@example.com'); params: [1,'hunter2']",
  code: "sk_live_not_a_database_code",
  cause: {
    message: "D1_ERROR near account 734f3b84571b1967e6940140a0b7d75f token abc123",
    code: "SQLITE_CONSTRAINT_UNIQUE",
  },
} as const;

await test("a migration failure prints its file and database code only", () => {
  assert.equal(
    describeMigrationFailure(new MigrationFailedError("0017_fantastic_mentor", secrets)),
    "Migration 0017_fantastic_mentor.sql failed (SQLITE_CONSTRAINT_UNIQUE).",
  );
});

await test("a D1 message contributes only its trailing code", () => {
  const error = new MigrationFailedError("0009_special_shiva", {
    message:
      "D1_ERROR: no such table: user; params: [1,'hunter2'] near account 734f3b84571b1967e6940140a0b7d75f: SQLITE_ERROR",
    cause: new Error("table first already exists at offset 13: SQLITE_ERROR"),
  });
  assert.equal(
    describeMigrationFailure(error),
    "Migration 0009_special_shiva.sql failed (SQLITE_ERROR).",
  );
});

await test("a code that does not look like one is never printed", () => {
  const error = new MigrationFailedError("0018_charming_barracuda", {
    code: "sk_live_not_a_database_code",
    cake: "hunter2",
  });
  assert.equal(describeMigrationFailure(error), "Migration 0018_charming_barracuda.sql failed.");
});

await test("an unsafe file name is never printed", () => {
  const error = new MigrationFailedError("../../secrets/token", { code: "SQLITE_ERROR" });
  assert.equal(describeMigrationFailure(error), undefined);
});

await test("a failure before a migration runs prints nothing extra", () => {
  assert.equal(describeMigrationFailure(new Error("password=hunter2")), undefined);
});
