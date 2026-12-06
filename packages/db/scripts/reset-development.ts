import { ask } from "./pg-confirm.js";
import {
  DEVELOPMENT_DATABASE,
  ensureDevelopmentService,
  resetDevelopmentDatabase,
} from "../src/pg/development.js";

// `pnpm dev:db:reset` — the typed confirmation is the only way through.
try {
  await ensureDevelopmentService();
  await resetDevelopmentDatabase(ask);
  console.log(
    `Development database ${DEVELOPMENT_DATABASE} recreated. Run pnpm dev to migrate and seed it.`,
  );
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Could not reset the development database.",
  );
  process.exitCode = 1;
}
