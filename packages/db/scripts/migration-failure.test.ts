import assert from "node:assert/strict";
import { test } from "node:test";
import { migrationFailureCode } from "./migration-failure.js";

await test("only a SQLite code leaves a migration error", () => {
  const cause = new Error("D1_ERROR: UNIQUE failed near hunter2: SQLITE_CONSTRAINT");
  assert.equal(
    migrationFailureCode(new Error("Failed query: insert\nparams: SECRET123", { cause })),
    "SQLITE_CONSTRAINT",
  );
});

await test("private text that looks like a code is never printed", () => {
  for (const error of [
    new Error("Failed query: insert\nparams: SECRET123"),
    new Error("token: ABC_123", { cause: new Error("password: HUNTER2") }),
    Object.assign(new Error("x"), { code: "SECRET_TOKEN" }),
    "SQLITE_ERROR",
    undefined,
  ])
    assert.equal(migrationFailureCode(error), undefined);
});
