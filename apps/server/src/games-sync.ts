import { parseArgs } from "node:util";
import { queueGamesSyncPg } from "@my-tuums/api/games-sync-queue";
import {
  resolveMaintenanceEnvironment,
  type MaintenanceEnvironment,
} from "@my-tuums/db/maintenance-environment";
import { PgTargetError } from "@my-tuums/db/target";

const usage =
  "Usage: pnpm --filter @my-tuums/server games:sync [--remote --environment=preview|production]";

function selectedEnvironment(): MaintenanceEnvironment {
  try {
    const { values } = parseArgs({
      options: {
        environment: { type: "string", default: "local" },
        remote: { type: "boolean", default: false },
      },
      allowPositionals: false,
    });
    return resolveMaintenanceEnvironment(values.environment, values.remote === true);
  } catch {
    throw new PgTargetError(usage);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await queueGamesSyncPg({ environment: selectedEnvironment() });
  } catch (error) {
    console.error(
      error instanceof PgTargetError
        ? error.message
        : "Game sync request failed. Check DATABASE_URL and applied migrations.",
    );
    process.exitCode = 1;
  }
}
