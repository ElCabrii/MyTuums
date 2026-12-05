import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db/pg";
import { notification } from "@my-tuums/db/pg/schema";
import { sql } from "drizzle-orm";
import { NOTIFICATION_RETENTION_DAYS } from "../src/constants.js";
import {
  pruneExpiredNotifications,
  withinNotificationRetention,
} from "../src/pg/notification-retention.js";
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
import {
  MAINTENANCE_ENVIRONMENTS,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";

const usage = `Usage: pnpm --filter @my-tuums/api prune:notifications:pg --retention-days=${NOTIFICATION_RETENTION_DAYS} --environment=local|preview|production [--apply]`;

export async function runPruneNotificationsPg(options: {
  target?: PgTarget;
  /** Which recorded environment the target must belong to. */
  environment?: MaintenanceEnvironment;
  apply: boolean;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ due: number; deleted: number }> {
  const target = options.target ?? resolvePgTarget();
  const environment = options.environment ?? "local";
  const checked = environment === "local" ? "development" : environment;
  const record = assertToolTarget(checked, target, readPgEnvironments());
  const log = options.log ?? console.log;
  log(`Database: ${targetLabel(target)}`);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(notification)
      .where(sql`not ${withinNotificationRetention()}`);
    const due = row?.count ?? 0;
    log(`${due} notification rows past the ${NOTIFICATION_RETENTION_DAYS}-day horizon.`);
    if (!options.apply) {
      log("Dry run — nothing deleted. Pass --apply to prune.");
      return { due, deleted: 0 };
    }
    await confirmTargetWrite(
      target,
      options.confirm ?? ask,
      targetConfirmation(checked, target, record),
    );
    let deleted = 0;
    let more = true;
    while (more) {
      const batch = await pruneExpiredNotifications(db);
      deleted += batch.deletedCount;
      more = batch.hasMore;
    }
    log(`Deleted ${deleted} notification rows.`);
    return { due, deleted };
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { values } = parseArgs({
      options: {
        apply: { type: "boolean", default: false },
        "retention-days": { type: "string" },
        environment: { type: "string" },
      },
      allowPositionals: false,
    });
    if (values["retention-days"] !== String(NOTIFICATION_RETENTION_DAYS))
      throw new PgTargetError(usage);
    const environment = values.environment;
    if (!environment || !(MAINTENANCE_ENVIRONMENTS as readonly string[]).includes(environment))
      throw new PgTargetError(usage);
    await runPruneNotificationsPg({
      apply: values.apply === true,
      environment: environment as MaintenanceEnvironment,
    });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Notification pruning failed. Check DATABASE_URL and applied migrations.",
    );
    process.exitCode = 1;
  }
}
