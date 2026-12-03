import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { runPgMigrations } from "../src/pg/migrate.js";
import { ask } from "./pg-confirm.js";
import { resolvePgTarget, PgTargetError } from "./pg-target.js";

/**
 * A local recovery rehearsal: migrate a source `_test` database, seed the
 * same synthetic world as the D1 rehearsal, copy every public table into a
 * freshly migrated target, compare it, re-run migrations, then exercise the
 * handle, cascade, favorite-count and cleanup triggers. Only loopback
 * databases ending in `_test` are created or dropped.
 */

const migrationsFolder = fileURLToPath(new URL("../drizzle-pg", import.meta.url));

type Cell = string | number | boolean | Date | null | Cell[] | { [key: string]: Cell };

interface Table {
  name: string;
  columns: { name: string; identity: boolean }[];
  hasIdentity: boolean;
}

async function tables(client: pg.Client): Promise<Table[]> {
  const list = await client.query<{ table_name: string }>(
    `select table_name from information_schema.tables
     where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
  );
  const result: Table[] = [];
  for (const { table_name } of list.rows) {
    const columns = await client.query<{ column_name: string; is_identity: string }>(
      `select column_name, is_identity from information_schema.columns
       where table_schema = 'public' and table_name = $1 order by ordinal_position`,
      [table_name],
    );
    const mapped = columns.rows.map((row) => ({
      name: row.column_name,
      identity: row.is_identity === "YES",
    }));
    result.push({
      name: table_name,
      columns: mapped,
      hasIdentity: mapped.some((column) => column.identity),
    });
  }
  return result;
}

async function snapshot(client: pg.Client): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const table of await tables(client)) {
    const rows = await client.query(`select * from "${table.name}"`);
    result[table.name] = rows.rows.map((row) => JSON.stringify(row)).sort();
  }
  return result;
}

async function copyAll(source: pg.Client, target: pg.Client): Promise<number> {
  let copied = 0;
  for (const table of await tables(source)) {
    const rows = await source.query<Record<string, Cell>>(`select * from "${table.name}"`);
    if (rows.rows.length === 0) continue;
    const columns = table.columns.map((column) => `"${column.name}"`).join(", ");
    const placeholders = table.columns.map((_, index) => `$${index + 1}`).join(", ");
    const override = table.hasIdentity ? "overriding system value " : "";
    await target.query("begin");
    try {
      for (const row of rows.rows) {
        await target.query(
          `insert into "${table.name}" (${columns}) ${override}values (${placeholders})`,
          table.columns.map((column) => row[column.name]),
        );
        copied += 1;
      }
      await target.query("commit");
    } catch (error) {
      await target.query("rollback");
      throw error;
    }
  }
  for (const table of await tables(target)) {
    for (const column of table.columns.filter((entry) => entry.identity)) {
      await target.query(
        `select setval(pg_get_serial_sequence($1, $2),
          coalesce((select max("${column.name}") from "${table.name}"), 1), true)`,
        [`public.${table.name}`, column.name],
      );
    }
  }
  return copied;
}

export interface RecoverySummary {
  status: "passed";
  tables: number;
  rows: number;
  checks: string[];
}

export async function rehearseRecoveryPg(
  options: {
    adminUrl?: string;
    confirm?: (question: string) => Promise<string>;
    log?: (line: string) => void;
  } = {},
): Promise<RecoverySummary> {
  const log = options.log ?? console.log;
  const adminUrl = options.adminUrl ?? process.env.DATABASE_URL;
  if (!adminUrl) throw new PgTargetError("Set DATABASE_URL to a local Postgres admin address.");
  const target = resolvePgTarget({ DATABASE_URL: adminUrl });
  const parsed = new URL(adminUrl);
  if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname))
    throw new PgTargetError("The recovery rehearsal only runs against loopback Postgres.");
  const answer = await (options.confirm ?? ask)(
    `Create and drop local recovery databases on ${target.host}? Type the host "${target.host}" to confirm: `,
  );
  if (answer.trim() !== target.host)
    throw new PgTargetError("Confirmation did not match the database host; nothing was done.");

  const suffix = randomUUID().replaceAll("-", "");
  const sourceName = `mytuums_recover_src_${suffix}_test`;
  const targetName = `mytuums_recover_dst_${suffix}_test`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  const urlFor = (name: string) => {
    const url = new URL(adminUrl);
    url.pathname = `/${name}`;
    return url.toString();
  };
  try {
    for (const name of [sourceName, targetName])
      await admin.query(
        `CREATE DATABASE "${name}" LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' TEMPLATE template0`,
      );

    const source = new pg.Client({ connectionString: urlFor(sourceName) });
    const targetDb = new pg.Client({ connectionString: urlFor(targetName) });
    await source.connect();
    await targetDb.connect();
    try {
      log(`Applying committed migrations to ${sourceName}.`);
      const sourcePool = new pg.Pool({ connectionString: urlFor(sourceName) });
      try {
        await runPgMigrations(sourcePool, migrationsFolder);
      } finally {
        await sourcePool.end();
      }
      await source.query(`
        insert into "user" (id, name, email, email_verified, username, image)
        values ('recovery-user', 'Recovery Test', 'recovery@example.test', true, 'ReCoVeRy',
          '/media/games/recovery.webp');
        insert into game (igdb_id, slug, hashtag_key, name, cover_media_path)
        values (42, 'recovery-game', 'recoverygame', 'Recovery Game', '/media/games/recovery.webp');
        insert into game_favorite (game_id, user_id) values (42, 'recovery-user');
        insert into post (id, author_id, content)
        values ('recovery-post', 'recovery-user', 'Synthetic recovery text: apostrophe '' newline
Unicode 🌍');
        insert into job_intent (id, kind, entity_id)
        values ('recovery-job', 'maintenance', 'recovery-maintenance');`);
      const before = await snapshot(source);
      assert.equal(
        (
          await source.query<{ favorite_count: number }>(
            "select favorite_count from game where igdb_id = 42",
          )
        ).rows[0].favorite_count,
        1,
      );

      log(`Applying committed migrations to ${targetName} and copying every table.`);
      const targetPool = new pg.Pool({ connectionString: urlFor(targetName) });
      try {
        await runPgMigrations(targetPool, migrationsFolder);
      } finally {
        await targetPool.end();
      }
      await targetDb.query("set session_replication_role = replica");
      const rows = await copyAll(source, targetDb);
      await targetDb.query("set session_replication_role = origin");
      assert.deepEqual(await snapshot(targetDb), before);

      const rerun = new pg.Pool({ connectionString: urlFor(targetName) });
      try {
        await runPgMigrations(rerun, migrationsFolder);
      } finally {
        await rerun.end();
      }
      assert.deepEqual(await snapshot(targetDb), before);

      await targetDb.query(`update "user" set username = 'ReStOrEd' where id = 'recovery-user'`);
      assert.deepEqual(
        (
          await targetDb.query(
            `select username, display_username from "user" where id = 'recovery-user'`,
          )
        ).rows[0],
        { username: "restored", display_username: "restored" },
      );
      await targetDb.query(`delete from "user" where id = 'recovery-user'`);
      assert.equal(
        (await targetDb.query<{ n: number }>("select count(*)::int as n from post")).rows[0].n,
        0,
      );
      assert.equal(
        (
          await targetDb.query<{ favorite_count: number }>(
            "select favorite_count from game where igdb_id = 42",
          )
        ).rows[0].favorite_count,
        0,
      );
      await targetDb.query("update game set cover_media_path = null where igdb_id = 42");
      const cleanup = await targetDb.query<{ paths: string[] }>(
        "select paths from media_intent where scope = 'catalog' and kind = 'cleanup'",
      );
      assert.deepEqual(cleanup.rows[0]?.paths, ["/media/games/recovery.webp"]);
      await targetDb.query("delete from game where igdb_id = 42");

      return {
        status: "passed",
        tables: Object.keys(before).length,
        rows,
        checks: [
          "schema and data round trip",
          "migration rerun is a no-op",
          "handle trigger",
          "account deletion cascade",
          "favorite counts",
          "orphan cleanup trigger",
        ],
      };
    } finally {
      await source.end();
      await targetDb.end();
    }
  } finally {
    for (const name of [sourceName, targetName])
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const summary = await rehearseRecoveryPg();
    console.log(JSON.stringify(summary));
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Local Postgres recovery rehearsal failed. No remote database was used.",
    );
    process.exitCode = 1;
  }
}
