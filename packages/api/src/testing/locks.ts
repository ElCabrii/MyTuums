import type { PgTestDatabase } from "@my-tuums/db/testing";

/** Resolves once this many statements of the pool's database wait for a lock. */
export async function waitForBlocked(
  pool: Pick<PgTestDatabase["pool"], "query">,
  count = 1,
): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const { rows } = await pool.query(
      "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
    );
    if (rows.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("nothing waited");
}
