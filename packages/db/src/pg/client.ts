import pg from "pg";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "./schema/index.js";

/**
 * Postgres `count(*)` is bigint, and node-postgres hands bigint back as a
 * string. Parse int8 as a JavaScript number in this one place so no caller has
 * to remember (docs/postgres-design.md: "Turn counts into numbers in one
 * place"). Counts are far below 2^53, so nothing is lost.
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

export type PgDatabase = NodePgDatabase<typeof schema>;
export type PgPoolClient = pg.PoolClient;

/** A database handle over an explicit pool; importing this module opens nothing. */
export function createPgDatabase(pool: pg.Pool): PgDatabase {
  return drizzle(pool, { schema });
}

export function createPgPool(connectionString: string): pg.Pool {
  const pool = new pg.Pool({ connectionString });
  // An idle connection that drops emits "error" on the pool; queries still reject.
  pool.on("error", () => {});
  return pool;
}

/** One round trip for the health probe; a failed query is the failure answer. */
export async function pingDb(db: PgDatabase): Promise<void> {
  await db.execute(sql`select 1`);
}
