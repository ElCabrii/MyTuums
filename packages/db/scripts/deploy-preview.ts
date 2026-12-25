import { parseArgs } from "node:util";
import { z } from "zod";
import { runPgDeploy } from "./deploy.js";
import { MAINTENANCE_MODES } from "./worker-deploy.js";

const { values } = parseArgs({
  options: {
    target: { type: "string", default: "preview" },
    // Refused, not defaulted: both targets deploy on Postgres since 2026-12-06.
    database: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    // No default: without it the deploy keeps the live mode and stops during a freeze.
    maintenance: { type: "string" },
    // Deploys a commit that is no longer the branch's latest on GitHub. CI never passes it.
    "allow-rollback": { type: "boolean", default: false },
  },
});
if (values.database !== undefined) {
  console.error(
    "--database is no longer accepted: preview and production deploy on Postgres (since 2026-12-06).",
  );
  process.exit(1);
}
const maintenance = z.enum(MAINTENANCE_MODES).optional().parse(values.maintenance);
const target = z.enum(["preview", "production"]).parse(values.target);
try {
  await runPgDeploy({
    target,
    dryRun: values["dry-run"] === true,
    maintenance,
    allowRollback: values["allow-rollback"] === true,
  });
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Deployment failed; nothing else was run.",
  );
  process.exitCode = 1;
}
