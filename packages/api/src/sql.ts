import { sql, type AnyColumn, type SQL } from "drizzle-orm";

/** Bind a text ID set once. Postgres takes the array directly (`= any($1)`). */
export function textIn(column: AnyColumn<{ data: string }>, values: readonly string[]) {
  return sql`${column} = any(${sql.param(values)})`;
}

/** Postgres cannot store NUL; clean IGDB/provider text at the write boundary. */
export function stripNul(value: string): string;
export function stripNul(value: null): null;
export function stripNul(value: string | null): string | null;
export function stripNul(value: string | null): string | null {
  return value === null ? null : value.replaceAll("\u0000", "");
}

/** The one parameterized raw-statement runner, mirroring `../sql.ts`. */
export function runSql<T = unknown>(
  executor: { execute: (fragment: SQL) => Promise<{ rows: T[] }> },
  fragment: SQL,
): Promise<T[]> {
  return executor.execute(fragment).then((result) => result.rows);
}
