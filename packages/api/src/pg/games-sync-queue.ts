import { createPgDatabase, createPgPool, type PgDatabase } from "@my-tuums/db/pg";
import { ask } from "@my-tuums/db/pg-tool-confirm";
import {
  assertToolTarget,
  confirmTargetWrite,
  readPgEnvironments,
  resolvePgTarget,
  targetConfirmation,
  targetLabel,
  PgTargetError,
  type PgTarget,
} from "@my-tuums/db/pg-target";
import type { MaintenanceEnvironment } from "@my-tuums/db/maintenance-environment";
import { jobIntentInsert } from "./jobs.js";

/** Queue one game-sync obligation using the database clock, as the pg Workflow expects. */
export async function queueGamesSyncPg(
  options: {
    target?: PgTarget;
    /** Which recorded environment the target must belong to. */
    environment?: MaintenanceEnvironment;
    confirm?: (question: string) => Promise<string>;
    log?: (line: string) => void;
  } = {},
): Promise<string> {
  const target = options.target ?? resolvePgTarget();
  const environment = options.environment ?? "local";
  const checked = environment === "local" ? "development" : environment;
  const record = assertToolTarget(checked, target, readPgEnvironments());
  const log = options.log ?? console.log;
  log(`Database: ${targetLabel(target)}`);
  await confirmTargetWrite(
    target,
    options.confirm ?? ask,
    targetConfirmation(checked, target, record),
  );
  const pool = createPgPool(target.url);
  const db: PgDatabase = createPgDatabase(pool);
  try {
    const result = await pool.query<{ scheduled_at: number }>(
      "select (extract(epoch from date_trunc('milliseconds', clock_timestamp())) * 1000)::bigint as scheduled_at",
    );
    const scheduledAt = Number(result.rows[0]?.scheduled_at);
    if (!Number.isSafeInteger(scheduledAt))
      throw new PgTargetError("The database clock was unreadable.");
    const id = `games-${scheduledAt}`;
    await jobIntentInsert(db, { id, kind: "game-sync", entityId: id });
    log(`Queued ${id}. Queued does not mean completed.`);
    return id;
  } finally {
    await pool.end();
  }
}
