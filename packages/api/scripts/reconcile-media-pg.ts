import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db/pg";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import { ask } from "@my-tuums/db/pg-tool-confirm";
import { resolvePgTarget, targetLabel, PgTargetError, type PgTarget } from "@my-tuums/db/pg-target";
import type { ObjectStorageMaintenance } from "../src/object-storage.js";
import { readMediaReferences } from "../src/pg/media-intents.js";
import { reconcileMedia } from "../src/reconcile-media.js";
import { confirmMediaTarget, openMediaStorage } from "./pg-media.js";

export async function runReconcileMediaPg(options: {
  target?: PgTarget;
  environment?: MaintenanceEnvironment;
  remote?: boolean;
  storage?: ObjectStorageMaintenance;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ listed: number; deleted: number }> {
  const target = options.target ?? resolvePgTarget();
  const environment = options.environment ?? "local";
  const log = options.log ?? console.log;
  const opened =
    options.storage === undefined
      ? await openMediaStorage(environment, options.remote ?? false)
      : undefined;
  const storage = options.storage ?? opened!.storage;
  log(`Resources: ${targetLabel(target)} / ${environment}`);
  await confirmMediaTarget(target, environment, options.confirm ?? ask);
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const { listed, deleted } = await reconcileMedia({
      storage,
      readReferences: () => readMediaReferences(db),
    });
    log(`Done: listed ${listed}, deleted ${deleted}, kept ${listed - deleted}.`);
    return { listed, deleted };
  } finally {
    await pool.end();
    await opened?.dispose();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const { values } = parseArgs({
      options: {
        environment: { type: "string", default: "local" },
        remote: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    const remote = values.remote === true;
    await runReconcileMediaPg({
      environment: resolveMaintenanceEnvironment(values.environment, remote),
      remote,
    });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Media reconciliation failed. Check DATABASE_URL, the selected environment and applied migrations.",
    );
    process.exitCode = 1;
  }
}
