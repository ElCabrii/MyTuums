import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";
import { createDatabase } from "../src/index.js";
import { MigrationFailedError, runMigrations } from "../src/migrate.js";
import { describeMigrationFailure } from "./migration-failure.js";

/** A two-file migration set whose second file repeats the first table. */
async function failingMigrationFolder() {
  const folder = await mkdtemp(join(tmpdir(), "mytuums-migration-failure-"));
  await mkdir(join(folder, "meta"));
  await writeFile(join(folder, "0000_first.sql"), "CREATE TABLE first (id text primary key)");
  await writeFile(join(folder, "0001_broken.sql"), "CREATE TABLE first (id text primary key)");
  await writeFile(
    join(folder, "meta/_journal.json"),
    JSON.stringify({
      version: "7",
      dialect: "sqlite",
      entries: [
        { idx: 0, version: "6", when: 1000, tag: "0000_first", breakpoints: true },
        { idx: 1, version: "6", when: 2000, tag: "0001_broken", breakpoints: true },
      ],
    }),
  );
  return folder;
}

await test("a failed migration names its file and stops the later ones", async () => {
  const folder = await failingMigrationFolder();
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: "database-test",
          type: "worker",
          compatibilityDate: "2026-09-10",
          manifest: {
            mainModule: "index.js",
            modules: {
              "index.js": {
                type: "esm",
                contents:
                  "export default { fetch() { return new Response(null, { status: 404 }); } };",
              },
            },
          },
          env: { DB: { type: "d1", id: `mytuums_${crypto.randomUUID()}_test` } },
        },
      },
    ],
  });
  try {
    const db = createDatabase(await runtime.getD1Database("DB", "database-test"));
    const error = await runMigrations(db, folder).then(
      () => assert.fail("the broken migration must fail"),
      (cause: unknown) => cause,
    );
    assert.ok(error instanceof MigrationFailedError);
    assert.equal(error.tag, "0001_broken");
    assert.equal(
      describeMigrationFailure(error),
      "Migration 0001_broken.sql failed (SQLITE_ERROR).",
    );
    // The first file stays applied, so a retry resumes at the broken one.
    const applied = await db.$client
      .prepare('SELECT count(*) AS count FROM "__drizzle_migrations"')
      .first<{ count: number }>();
    assert.equal(applied?.count, 1);
  } finally {
    await runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});
