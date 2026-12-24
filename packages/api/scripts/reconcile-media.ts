import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import { ask } from "@my-tuums/db/confirm";
import { resolvePgTarget, targetLabel, PgTargetError, type PgTarget } from "@my-tuums/db/target";
import type { ObjectStorageMaintenance } from "../src/object-storage.js";
import { readMediaReferences } from "../src/media-intents.js";
import { MediaReconcileRefusedError, reconcileMedia } from "../src/reconcile-media.js";
import { confirmMediaTarget, openMediaStorage } from "./media.js";

export async function runReconcileMediaPg(options: {
  target?: PgTarget;
  environment?: MaintenanceEnvironment;
  remote?: boolean;
  /** `--force`: delete even when most objects look orphaned. */
  force?: boolean;
  storage?: ObjectStorageMaintenance;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ listed: number; deleted: number }> {
  const target = options.target ?? resolvePgTarget();
  const environment = options.environment ?? "local";
  const log = options.log ?? console.log;
  log(`Resources: ${targetLabel(target)} / ${environment}`);
  await confirmMediaTarget(target, environment, options.confirm ?? ask);
  // Opened only once confirmed: a refusal would leave its temporary folder and proxy open.
  const opened =
    options.storage === undefined
      ? await openMediaStorage(environment, options.remote ?? false)
      : undefined;
  const storage = options.storage ?? opened!.storage;
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const { listed, deleted } = await reconcileMedia({
      storage,
      readReferences: () => readMediaReferences(db),
      force: options.force,
    });
    log(`Done: listed ${listed}, deleted ${deleted}, kept ${listed - deleted}.`);
    return { listed, deleted };
  } finally {
    await pool.end();
    await opened?.dispose();
  }
}

/** The command line, parsed; `--force` only skips the implausible-deletion refusal. */
export function reconcileMediaOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      environment: { type: "string", default: "local" },
      remote: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });
  const remote = values.remote === true;
  return {
    environment: resolveMaintenanceEnvironment(values.environment, remote),
    remote,
    force: values.force === true,
  };
}

export function reconcileMediaFailure(error: Error): string {
  return error instanceof PgTargetError
    ? error.message
    : error instanceof MediaReconcileRefusedError
      ? `${error.message} If the database is correct, rerun with --force.`
      : "Media reconciliation failed. Check DATABASE_URL, the selected environment and applied migrations.";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await runReconcileMediaPg(reconcileMediaOptions(process.argv.slice(2)));
  } catch (error) {
    console.error(reconcileMediaFailure(error instanceof Error ? error : new Error()));
    process.exitCode = 1;
  }
}
