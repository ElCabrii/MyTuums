import { parseArgs } from "node:util";
import { createPgDatabase, createPgPool } from "@my-tuums/db";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import { ask } from "@my-tuums/db/confirm";
import { resolvePgTarget, targetLabel, PgTargetError, type PgTarget } from "@my-tuums/db/target";
import type { ObjectStorageMaintenance } from "../src/object-storage.js";
import { seedGamesFixture } from "../src/games-fixture.js";
import { confirmMediaTarget, openMediaStorage } from "./media.js";

export async function runSeedGamesPg(options: {
  target?: PgTarget;
  environment?: MaintenanceEnvironment;
  remote?: boolean;
  storage?: ObjectStorageMaintenance | null;
  confirm?: (question: string) => Promise<string>;
  log?: (line: string) => void;
}): Promise<{ seeded: number; coversUploaded: number }> {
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
  const storage = options.storage === undefined ? opened!.storage : options.storage;
  const pool = createPgPool(target.url);
  const db = createPgDatabase(pool);
  try {
    const result = await seedGamesFixture({ db, storage });
    log(`Seeded ${result.seeded} games (${result.coversUploaded} covers uploaded).`);
    return result;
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
    await runSeedGamesPg({
      environment: resolveMaintenanceEnvironment(values.environment, remote),
      remote,
    });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Game seeding failed. Check DATABASE_URL, the selected environment and applied migrations.",
    );
    process.exitCode = 1;
  }
}
