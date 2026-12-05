import { parseArgs } from "node:util";
import { ask } from "./pg-confirm.js";
import { PG_TOOL_ENVIRONMENTS, type PgToolEnvironment } from "./pg-target.js";
import { CopyError, copyD1ToPg } from "../src/pg/copy/index.js";

/**
 * Copy a local D1 (SQLite) export into Postgres for the switch (plan 003,
 * Prepare step 5).
 *
 *   sqlite3 /tmp/d1.sqlite < wrangler-d1-export.sql
 *   DATABASE_URL=postgres://… pnpm db:copy:pg /tmp/d1.sqlite [--resume]
 *
 * The source is opened read-only. The target must be freshly migrated and
 * empty unless `--resume` continues an interrupted run. The operator types the
 * target host back; the URL is never printed.
 */

function usage(): string {
  return "Usage: pnpm db:copy:pg <d1.sqlite> --environment=preview|production|development|test [--resume]";
}

async function run(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: {
      resume: { type: "boolean", default: false },
      environment: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) {
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  const environment = values.environment;
  if (!environment || !(PG_TOOL_ENVIRONMENTS as readonly string[]).includes(environment)) {
    console.error(usage());
    process.exitCode = 1;
    return;
  }
  await copyD1ToPg({
    sourcePath: positionals[0],
    databaseUrl: process.env.DATABASE_URL ?? "",
    environment: environment as PgToolEnvironment,
    resume: values.resume,
    confirm: ask,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await run();
  } catch (error) {
    if (error instanceof CopyError) {
      console.error(error.message);
      for (const line of error.details) console.error(`  ${line}`);
    } else {
      console.error(
        "The copy stopped on an unexpected error. Rerun with --resume after checking the target; no URL or row values are printed.",
      );
    }
    process.exitCode = 1;
  }
}
